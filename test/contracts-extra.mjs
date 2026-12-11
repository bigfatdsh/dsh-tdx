#!/usr/bin/env node
/**
 * Contract regression suite for the argument / scope / observability slice.
 *
 * Covers the eight defects of the 0.16.0 round:
 *   1. kline / range / chart reject out-of-range arguments instead of clamping
 *   2. range validates before it scans (rejection ≤ 200ms)
 *   3. screen validates criteria before it fetches the market (≤ 200ms)
 *   4. kline reports a market/code mismatch instead of "all sources failed"
 *   5. quote / analyze refuse non-stock instruments; indices stay usable
 *   6. range counts add up: scanned = readable + empty + short + no-stats
 *   7. the kline / chart title keeps the market prefix
 *   8. cleanCode refuses trailing characters it cannot explain
 *
 * Self-contained: Node builtins only, its own data home, exit 1 on failure.
 * Checks that need a live TDX server or local vipdoc data are skipped (and
 * reported) when the environment cannot serve them.
 *
 * Run: node test/contracts-extra.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (!process.env.DSH_TDX_DATA) process.env.DSH_TDX_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tdx-contracts-'))
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href)

const codes = await load('lib/core/codes.js')
const { isStrictJson } = await load('lib/core/json.js')
const { createConfig } = await load('lib/core/config.js')
const { locateTdx, PLUGIN_VERSION, PACKAGE_JSON } = await load('lib/core/paths.js')
const { setRuntime } = await load('lib/runtime.js')
const { disposePool } = await load('lib/tdx/provider.js')
const { quoteTool, isQuoteTime } = await load('lib/tools/quote.js')
const { klineTool } = await load('lib/tools/kline.js')
const { chartTool } = await load('lib/tools/chart.js')
const { rangeTool, normalizeWindow } = await load('lib/tools/range.js')
const { screenTool } = await load('lib/tools/screen.js')
const { analyzeTool } = await load('lib/tools/analyze.js')
const { marketTool } = await load('lib/tools/market.js')
const { rankWithinPool } = await load('lib/analysis/screen.js')

const config = createConfig({})
let home = null
try { home = locateTdx({ config, probeProcess: false }) } catch { home = null }
setRuntime({ config, home, version: PLUGIN_VERSION, packageName: PACKAGE_JSON.name })

/** A rejection must cost milliseconds: the old code scanned the whole market first. */
const BUDGET_MS = 200
/** Failures that only mean "this machine has no TDX data / server right now". */
const DATA_FAILURES = new Set([
  'TDX_NOT_FOUND', 'TDX_LOCAL_MISSING', 'TDX_QUOTE_FAILED', 'EM_QUOTE_FAILED', 'TDX_NATIVE_TIMEOUT',
  'TDX_POOL_TIMEOUT', 'TDX_TOOL_TIMEOUT', 'KLINE_ALL_SOURCES_FAILED', 'KLINE_EMPTY', 'TDX_CATALOG_EMPTY',
])
const skipped = []
let worstRejectMs = 0
const results = []

async function call (tool, args) {
  const started = performance.now()
  const value = await tool.execute(args, {})
  return { ms: performance.now() - started, value, error: value?.error ?? null }
}

async function expectReject (tool, args, code, { pattern } = {}) {
  const where = `${tool.name}(${JSON.stringify(args)})`
  const { ms, value, error } = await call(tool, args)
  assert.ok(error, `${where} must be rejected, got a result`)
  assert.equal(error.code, code, `${where} → ${error.code}: ${error.message}`)
  assert.ok(error.remediation, `${where} must carry a remediation`)
  if (pattern) assert.match(error.message, pattern, where)
  assert.ok(ms <= BUDGET_MS, `${where} took ${ms.toFixed(1)}ms (> ${BUDGET_MS}ms)`)
  assert.equal(value.ok, false, where)
  assert.ok(Array.isArray(value.warnings) && typeof value.asOf === 'string' && typeof value.degraded === 'boolean', `${where} must keep the envelope`)
  assert.ok(isStrictJson(value), `${where} must stay lossless JSON`)
  worstRejectMs = Math.max(worstRejectMs, ms)
  return error
}

/** A result the environment cannot serve is skipped, anything else must be right. */
async function dataOrSkip (tool, args) {
  const { value, error } = await call(tool, args)
  if (!error) return value
  if (DATA_FAILURES.has(error.code)) {
    skipped.push(`${tool.name}: ${error.code}`)
    return null
  }
  assert.fail(`${tool.name}(${JSON.stringify(args)}) failed with ${error.code}: ${error.message}`)
}

async function test (name, fn) {
  try {
    const note = await fn()
    results.push({ name, ok: true })
    console.log(`ok - ${name}${note ? ` (${note})` : ''}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`not ok - ${name}\n    ${String(error?.message ?? error).split('\n').join('\n    ')}`)
  }
}

// Warm-up so module init and the audit log are not billed to the first rejection.
await call(klineTool, { code: '600519', count: 0 })

// ── 1. reject instead of clamp ──────────────────────────────────────────────
await test('kline rejects an out-of-range count with the legal range (no clamp)', async () => {
  for (const count of [0, -5, 2001, 4, 2000.5, '250', NaN, Infinity]) {
    await expectReject(klineTool, { code: '600519', count }, 'INVALID_ARGS', { pattern: /count 必须是 5–2000 的整数/ })
  }
})

await test('chart rejects an out-of-range count with the legal range (no clamp)', async () => {
  for (const count of [29, 501, 0, 30.5, '120']) {
    await expectReject(chartTool, { code: '600519', count }, 'INVALID_ARGS', { pattern: /count 必须是 30–500 的整数/ })
  }
})

// ── 2. range validates before it scans ──────────────────────────────────────
await test('range rejects every illegal argument before it scans', async () => {
  const cases = [
    [{ limit: 0 }, /limit 必须是 1–200 的整数/],
    [{ limit: 201 }, /limit 必须是 1–200 的整数/],
    [{ limit: -1 }, /limit 必须是 1–200 的整数/],
    [{ limit: 2.5 }, /limit 必须是 1–200 的整数/],
    [{ months: 0 }, /months 必须是 1–240 的整数/],
    [{ months: 241 }, /months 必须是 1–240 的整数/],
    [{ months: -3 }, /months 必须是 1–240 的整数/],
    [{ months: 1.5 }, /months 必须是 1–240 的整数/],
    [{ minBars: 0 }, /minBars 必须是 1–5000 的整数/],
    [{ minBars: 5001 }, /minBars 必须是 1–5000 的整数/],
    [{ sortBy: 'bogus' }, /sortBy 必须是/],
    [{ order: 'up' }, /order 必须是 desc\/asc/],
    [{ universe: 'bogus' }, /universe 必须是/],
    [{ from: '2026-13-01' }, /from 必须是有效的 YYYY-MM-DD/],
    [{ to: '2026/01/01' }, /to 必须是有效的 YYYY-MM-DD/],
    [{ from: '2026-12-01', to: '2026-01-01' }, /晚于 to/],
    [{ criteria: [{ field: 'nope', op: 'gt', value: 1 }] }, /未知字段/],
    [{ criteria: [{ field: 'price', op: 'nope', value: 1 }] }, /op 必须是/],
    [{ criteria: [{ field: 'price', op: 'gt' }] }, /缺少 value/],
    [{ criteria: [{ field: 'price', op: 'between', value: [1] }] }, /between 需要/],
    [{ criteria: [{ field: 'price', op: 'between', value: [9, 1] }] }, /下界/],
    [{ criteria: [{ field: 'price', op: 'in', value: [] }] }, /in 需要/],
    [{ criteria: [{ field: 'code', op: 'gt', value: {} }] }, /只支持 eq\/in/],
    [{ criteria: 'price>1' }, /criteria 必须是数组/],
    [{ includeFunds: true }, /includeFunds 不再支持/],
    [{ livePrice: 'yes' }, /livePrice 必须是布尔值/],
    [{ blockName: 123 }, /blockName 必须是非空字符串/],
  ]
  for (const [args, pattern] of cases) await expectReject(rangeTool, args, 'INVALID_ARGS', { pattern })
})

// ── 3. screen validates before it fetches the market ────────────────────────
await test('screen rejects a bad criterion before it fetches the market', async () => {
  await expectReject(screenTool, { criteria: [{ field: 'nope', op: 'gt', value: 1 }] }, 'INVALID_CRITERIA', { pattern: /未知筛选字段/ })
  await expectReject(screenTool, { criteria: [{ field: 'pe', op: 'nope', value: 1 }] }, 'INVALID_CRITERIA', { pattern: /未知比较符/ })
  await expectReject(screenTool, { criteria: [{ field: 'pe', op: 'lt' }] }, 'INVALID_CRITERIA', { pattern: /缺少 value/ })
  await expectReject(screenTool, { criteria: [{ field: 'pe', op: 'between', value: [1] }] }, 'INVALID_CRITERIA', { pattern: /between 需要/ })
  await expectReject(screenTool, { criteria: [{ field: 'pe', op: 'lt', value: 'abc' }] }, 'INVALID_CRITERIA', { pattern: /value 必须是数字/ })
  await expectReject(screenTool, { criteria: 'pe<10' }, 'INVALID_CRITERIA', { pattern: /criteria 必须是数组/ })
  // The native source never carries PE/PB, and saying so must not cost a snapshot.
  await expectReject(screenTool, { dataSource: 'native', criteria: [{ field: 'pe', op: 'lt', value: 10 }] }, 'CRITERIA_UNAVAILABLE')
})

await test('screen rejects out-of-range arguments with the legal range', async () => {
  for (const limit of [0, 201, -1, 2.5]) {
    await expectReject(screenTool, { limit }, 'INVALID_ARGS', { pattern: /limit 必须是 1–200 的整数/ })
  }
  for (const maxCandidates of [-1, 5001, 'x', 1.5]) {
    await expectReject(screenTool, { maxCandidates }, 'INVALID_ARGS', { pattern: /maxCandidates 必须是 0–5000 的整数/ })
  }
  await expectReject(screenTool, { sortBy: 'bogus' }, 'INVALID_ARGS', { pattern: /sortBy 必须是/ })
  await expectReject(screenTool, { preset: 'bogus' }, 'INVALID_ARGS', { pattern: /preset 必须是/ })
  await expectReject(screenTool, { universe: 'bogus' }, 'INVALID_ARGS', { pattern: /universe 必须是/ })
  await expectReject(screenTool, { dataSource: 'yahoo' }, 'INVALID_ARGS', { pattern: /dataSource 必须是/ })
  await expectReject(screenTool, { blockName: 123 }, 'INVALID_ARGS', { pattern: /blockName 必须是非空字符串/ })
  await expectReject(screenTool, { includeTechnical: 'yes' }, 'INVALID_ARGS', { pattern: /includeTechnical 必须是布尔值/ })
})

await test('market search rejects an out-of-range limit', async () => {
  for (const limit of [0, 31, -1, 1.5]) {
    await expectReject(marketTool, { action: 'search', query: '600000', limit }, 'INVALID_ARGS', { pattern: /limit 必须是 1–30 的整数/ })
  }
  await expectReject(marketTool, { action: 'search', query: '   ' }, 'INVALID_ARGS', { pattern: /需要 query/ })
  await expectReject(marketTool, { action: 'bogus' }, 'INVALID_ARGS', { pattern: /未知 action/ })
})

// ── 4. market / code mismatch ───────────────────────────────────────────────
await test('a market that cannot host the code is reported as a mismatch', async () => {
  await expectReject(klineTool, { code: '600000', market: 0 }, 'INVALID_CODE', { pattern: /市场与代码不匹配/ })
  await expectReject(klineTool, { code: '399001', market: 1 }, 'INVALID_CODE', { pattern: /市场与代码不匹配/ })
  await expectReject(quoteTool, { codes: ['SZ600000'] }, 'INVALID_CODE', { pattern: /市场与代码不匹配/ })
  await expectReject(klineTool, { code: '600000', market: 5 }, 'INVALID_ARGS', { pattern: /market 必须是 0（深）\/1（沪）\/2（京）/ })
  // The dual code stays valid on both exchanges.
  assert.deepEqual(codes.parseSymbol('000001', 1), { code: '000001', market: 1 })
  assert.deepEqual(codes.parseSymbol('000001', 0), { code: '000001', market: 0 })
  assert.deepEqual(codes.parseSymbol('SH000001'), { code: '000001', market: 1 })
})

// ── 5. product scope ────────────────────────────────────────────────────────
const OUT_OF_SCOPE = [
  ['510300', 1], ['510050', 1], ['159915', 0], ['123107', 0], ['019547', 1], ['204001', 1],
]

await test('quote and analyze refuse the six out-of-scope instruments', async () => {
  for (const [code, market] of OUT_OF_SCOPE) {
    const prefixed = codes.prefixedSymbol(code, market)
    for (const args of [{ codes: [code] }, { codes: [prefixed] }]) {
      await expectReject(quoteTool, args, 'INVALID_CODE', { pattern: /仅适配 A 股股票/ })
    }
    for (const args of [{ code }, { code, market }, { code: prefixed }]) {
      await expectReject(analyzeTool, args, 'INVALID_CODE', { pattern: /仅适配 A 股股票/ })
    }
    await expectReject(klineTool, { code, market }, 'INVALID_CODE', { pattern: /仅适配 A 股股票/ })
    await expectReject(chartTool, { code, market }, 'INVALID_CODE', { pattern: /仅适配 A 股股票/ })
  }
  // One unsupported symbol rejects the whole batch: never a partial page of wrong prices.
  await expectReject(quoteTool, { codes: ['600000', '510300'] }, 'INVALID_CODE', { pattern: /SH510300/ })
})

await test('analyze refuses an index: it has no financial statements', async () => {
  for (const args of [{ code: 'SH000001' }, { code: '000001', market: 1 }, { code: '399001' }, { code: '880001' }]) {
    await expectReject(analyzeTool, args, 'INVALID_CODE', { pattern: /没有财务报表/ })
  }
})

await test('assetTypeOf classifies by prefix, whatever market was guessed', async () => {
  const expected = {
    510300: 'fund', 159915: 'fund', 530001: 'fund', 123107: 'bond', '019547': 'bond', 110059: 'bond',
    204001: 'repo', 131800: 'repo', 900901: 'b-share', 200002: 'b-share',
    600000: 'stock', 688981: 'stock', 920001: 'stock',
  }
  for (const [code, type] of Object.entries(expected)) {
    assert.equal(codes.assetTypeOf(code, codes.marketOf(code)), type, code)
    assert.equal(codes.assetTypeOf(code, 0), type, `${code} with a wrong market`)
  }
  assert.equal(codes.assetTypeOf('000001', 0), 'stock')
  assert.equal(codes.assetTypeOf('000001', 1), 'index')
  assert.equal(codes.assetTypeOf('399001', 0), 'index')
  assert.equal(codes.assetTypeOf('880001', 2), 'index')
  assert.deepEqual(codes.unsupportedAssets([{ code: '600000', market: 1 }, { code: '000001', market: 1 }]), [])
  assert.equal(codes.unsupportedAssets([{ code: '600000', market: 1 }, { code: '000001', market: 1 }], { allowIndex: false }).length, 1)
})

await test('indices stay usable for market context', async () => {
  const notes = []
  const q = await dataOrSkip(quoteTool, { codes: ['SH000001', '399001'] })
  if (q) assert.ok(q.quotes.length >= 1 && q.quotes.every(row => row.price > 0), 'index quotes must carry a price')
  else notes.push('quote')
  const k = await dataOrSkip(klineTool, { code: 'SH000001', count: 5 })
  if (k) {
    assert.equal(k.market, 1)
    assert.ok(k.bars.length > 0)
    assert.match(klineTool.output.render({}, k)[0].text, /^# SH000001 day K 线/m)
  } else notes.push('kline')
  const c = await dataOrSkip(chartTool, { code: 'SH000001', count: 30 })
  if (c) assert.ok(fs.existsSync(c.path), 'chart file must exist')
  else notes.push('chart')
  const m = await dataOrSkip(marketTool, { action: 'overview' })
  if (m && m.ok !== false) assert.ok(Array.isArray(m.indices))
  else notes.push('market')
  return notes.length ? `skipped: ${notes.join(', ')}` : ''
})

await test('market search still finds non-stock instruments and labels them', async () => {
  const v = await dataOrSkip(marketTool, { action: 'search', query: '510300' })
  if (!v) return 'skipped'
  assert.ok(Array.isArray(v.rows))
  for (const row of v.rows) assert.ok(typeof row.assetType === 'string', `row ${row.code} must carry assetType`)
  const etf = v.rows.find(row => row.code === '510300')
  if (etf) {
    assert.equal(etf.assetType, 'fund')
    assert.ok(v.warnings.some(w => /不在报价\/分析适配范围/.test(w)), 'out-of-scope rows must be flagged')
  }
  const text = marketTool.output.render({}, v)[0].text
  assert.match(text, /资产类别/)
  assert.match(text, /适配范围/)
})

// ── 6. range counts add up ──────────────────────────────────────────────────
await test('range counts add up: scanned = readable + empty + short + no-stats', async () => {
  const v = await dataOrSkip(rangeTool, { months: 1, limit: 1, livePrice: false, adjust: false })
  if (!v) return 'skipped'
  assert.equal(v.universeCount, v.scanned)
  assert.equal(v.scanned, v.readable + v.emptyFiles + v.shortSamples + v.noStats)
  assert.ok(v.readable > 0, 'a one-month window must still have usable samples')
  assert.match(rangeTool.output.render({}, v)[0].text, /本次扫描 \d+ 只 = 有效样本 \d+ 只 \+ 空\/缺失 \d+ 只 \+ 样本不足 \d+ 只/)
})

await test('range render states the identity for a crafted result', async () => {
  const text = rangeTool.output.render({}, {
    ok: true,
    window: { from: '2026-01-01', to: '2026-02-01' },
    universe: 'all', scanned: 5608, readable: 5579, emptyFiles: 3, shortSamples: 26, noStats: 0,
    matched: 10, returned: 1, rows: [], minBars: 20, readMB: 1, warnings: [],
    asOf: '2026-02-01T00:00:00.000Z', source: 'tdx-local-daily',
  })[0].text
  assert.match(text, /本次扫描 5608 只 = 有效样本 5579 只 \+ 空\/缺失 3 只 \+ 样本不足 26 只（窗口内不足 20 根）/)
})

// ── 7. titles keep the market prefix ────────────────────────────────────────
await test('kline and chart titles carry the market prefix', async () => {
  const bar = { date: '2026-12-10', open: 1, high: 2, low: 0.5, close: 1.5, pct: 1, amount: 100 }
  const base = { ok: true, code: '000001', period: 'day', bars: [bar], lastDate: bar.date, adjust: 'none', source: 'tdx-protocol', warnings: [], asOf: '2026-12-11T00:00:00.000Z' }
  assert.match(klineTool.output.render({}, { ...base, market: 1 })[0].text, /^# SH000001 day K 线/m)
  assert.match(klineTool.output.render({}, { ...base, market: 0 })[0].text, /^# SZ000001 day K 线/m)
  const chart = chartTool.output.render({}, { ...base, market: 1, path: 'C:/x.svg', width: 100, height: 50 })[0].text
  assert.match(chart, /^# SH000001 day 图表/m)
  assert.match(chart, /!\[SH000001 day K线\]/)
  // generateChart publishes the prefixed symbol; the tool prefers it.
  const published = chartTool.output.render({}, { ...base, market: 1, symbol: 'SH000001', path: 'C:/x.svg', width: 1000, height: 660 })[0].text
  assert.match(published, /^# SH000001 day 图表/m)
  assert.match(published, /!\[SH000001 day K线\]/)
})

// ── 8. cleanCode ────────────────────────────────────────────────────────────
await test('cleanCode refuses characters it cannot explain', async () => {
  for (const input of ['600519abc', '600519(贵州茅台)', '6005 19x', 'abc', '6005199', '60051', '', '600519.']) {
    assert.throws(() => codes.parseSymbol(input), (error) => error.code === 'INVALID_CODE', `must reject ${JSON.stringify(input)}`)
  }
  const legal = [
    ['SH600000', { code: '600000', market: 1 }],
    ['600000.SH', { code: '600000', market: 1 }],
    ['1.600000', { code: '600000', market: 1 }],
    ['1600000', { code: '600000', market: 1 }],
    ['sh600000', { code: '600000', market: 1 }],
    [' 600519 ', { code: '600519', market: 1 }],
    ['600519', { code: '600519', market: 1 }],
    ['SZ000001', { code: '000001', market: 0 }],
    ['0.000001', { code: '000001', market: 0 }],
    ['0000001', { code: '000001', market: 0 }],
    ['000001', { code: '000001', market: 0 }],
    ['SH000001', { code: '000001', market: 1 }],
    ['BJ920001', { code: '920001', market: 2 }],
  ]
  for (const [input, expected] of legal) assert.deepEqual(codes.parseSymbol(input), expected, input)
})

// ── quote time ──────────────────────────────────────────────────────────────
await test('an impossible print time renders as「—」, never as a stitched timestamp', async () => {
  assert.equal(isQuoteTime('14:39:46.767'), true)
  assert.equal(isQuoteTime('09:30'), true)
  assert.equal(isQuoteTime('1532:07:19.970'), false)
  assert.equal(isQuoteTime('24:00'), false)
  assert.equal(isQuoteTime('12:60'), false)
  assert.equal(isQuoteTime(null), false)
  const value = {
    ok: true,
    quotes: [{ code: '600000', market: 1, name: '浦发银行', price: 10, pct: 1, change: 0.1, high: 11, low: 9, vol: 1000, amount: 1e6, time: '1532:07:19.970', bid: [], ask: [], bidVol: [], askVol: [] }],
    missing: [], rejected: [], warnings: [], tradeDate: '2026-12-03',
    sourceTime: '2026-12-03 1532:07:19.970', asOf: '2026-12-03T07:32:00.000Z', source: 'tdx-protocol',
  }
  const text = quoteTool.output.render({}, value)[0].text
  assert.ok(!text.includes('1532'), 'the impossible time must not reach the page')
  assert.match(text, /服务端行情时间：—/)
  assert.match(text, /\| — \|/)
})

// ── screen rank percentile ──────────────────────────────────────────────────
await test('the screen score is published as a rank percentile, not an absolute score', async () => {
  const rows = [{ score: 10 }, { score: 30 }, { score: 20 }]
  rankWithinPool(rows)
  assert.deepEqual(rows.map(row => row.rankPercentile), [55, 100, 77.5])
  assert.deepEqual(rows.map(row => row.rawScore), [10, 30, 20])
  const text = screenTool.output.render({}, {
    ok: true, preset: 'momentum', universe: 'all', technical: true, complete: true,
    rows: [{ code: '600000', market: 1, name: '浦发银行', price: 10, pct: 1, rankPercentile: 100, reasons: [] }],
    warnings: [], asOf: '2026-12-11T00:00:00.000Z', source: 'eastmoney+tdx',
  })[0].text
  assert.match(text, /排名百分位\*/)
  assert.match(text, /跨日、跨股票池不可比/)
  assert.doesNotMatch(text, /相对评分/)
  assert.match(text, /\| 100\.0 \|/)
})

// ── legal boundaries ────────────────────────────────────────────────────────
await test('the legal boundaries are accepted, not clamped', async () => {
  assert.deepEqual(normalizeWindow({ months: 1 }, { cutoff: '2026-12-01' }), { from: '2026-11-01', to: '2026-12-01', months: 1 })
  assert.deepEqual(normalizeWindow({ months: 240 }, { cutoff: '2026-12-01' }), { from: '2006-12-01', to: '2026-12-01', months: 240 })
  for (const [value, min, max] of [[5, 5, 2000], [2000, 5, 2000], [30, 30, 500], [500, 30, 500], [1, 1, 200], [200, 1, 200], [1, 1, 240], [240, 1, 240], [0, 0, 5000], [5000, 0, 5000]]) {
    codes.assertIntArg('probe', value, { min, max })
  }
  for (const count of [5, 2000]) {
    const k = await dataOrSkip(klineTool, { code: '600519', count })
    if (k) assert.equal(k.barsRequested, count)
  }
  const r = await dataOrSkip(rangeTool, { months: 1, limit: 200, livePrice: false, adjust: false })
  if (r) assert.ok(r.returned <= 200)
})

// ── lossless envelope ───────────────────────────────────────────────────────
await test('every rejection is a lossless JSON envelope', async () => {
  const { value } = await call(quoteTool, { codes: ['510300'] })
  assert.ok(isStrictJson(value))
  assert.deepEqual(Object.keys(value).sort(), ['asOf', 'degraded', 'error', 'ok', 'warnings'])
  const { value: kline } = await call(klineTool, { code: '600519', count: 0 })
  assert.ok(isStrictJson(kline))
})

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} contract checks passed; slowest rejection ${worstRejectMs.toFixed(1)}ms (budget ${BUDGET_MS}ms)`)
if (skipped.length) console.log(`skipped (environment): ${[...new Set(skipped)].join(', ')}`)
disposePool()
process.exit(failed.length ? 1 : 0)
