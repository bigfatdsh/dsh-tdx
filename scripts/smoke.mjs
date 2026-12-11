#!/usr/bin/env node
/**
 * Runtime smoke test for the merged `dsh-tdx` bundle.
 *
 * Unlike `scripts/selfcheck.mjs` (pure static/structural checks), this script
 * mounts both halves of the bundle against a mock Cordis context — the same
 * approach the original bridge used before installation:
 *
 *   node scripts/smoke.mjs           # structure only, no network
 *   node scripts/smoke.mjs --live    # also runs tdx_doctor + tdx_quote against
 *                                    # the local TDX install and live servers
 *   node scripts/smoke.mjs --soak    # fires concurrent quote calls to prove a
 *                                    # saturated pool drains instead of hanging
 *   node scripts/smoke.mjs --range   # scans the local daily files for a
 *                                    # 2020–2022 window across the universe
 *
 * The `--live`, `--soak` and `--range` modes are opt-in because they need
 * Windows, an installed 通达信 and (for quotes) network access.
 */
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LIVE = process.argv.includes('--live')
const SOAK = process.argv.includes('--soak')
const RANGE = process.argv.includes('--range')
const failures = []

function ok (name, detail = '') {
  console.log(`ok   - ${name}${detail ? ` (${detail})` : ''}`)
}
function fail (name, error) {
  failures.push({ name, error })
  console.log(`FAIL - ${name} (${error?.message || error})`)
}

function makeCtx ({ withTools = true } = {}) {
  const tools = new Map()
  let restricted = null
  const skills = []
  return {
    tools: {
      register (definition) {
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      get (name) {
        if (!withTools) return undefined
        return tools.get(name)
      },
      restrict (options) {
        restricted = options
        return () => {}
      },
    },
    get (name) {
      if (name !== 'skills') return undefined
      return { register (skill) { skills.push(skill); return () => {} } }
    },
    effect (fn) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    on () {},
    _state: {
      get tools () { return tools },
      get restricted () { return restricted },
      get skills () { return skills },
    },
  }
}

async function main () {
  const indexPath = pathToFileURL(path.join(ROOT, 'index.js')).href
  const policyPath = pathToFileURL(path.join(ROOT, 'policy.js')).href
  const bridge = await import(indexPath)
  const policy = await import(policyPath)

  // 1. Host half: mount and register the full roster.
  const ctx = makeCtx()
  bridge.apply(ctx, {})
  const names = [...ctx._state.tools.keys()].sort()
  try {
    if (names.length !== policy.TDX_TOOLS.length) throw new Error(`registered ${names.length}, policy expects ${policy.TDX_TOOLS.length}`)
    const missing = policy.TDX_TOOLS.filter(name => !ctx._state.tools.has(name))
    if (missing.length) throw new Error(`policy tools not registered: ${missing.join(', ')}`)
    for (const definition of ctx._state.tools.values()) {
      if (typeof definition.execute !== 'function') throw new Error(`${definition.name}: execute missing`)
    }
    ok('host half registers the whole tool roster', `${names.length} tools`)
  } catch (error) { fail('host half registers the whole tool roster', error) }

  try {
    if (ctx._state.skills.length !== 1) throw new Error(`expected 1 skill, got ${ctx._state.skills.length}`)
    if (ctx._state.skills[0].name !== 'tongdaxin-bridge') throw new Error(`skill name is ${ctx._state.skills[0].name}`)
    ok('host half registers the workflow skill', ctx._state.skills[0].name)
  } catch (error) { fail('host half registers the workflow skill', error) }

  // 2. Preset half: restrict to exactly the TDX roster.
  const presetCtx = makeCtx()
  for (const name of names) presetCtx.tools.register({ name, execute () {} })
  try {
    policy.apply(presetCtx)
    const allow = presetCtx._state.restricted?.allow
    if (!Array.isArray(allow)) throw new Error('tools.restrict was not called')
    if (allow.length !== names.length) throw new Error(`allow-list length ${allow.length} != ${names.length}`)
    ok('preset half restricts global tools to the bridge roster', `${allow.length} allowed`)
  } catch (error) { fail('preset half restricts global tools to the bridge roster', error) }

  // 3. Preset half: fail loudly when the bridge half is missing.
  try {
    const emptyCtx = makeCtx({ withTools: false })
    let threw = false
    try { policy.apply(emptyCtx) } catch (error) {
      threw = true
      if (!String(error.message).includes('缺少工具')) throw new Error(`unexpected error: ${error.message}`)
    }
    if (!threw) throw new Error('policy applied without any bridge tool')
    ok('preset half fails loudly when the bridge half is absent', 'no silent empty preset')
  } catch (error) { fail('preset half fails loudly when the bridge half is absent', error) }

  // 4. Optional live checks through the exact registered definitions.
  if (LIVE) {
    const doctor = ctx._state.tools.get('tdx_doctor')
    const quote = ctx._state.tools.get('tdx_quote')
    try {
      const result = await doctor.execute({ deep: false }, { signal: AbortSignal.timeout(120_000) })
      const checks = result?.checks ?? []
      const failed = checks.filter(item => item.status === 'fail')
      if (result?.ok === false) throw new Error(result?.error?.message || 'doctor returned ok=false')
      if (failed.length) throw new Error(`failing checks: ${failed.map(item => item.id).join(', ')}`)
      ok('live: tdx_doctor', `${checks.length} checks, ${checks.filter(item => item.status === 'warn').length} warn`)
    } catch (error) { fail('live: tdx_doctor', error) }

    try {
      const result = await quote.execute({ codes: ['SH000001', '600000'] }, { signal: AbortSignal.timeout(60_000) })
      if (result?.ok === false) throw new Error(result?.error?.message || 'quote returned ok=false')
      const rows = result?.quotes ?? []
      if (!rows.length) throw new Error('quote returned no rows')
      const sample = rows.map(row => `${row.market === 1 ? 'SH' : row.market === 2 ? 'BJ' : 'SZ'}${row.code} ${row.price}`).join(', ')
      ok('live: tdx_quote', sample)
    } catch (error) { fail('live: tdx_quote', error) }
  }

  // 5. Pool saturation soak: queueing must drain, never park.
  if (SOAK) {
    const { poolStats } = await import(pathToFileURL(path.join(ROOT, 'lib/tdx/provider.js')).href)
    const quote = ctx._state.tools.get('tdx_quote')
    const codes = [
      '600000', '600036', '601318', '600519', '000001', '000002', '000858', '002594', '600276', '601888',
      '000333', '002415', '600030', '600887', '601166', '600016', '000651', '002304', '600585', '601012',
    ]
    const concurrency = 12
    const budget = quote.timeoutMs
    const started = Date.now()
    try {
      const results = await Promise.all(Array.from({ length: concurrency }, () => quote.execute(
        { codes, force: true },
        { signal: AbortSignal.timeout(budget) },
      )))
      const elapsed = Date.now() - started
      const timedOut = results.filter(result => result?.error?.code === 'TDX_TOOL_TIMEOUT')
      const failed = results.filter(result => result?.ok === false)
      if (timedOut.length) throw new Error(`${timedOut.length}/${concurrency} calls hit the tool deadline`)
      if (elapsed >= budget) throw new Error(`soak took ${elapsed}ms, at or beyond the ${budget}ms budget`)
      const stats = poolStats()
      if (stats && (stats.inUse !== 0 || stats.queued !== 0)) {
        throw new Error(`pool did not drain: inUse=${stats.inUse} queued=${stats.queued}`)
      }
      ok('soak: concurrent quote calls drain the pool', `${concurrency} calls in ${elapsed}ms, ${failed.length} degraded, inUse=${stats?.inUse ?? 'n/a'}`)
    } catch (error) { fail('soak: concurrent quote calls drain the pool', error) }
  }

  // 6. Historical window scan: the whole local universe must be readable in
  //    one call (this is the capability a snapshot screener cannot provide).
  if (RANGE) {
    const range = ctx._state.tools.get('tdx_range')
    if (!range) {
      fail('range: historical window scan', new Error('tdx_range is not registered'))
    } else {
      const started = Date.now()
      try {
        const result = await range.execute(
          { from: '2020-01-01', to: '2022-12-31', limit: 5, livePrice: false },
          { signal: AbortSignal.timeout(range.timeoutMs) },
        )
        const elapsed = Date.now() - started
        if (result?.ok === false) throw new Error(result?.error?.message || 'range returned ok=false')
        if (!result.rows?.length) throw new Error('range returned no rows')
        if (elapsed >= range.timeoutMs) throw new Error(`scan took ${elapsed}ms`)
        ok('range: historical window scan', `${result.readable}/${result.scanned} readable, ${result.readMB} MB, ${elapsed}ms`)
      } catch (error) { fail('range: historical window scan', error) }
    }
  }

  console.log(`\n${failures.length === 0 ? 'smoke passed' : `${failures.length} smoke failure(s)`}${LIVE ? ' (live)' : ''}${SOAK ? ' (soak)' : ''}${RANGE ? ' (range)' : ''}${!LIVE && !SOAK && !RANGE ? ' (structure only)' : ''}`)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch(error => {
  console.error('smoke crashed:', error)
  process.exit(1)
})
