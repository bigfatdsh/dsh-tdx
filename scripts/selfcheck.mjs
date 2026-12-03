#!/usr/bin/env node
/**
 * Structural self-check for the merged `dsh-tdx` bundle.
 *
 * This script is the pre-delivery gate for the *plugin itself*: it proves that
 * the manifest, the two-row Cordis patch, the tool roster, the preset policy
 * allow-list, the locale/icon assets and every runtime module agree with each
 * other. It is dependency-free (Node builtins only) because the bundle must
 * stay installable in a profile that has no extra packages.
 *
 * Usage:
 *   node scripts/selfcheck.mjs            # human output, exit 0/1
 *   node scripts/selfcheck.mjs --json     # machine-readable summary
 *
 * Exit code: 0 all pass, 1 at least one failure.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const results = []

async function check (name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail || '' })
  } catch (error) {
    results.push({ name, ok: false, detail: error?.message || String(error) })
  }
}

function assert (condition, message) {
  if (!condition) throw new Error(message)
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))

function listJs (dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      listJs(full, out)
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      out.push(full)
    }
  }
  return out
}

// ── 1. Manifest ─────────────────────────────────────────────────────────────
let pkg
await check('manifest: package.json parses and identity is dsh-tdx', () => {
  pkg = JSON.parse(read('package.json'))
  assert(pkg.name === 'dsh-tdx', `name is ${pkg.name}`)
  assert(/^\d+\.\d+\.\d+/.test(pkg.version), `bad version ${pkg.version}`)
  assert(pkg.type === 'module', 'type must be module')
  assert(pkg.main === 'index.js', `main is ${pkg.main}`)
  assert(pkg.private === true, 'bundle should stay private')
  return `${pkg.name}@${pkg.version}`
})

await check('manifest: exports expose both bundle halves', () => {
  assert(pkg.exports?.['.'] === './index.js', 'exports["."] must be ./index.js')
  assert(pkg.exports?.['./policy'] === './policy.js', 'exports["./policy"] must be ./policy.js')
  assert(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch must point at cordis.patch.yml')
  return 'index.js + policy.js + cordis.patch.yml'
})

await check('manifest: every declared file (and its peers) exists', () => {
  const missing = (pkg.files || []).filter(rel => !exists(rel))
  assert(missing.length === 0, `missing: ${missing.join(', ')}`)
  for (const rel of ['index.js', 'policy.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'NOTICE.md', 'icon.svg']) {
    assert(exists(rel), `missing required file ${rel}`)
  }
  return `${pkg.files.length} files`
})

// ── 2. Cordis patch ─────────────────────────────────────────────────────────
let patchLines = []
await check('patch: parses as YAML-ish structure with one insert list', () => {
  const text = read('cordis.patch.yml')
  assert(!text.includes('\u0000'), 'NUL byte in patch')
  assert(!text.includes('\r'), 'CRLF in patch (must be LF)')
  assert(!text.includes('\t'), 'tab character in patch (YAML forbids tabs for indentation)')
  assert(text.endsWith('\n'), 'patch must end with a newline')
  patchLines = text.split('\n')
  const inserts = patchLines.filter(line => line === '- insert:')
  assert(inserts.length === 1, `expected exactly one top-level "- insert:", found ${inserts.length}`)
  return `${patchLines.length} lines`
})

await check('patch: host row binds the bundle itself', () => {
  const rowIdx = patchLines.findIndex(line => line === '    - id: tdx-bridge')
  assert(rowIdx >= 0, 'row `tdx-bridge` missing')
  assert(patchLines[rowIdx + 1]?.trim() === "name: 'dsh-tdx'", `row name must be 'dsh-tdx', got ${patchLines[rowIdx + 1]}`)
  const configBlock = patchLines.slice(rowIdx, rowIdx + 14).join('\n')
  for (const key of ['tdxHome', 'serverHost', 'serverPort', 'preferredProvider', 'screenMaxCandidates', 'screenConcurrency', 'logLevel']) {
    assert(configBlock.includes(`${key}:`), `host row config missing ${key}`)
  }
  return 'row tdx-bridge → dsh-tdx'
})

await check('patch: preset row is a tdx-analyst agent preset', () => {
  const rowIdx = patchLines.findIndex(line => line === '    - id: preset-tdx-analyst')
  assert(rowIdx >= 0, 'row `preset-tdx-analyst` missing')
  assert(patchLines[rowIdx + 1]?.trim() === "name: '@deepseek-ai/dsh-agent-preset'", 'preset row must use @deepseek-ai/dsh-agent-preset')
  const block = patchLines.slice(rowIdx).join('\n')
  assert(/^\s{8}id: tdx-analyst$/m.test(block), 'preset config.id must stay `tdx-analyst` (stability)')
  assert(/^\s{8}name: \S/m.test(block), 'preset display name missing')
  assert(/^\s{8}description: \S/m.test(block), 'preset description missing')
  assert(/^\s{8}order: \d+$/m.test(block), 'preset order must be numeric')
  return 'row preset-tdx-analyst → tdx-analyst'
})

await check('patch: preset policy resolves to this package subpath', () => {
  const text = read('cordis.patch.yml')
  const matches = text.match(/^\s+name: 'dsh-tdx\/policy'$/gm) || []
  assert(matches.length === 1, `expected one 'dsh-tdx/policy' row, found ${matches.length}`)
  assert(!/name: 'dsh-tdx-analyst-preset'/.test(text), 'legacy preset package name still referenced')
  return "name: 'dsh-tdx/policy'"
})

await check('patch: preset keeps the mandatory verification contract', () => {
  const text = read('cordis.patch.yml')
  for (const needle of ['tdx_verify', '研究参考，不构成投资建议', 'tdx_block', 'tdx_doctor']) {
    assert(text.includes(needle), `persona lost required phrase: ${needle}`)
  }
  return 'persona rules present'
})

await check('patch: row ids are unique', () => {
  const ids = patchLines.filter(line => /^    - id: /.test(line)).map(line => line.trim().replace('- id: ', ''))
  assert(new Set(ids).size === ids.length, `duplicate row id: ${ids.join(', ')}`)
  return ids.join(' + ')
})

// ── 3. Runtime modules ──────────────────────────────────────────────────────
let toolNames = []
await check('runtime: tool roster imports cleanly and is unique', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'lib/tools/index.js')).href)
  toolNames = mod.toolNames
  assert(Array.isArray(toolNames) && toolNames.length > 0, 'toolNames is empty')
  assert(new Set(toolNames).size === toolNames.length, 'duplicate tool name')
  const bad = toolNames.filter(name => !/^tdx_[a-z_]+$/.test(name))
  assert(bad.length === 0, `unexpected tool names: ${bad.join(', ')}`)
  for (const tool of mod.tools) {
    assert(typeof tool.description === 'string' && tool.description.length > 20, `${tool.name}: description too short`)
    assert(tool.parameters?.type === 'object', `${tool.name}: parameters must be an object schema`)
    assert(typeof tool.execute === 'function', `${tool.name}: execute missing`)
  }
  return `${toolNames.length} tools`
})

await check('runtime: index.js exports a mountable Host plugin', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
  assert(typeof mod.apply === 'function', 'apply() missing')
  assert(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'inject must include tools')
  assert(typeof mod.name === 'string' && mod.name.length > 0, 'plugin name missing')
  return `${mod.name} (inject: ${mod.inject.join(', ')})`
})

await check('runtime: policy allow-list is derived, not duplicated', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'policy.js')).href)
  assert(typeof mod.apply === 'function', 'apply() missing')
  assert(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'inject must include tools')
  const policy = [...mod.TDX_TOOLS].sort()
  const roster = [...toolNames].sort()
  assert(JSON.stringify(policy) === JSON.stringify(roster), `policy allow-list drifted: ${policy.join(',')} vs ${roster.join(',')}`)
  const source = read('policy.js')
  assert(!/TDX_TOOLS\s*=\s*\[/.test(source), 'policy.js hard-codes the allow-list instead of importing it')
  return `${policy.length} allowed tools, imported from lib/tools/index.js`
})

await check('runtime: skill contribution is complete', async () => {
  const { SKILL } = await import(pathToFileURL(path.join(ROOT, 'lib/skill.js')).href)
  assert(SKILL.name === 'tongdaxin-bridge', `skill name is ${SKILL.name}`)
  assert(SKILL.description.length > 20, 'skill description too short')
  assert(SKILL.whenToUse.length > 10, 'skill whenToUse too short')
  assert(SKILL.content.length > 1000, 'skill body too short')
  for (const toolName of toolNames) {
    assert(SKILL.content.includes(toolName), `skill body never mentions ${toolName}`)
  }
  return `${SKILL.name} (${SKILL.content.length} chars)`
})

// ── 4. Deadline discipline (regression lock for the pool hang) ──────────────
// DSH tool timeouts are cooperative, so every wait inside the plugin must be
// bounded by the shared budget table and must release its resource on the way
// out. These checks fail the build if a future edit reintroduces an unbounded
// queue wait, an unreleased connection or a tool without a budget.
await check('timeouts: every tool carries an explicit budget', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'lib/tools/index.js')).href)
  const unbudgeted = mod.tools.filter(tool => !(Number(tool.timeoutMs) > 0)).map(tool => tool.name)
  assert(unbudgeted.length === 0, `tools without a positive timeoutMs: ${unbudgeted.join(', ')}`)
  const budgets = mod.tools.map(tool => Number(tool.timeoutMs))
  return `${mod.tools.length} tools, ${Math.min(...budgets)}–${Math.max(...budgets)}ms`
})

await check('timeouts: the shared budget table is the only source of waits', () => {
  const budget = read('lib/core/timeout.js')
  for (const key of ['toolMs', 'poolWaitMs', 'requestMs', 'nameIndexMs']) {
    assert(budget.includes(key), `BUDGET.${key} is missing`)
  }
  const protocol = read('lib/tdx/protocol.js')
  assert(protocol.includes('core/timeout.js'), 'protocol.js must use the shared deadline helpers')
  assert(protocol.includes('acquireTimeoutMs'), 'the pool must expose an acquire timeout')
  assert(protocol.includes('TDX_POOL_TIMEOUT'), 'a saturated pool must fail fast, not wait forever')
  assert(/finally\s*\{/.test(protocol), 'exec() must hand the connection back in a finally block')
  const provider = read('lib/tdx/provider.js')
  assert(provider.includes('p.quotes(chunk, { signal })'), 'nativeQuotes must forward the abort signal')
  assert(provider.includes('buildNameIndex') || provider.includes('nameIndexController'), 'the name index must be resettable')
  assert(provider.includes('TDX_NAME_INDEX_TIMEOUT'), 'the name index cache must expire instead of pinning a stuck promise')
  const common = read('lib/tools/common.js')
  assert(common.includes('TDX_TOOL_TIMEOUT'), 'bridgeTool must enforce its own hard timeout')
  assert(common.includes('controller.abort('), 'a timed-out tool must abort its inner work')
  return 'pool 8s / request 9s / tool per-tool budget'
})

// ── 5. Architecture invariants ──────────────────────────────────────────────
await check('architecture: shared helpers have exactly one implementation', () => {
  const files = listJs(path.join(ROOT, 'lib'))
  // `isSTName` lives in codes.js (it is a code-domain rule) and universe.js
  // re-exports it; the other helpers must exist only in universe.js.
  const owners = {
    mapLimit: ['lib/core/universe.js'],
    matchUniverse: ['lib/core/universe.js'],
    isSTName: ['lib/core/codes.js'],
  }
  const offenders = []
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/')
    const source = fs.readFileSync(file, 'utf8')
    for (const [fn, allowed] of Object.entries(owners)) {
      if (new RegExp(`function\\s+${fn}\\s*\\(`).test(source) && !allowed.includes(rel)) offenders.push(`${rel}:${fn}`)
    }
  }
  assert(offenders.length === 0, `duplicated helpers: ${offenders.join(', ')}`)
  return 'matchUniverse/mapLimit in universe.js, isSTName in codes.js'
})

await check('architecture: library code only throws typed BridgeError', () => {
  const files = listJs(path.join(ROOT, 'lib'))
  const offenders = files
    .filter(file => /throw new Error\(/.test(fs.readFileSync(file, 'utf8')))
    .map(file => path.relative(ROOT, file).split(path.sep).join('/'))
  assert(offenders.length === 0, `bare Error throws: ${offenders.join(', ')}`)
  return `${files.length} modules`
})

await check('architecture: every tool exposes a strict schema and a renderer', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'lib/tools/index.js')).href)
  const bad = mod.tools.filter(tool => tool.parameters?.additionalProperties !== false
    || tool.parameters?.type !== 'object'
    || typeof tool.output?.render !== 'function')
  assert(bad.length === 0, `incomplete tools: ${bad.map(tool => tool.name).join(', ')}`)
  return `${mod.tools.length} tools`
})

await check('docs: README tool table matches the live roster', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'lib/tools/index.js')).href)
  const readme = read('README.md')
  const listed = [...new Set([...readme.matchAll(/^\| `(tdx_[a-z_]+)`/gm)].map(match => match[1]))].sort()
  const roster = [...mod.toolNames].sort()
  assert(JSON.stringify(listed) === JSON.stringify(roster),
    `README lists ${listed.length} (${listed.join(',')}) but the roster has ${roster.length} (${roster.join(',')})`)
  return `${roster.length} tools documented`
})

await check('architecture: tool results are normalised to lossless JSON', () => {
  const common = read('lib/tools/common.js')
  assert(common.includes('toLossless('), 'bridgeTool must normalise results through toLossless')
  assert(common.includes('isStrictJson('), 'bridgeTool must verify the normalised result')
  assert(common.includes("from '../core/json.js'"), 'toLossless must come from lib/core/json.js')
  const json = read('lib/core/json.js')
  assert(json.includes('!Number.isFinite(value)) return null'), 'non-finite numbers must become null')
  assert(json.includes('Object.is(value, -0) ? 0 : value'), '-0 must be normalised to 0')
  assert(json.includes('Array.from({ length: value.length }'), 'array holes must be materialised')
  assert(json.includes('JSON.parse(JSON.stringify(normalised))'), 'a JSON round trip must back the normaliser')
  return 'undefined/-0/NaN/holes/cycles handled at the tool boundary'
})

await check('architecture: PE values always carry their kind', () => {
  const analyze = read('lib/analysis/analyze.js')
  const valuation = read('lib/analysis/valuation.js')
  assert(/peProfile\(/.test(analyze), 'analyze must resolve PE through valuation.peProfile')
  // The 0.8–0.11 incident in one line: `peTtm ?? pe` labels a dynamic PE as TTM.
  // The comment in analyze.js quotes the old form, so only flag real code.
  for (const bad of ['detail?.peTtm ?? detail?.pe', 'peTtm ?? detail?.pe', 'detail.peTtm ?? detail.pe']) {
    assert(!analyze.includes(bad), `analyze must not merge peTtm with the dynamic pe (found "${bad}")`)
  }
  assert(/PE_KIND/.test(valuation) && /comparablePe/.test(valuation), 'valuation must expose kinds and same-kind comparison')
  return 'TTM/动态/静态 resolved in valuation.js only'
})

await check('architecture: tool results share one envelope', () => {
  const common = read('lib/tools/common.js')
  assert(/export function normalizeEnvelope/.test(common), 'normalizeEnvelope must be exported')
  assert(/toLossless\(normalizeEnvelope\(value\)\)/.test(common), 'the success path must normalise the envelope')
  assert(/resultOk/.test(common) && /threw/.test(common), 'audit must separate tool success from business verdict')
  return 'ok/degraded/warnings/asOf normalised at the bridgeTool boundary'
})

await check('windows: the TDX UI bridge compiles without a running client', () => {
  if (process.platform !== 'win32') return 'skipped (non-Windows)'
  const script = path.join(ROOT, 'scripts/tdx-ui.ps1')
  const output = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Probe',
  ], { encoding: 'utf8', timeout: 30_000 })
  const line = output.trim().split('\n').pop()
  const parsed = JSON.parse(line)
  assert(parsed.ok === true && parsed.native === true, `P/Invoke probe failed: ${line.slice(0, 200)}`)
  return `user32 P/Invoke ready (PS ${parsed.powershell})`
})

// ── 6. Portability guards ───────────────────────────────────────────────────
await check('portability: runtime modules import only builtins and local files', () => {
  const files = [...listJs(path.join(ROOT, 'lib')), path.join(ROOT, 'index.js'), path.join(ROOT, 'policy.js')]
  const offenders = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1]
      if (spec.startsWith('.') || spec.startsWith('node:')) continue
      offenders.push(`${path.relative(ROOT, file)} -> ${spec}`)
    }
  }
  assert(offenders.length === 0, `external imports would break profile resolution: ${offenders.join('; ')}`)
  return `${files.length} modules`
})

await check('portability: every module passes `node --check`', () => {
  const files = [...listJs(path.join(ROOT, 'lib')), path.join(ROOT, 'index.js'), path.join(ROOT, 'policy.js'), path.join(ROOT, 'test/unit.mjs'), path.join(ROOT, 'scripts/selfcheck.mjs')]
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  }
  return `${files.length} files`
})

await check('portability: data home stays migration-safe', () => {
  const source = read('lib/core/paths.js')
  assert(source.includes('DSH_TDX_DATA'), 'dataHome() must honour DSH_TDX_DATA')
  assert(source.includes("'tdx-bridge'"), "dataHome() must keep the historical `.dsh/tdx-bridge` directory so existing backups/screenshots survive the merge")
  return '%USERPROFILE%\\.dsh\\tdx-bridge (unchanged)'
})

// ── 7. Assets ───────────────────────────────────────────────────────────────
await check('assets: locale files are valid and parallel', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))
  assert(zh.meta?.title && zh.meta?.description, 'zh.json meta incomplete')
  assert(en.meta?.title && en.meta?.description, 'en.json meta incomplete')
  const zhKeys = Object.keys(zh.meta).sort().join(',')
  const enKeys = Object.keys(en.meta).sort().join(',')
  assert(zhKeys === enKeys, 'zh/en meta keys differ')
  return 'zh + en'
})

await check('assets: icon is a self-contained SVG', () => {
  const svg = read('icon.svg')
  assert(svg.trimStart().startsWith('<svg'), 'icon.svg must start with <svg')
  assert(svg.trimEnd().endsWith('</svg>'), 'icon.svg must end with </svg>')
  assert(svg.includes('xmlns="http://www.w3.org/2000/svg"'), 'icon.svg needs the SVG namespace')
  assert(!svg.includes('<script'), 'icon.svg must not contain script')
  assert(!/href="https?:/.test(svg), 'icon.svg must not reference remote assets')
  return `${svg.length} bytes`
})

// ── 8. Test suite still runs a subset (smoke) ───────────────────────────────
await check('tests: bundled unit suite passes', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'test/unit.mjs')], { encoding: 'utf8' })
  const match = out.match(/(\d+) unit tests passed/)
  assert(match, `unit suite did not report a total: ${out.slice(-200)}`)
  return `${match[1]} unit tests`
})

// ── Report ──────────────────────────────────────────────────────────────────
const failures = results.filter(r => !r.ok)
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ ok: failures.length === 0, results }, null, 2))
} else {
  for (const r of results) {
    console.log(`${r.ok ? 'ok  ' : 'FAIL'} - ${r.name}${r.detail ? ` (${r.detail})` : ''}`)
  }
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`)
}
process.exit(failures.length === 0 ? 0 : 1)
