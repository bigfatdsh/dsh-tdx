#!/usr/bin/env node
/**
 * Provider-layer regression suite: cancellation, cache guards, degradation.
 *
 * Self-contained and offline. Every network source is stubbed — `globalThis.fetch`
 * for Eastmoney/Xueqiu and the `TdxPool` prototype methods for the native 7709
 * protocol — so the suite opens no socket, writes nothing to a real TDX
 * installation and keeps its cache/state under a temp `DSH_TDX_DATA`.
 *
 * Run: node test/providers-extra.mjs      (exit code 1 on any failure)
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tdx-providers-'))
process.env.DSH_TDX_DATA = path.join(TMP, 'data')
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href)

const { BridgeError } = await load('lib/core/errors.js')
const { memoryCache } = await load('lib/core/state.js')
const { TdxPool } = await load('lib/tdx/protocol.js')
const { createConfig } = await load('lib/core/config.js')
const { setRuntime } = await load('lib/runtime.js')
const eastmoney = await load('lib/providers/eastmoney.js')
const xueqiu = await load('lib/providers/xueqiu.js')
const health = await load('lib/providers/health.js')
const datacenter = await load('lib/providers/datacenter.js')
const provider = await load('lib/tdx/provider.js')
const { financeTool, incomeCalibers } = await load('lib/tools/finance.js')
const { doctorTool } = await load('lib/tools/doctor.js')
const { researchTool } = await load('lib/tools/research.js')

// ── fixture ────────────────────────────────────────────────────────────────
const HOME = path.join(TMP, 'tdx')
for (const dir of ['vipdoc/sh/lday', 'vipdoc/sz/lday', 'vipdoc/bj/lday', 'T0002/blocknew']) {
  fs.mkdirSync(path.join(HOME, dir), { recursive: true })
}
fs.writeFileSync(path.join(HOME, 'TdxW.exe'), '')
const home = HOME
const config = createConfig({ tdxHome: HOME, screenConcurrency: 6 })
setRuntime({ config, home: HOME, version: 'test', packageName: 'dsh-tdx' })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// 600519 2026Q3 shapes (values as published by Eastmoney on 2026-12-11).
const DATE = '2026-09-30'
const perfRow = {
  SECURITY_CODE: '600519', SECURITY_NAME_ABBR: '贵州茅台', REPORTDATE: `${DATE} 00:00:00`, DATATYPE: '2026年 三季报',
  BASIC_EPS: 51.53, DEDUCT_BASIC_EPS: 51.3, TOTAL_OPERATE_INCOME: 1332.84e8, PARENT_NETPROFIT: 644.67e8,
  WEIGHTAVG_ROE: 24.47, YSTZ: 1.82, SJLTZ: -0.25, BPS: 216.95, XSMLL: 89.58, MGJYXJJE: 67.24,
  PUBLISHNAME: '白酒Ⅱ', BOARD_CODE: 'BK1277',
}
const balanceRow = {
  SECURITY_CODE: '600519', REPORT_DATE: `${DATE} 00:00:00`, TOTAL_ASSETS: 3183.05e8, TOTAL_LIABILITIES: 471.0e8,
  TOTAL_EQUITY: 2712.05e8, DEBT_ASSET_RATIO: 14.8, MONETARYFUNDS: 500e8, ACCOUNTS_RECE: 20e8, INVENTORY: 300e8, GOODWILL: 0,
}
const incomeRow = {
  SECURITY_CODE: '600519', REPORT_DATE: `${DATE} 00:00:00`, TOTAL_OPERATE_INCOME: 1332.84e8, OPERATE_INCOME: 1311.02e8,
  NETPROFIT: 667.17e8, PARENT_NETPROFIT: 644.67e8, OPERATE_PROFIT: 889.8e8, TOTAL_PROFIT: 890.18e8, INCOME_TAX: 223.01e8,
}
const cashRow = { SECURITY_CODE: '600519', REPORT_DATE: `${DATE} 00:00:00`, NETCASH_OPERATE: 250e8, NETCASH_INVEST: -100e8, NETCASH_FINANCE: -50e8 }
const valuationRow = {
  SECURITY_CODE: '600519', SECUCODE: '600519.SH', SECURITY_NAME_ABBR: '贵州茅台', BOARD_NAME: '酿酒行业',
  TOTAL_MARKET_CAP: 2e12, NOTLIMITED_MARKETCAP_A: 2e12, CLOSE_PRICE: 1500, CHANGE_RATE: 0.6, PE_TTM: 25, PB_MRQ: 8, TRADE_DATE: '2026-12-10 00:00:00',
}
const listRow = { f12: '600519', f14: '贵州茅台', f13: 1, f2: 1500, f3: 0.6, f4: 9, f5: 100, f6: 1.5e8, f18: 1490, f124: 1796970000, f9: 25, f115: 25, f20: 2e12, f23: 8, f100: '酿酒行业' }

function defaultRouter (url) {
  if (url.includes('datacenter-web.eastmoney.com')) {
    const data = url.includes('RPT_LICO_FN_CPD') ? [perfRow]
      : url.includes('RPT_DMSK_FN_BALANCE') ? [balanceRow]
        : url.includes('RPT_DMSK_FN_INCOME') ? [incomeRow]
          : url.includes('RPT_DMSK_FN_CASHFLOW') ? [cashRow]
            : url.includes('RPT_VALUEANALYSIS_DET') ? [valuationRow] : null
    if (!data) throw new Error(`unexpected report: ${url}`)
    return jsonResponse({ success: true, result: { data, count: data.length } })
  }
  if (url.includes('/api/qt/stock/get')) return jsonResponse({ rc: 0, data: { f57: '600519', f58: '贵州茅台', f43: 1500, f60: 1490, f169: 10, f170: 0.67, f164: 25, f167: 8, f116: 2e12, f188: 14.8 } })
  if (url.includes('/api/qt/clist/get')) return jsonResponse({ rc: 0, data: { total: 1, diff: [listRow] } })
  if (url.includes('/api/qt/stock/kline/get')) return jsonResponse({ rc: 0, data: { klines: ['2026-12-10,1490,1500,1510,1480,100,150000000,2,0.67,10,0.5'] } })
  if (url.includes('searchapi.eastmoney.com')) return jsonResponse({ QuotationCodeTable: { Data: [{ Code: '600519', Name: '贵州茅台', MktNum: 1, SecurityTypeName: '沪A', MarketType: '1' }] } })
  if (url === 'https://xueqiu.com/') return new Response('<html></html>', { status: 200, headers: { 'set-cookie': 'xq_a_token=test; path=/' } })
  if (url.includes('/v5/stock/quote.json')) {
    return jsonResponse({ data: { quote: { name: '贵州茅台', current: 1500, percent: 0.67, pe_ttm: 25, pb: 8, dividend_yield: 2, high52w: 2000, low52w: 1200, timestamp: 1796970000000 }, market: { status: '交易中' } } })
  }
  if (url.includes('/v5/stock/finance/cn/indicator.json')) {
    return jsonResponse({ data: { list: [{ report_date: 1796000000000, report_name: '2026三季报', basic_eps: [51.53, 51.6], avg_roe: [24.47, 24.5], total_revenue: [1332.84e8, 1332.84e8], net_profit_atsopc: [644.67e8, 644.67e8], asset_liab_ratio: [14.8, 14.8] }], quote_name: '贵州茅台', currency: 'CNY', last_report_name: '2026三季报' } })
  }
  throw new Error(`unexpected fetch: ${url}`)
}

const fetchLog = []
let router = defaultRouter
let hook = null
globalThis.fetch = async (input, init = {}) => {
  const url = String(input)
  fetchLog.push(url)
  if (hook) await hook(url, init)
  return router(url, init)
}

function recentBars (count) {
  const out = []
  const day = new Date()
  while (out.length < count) {
    const weekday = day.getUTCDay()
    if (weekday !== 0 && weekday !== 6) {
      const date = day.toISOString().slice(0, 10)
      const close = 1500 + out.length
      out.unshift({ date, open: close - 5, close, high: close + 10, low: close - 10, vol: 100, amount: 1.5e8 })
    }
    day.setUTCDate(day.getUTCDate() - 1)
  }
  return out
}

const poolCalls = { finance: 0, quotes: 0, bars: 0, xdxr: 0 }
const poolHooks = {}
TdxPool.prototype.finance = async function ({ market, code }, options = {}) {
  poolCalls.finance += 1
  if (poolHooks.finance) await poolHooks.finance(options)
  return { code, market, updatedDate: 20260930, zhuyingshouru: 1309.71e8, jinglirun: 644.67e8, zongzichan: 3183.05e8, jingzichan: 2712.05e8, jingyingxianjinliu: 250e8, meigujingzichan: 216.95, liudongfuzhai: 100e8, changqifuzhai: 0 }
}
TdxPool.prototype.quotes = async function (items, options = {}) {
  poolCalls.quotes += 1
  if (poolHooks.quotes) await poolHooks.quotes(items, options)
  return { quotes: items.map(x => ({ market: x.market, code: x.code, name: '', price: 1500, lastClose: 1490, open: 1495, high: 1510, low: 1480, vol: 100, amount: 1.5e8, pct: 0.67, change: 10, time: '15:00:00' })), orderMismatch: false, incomplete: false }
}
TdxPool.prototype.bars = async function (params, options = {}) {
  poolCalls.bars += 1
  if (poolHooks.bars) await poolHooks.bars(params, options)
  return { bars: recentBars(Math.max(1, Math.min(800, params.count ?? 30))) }
}
TdxPool.prototype.xdxr = async function (params, options = {}) {
  poolCalls.xdxr += 1
  if (poolHooks.xdxr) await poolHooks.xdxr(params, options)
  return []
}

// ── helpers ────────────────────────────────────────────────────────────────
const results = []
async function test (name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok - ${name}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`FAIL - ${name}\n  ${error?.stack ?? error}`)
  }
}

function reset () {
  memoryCache.clear()
  health.clearHealthCache()
  provider.resetNameIndex()
  provider.disposePool()
  router = defaultRouter
  hook = null
  for (const key of Object.keys(poolHooks)) delete poolHooks[key]
  for (const key of Object.keys(poolCalls)) poolCalls[key] = 0
  fetchLog.length = 0
}

const keys = prefix => [...memoryCache.map.keys()].filter(key => key.startsWith(prefix)).sort()

// Prose that must never reach a Chinese warning or error message. Machine codes
// (`HTTP_FAILED`, `UND_ERR_SOCKET`) and class names are identifiers, not prose.
const ENGLISH_PROSE = /This operation was aborted|AbortError|fetch failed|timeout after|socket hang up|is not iterable|Cannot read|undefined is not/i
function assertNoEnglish (text, label) {
  assert.ok(!ENGLISH_PROSE.test(String(text)), `${label}: English runtime text leaked: ${text}`)
}

async function assertAborted (promise, label) {
  let error = null
  try { await promise } catch (e) { error = e }
  assert.ok(error, `${label}: expected a rejection`)
  assert.ok(error instanceof BridgeError, `${label}: expected BridgeError, got ${error?.name}: ${error?.message}`)
  assert.equal(error.code, 'TDX_ABORTED', `${label}: expected TDX_ABORTED, got ${error.code}`)
  assert.match(error.message, /调用已取消/, `${label}: message must be Chinese`)
  assertNoEnglish(error.message, label)
}

const SYMBOL = { code: '600519', market: 1 }
const FINANCE = { config, home, limit: 2 }

function assertComplete (result, label) {
  assert.equal(result.degraded, false, `${label}: degraded must be false, warnings=${JSON.stringify(result.warnings)}`)
  assert.equal(result.eastmoney.performance.length, 1, `${label}: performance rows`)
  for (const name of ['balance', 'income', 'cashflow']) {
    assert.equal(result.eastmoney.statements[name].length, 1, `${label}: ${name} rows`)
  }
  assert.equal(result.source, 'tdx+em+xq', `${label}: source`)
  assert.deepEqual(result.reports.failed, [], `${label}: failed reports`)
  const text = result.warnings.join('\n')
  assert.ok(!/取消|aborted/i.test(text), `${label}: a cancelled warning survived: ${text}`)
  assertNoEnglish(text, label)
}

// ── 1. pre-cancelled calls: TDX_ABORTED, no fetch, no cache ────────────────
await test('预取消：所有 provider 入口快速返回 TDX_ABORTED，不取数、不写缓存', async () => {
  const ac = new AbortController()
  ac.abort()
  const signal = ac.signal
  const cases = [
    ['financials', () => eastmoney.financials({ code: '600519', signal })],
    ['stockDetail', () => eastmoney.stockDetail({ code: '600519', market: 1, signal })],
    ['quotesByCodes', () => eastmoney.quotesByCodes([{ code: '600519', market: 1 }], { signal })],
    ['industryPeers', () => eastmoney.industryPeers({ boardCode: 'BK1277', signal })],
    ['valuationSnapshot', () => eastmoney.valuationSnapshot({ signal })],
    ['allASnapshot', () => eastmoney.allASnapshot({ signal })],
    ['latestPerformance', () => eastmoney.latestPerformance({ signal })],
    ['industryRanking', () => eastmoney.industryRanking({ signal })],
    ['marketOverview', () => eastmoney.marketOverview({ signal })],
    ['dailyKline', () => eastmoney.dailyKline({ code: '600519', signal })],
    ['searchSecurities', () => eastmoney.searchSecurities('茅台', { signal })],
    ['xueqiuQuote', () => xueqiu.xueqiuQuote('600519', { market: 1, signal })],
    ['xueqiuFinance', () => xueqiu.xueqiuFinance('600519', { market: 1, signal })],
    ['xueqiuSnapshot', () => xueqiu.xueqiuSnapshot('600519', { market: 1, signal })],
    ['probeSource', () => health.probeSource('eastmoney.list', { signal })],
    ['sourceHealth', () => health.sourceHealth({ signal })],
    ['nativeQuotes', () => provider.nativeQuotes([SYMBOL], { config, home, signal })],
    ['quotes', () => provider.quotes([SYMBOL], { config, home, signal })],
    ['nativeBars', () => provider.nativeBars({ ...SYMBOL, config, home, signal })],
    ['bars', () => provider.bars(SYMBOL, { config, home, signal })],
    ['nativeFinance', () => provider.nativeFinance({ ...SYMBOL, config, home, signal })],
    ['nativeF10', () => provider.nativeF10(SYMBOL, { config, home, signal })],
    ['finance', () => provider.finance(SYMBOL, { ...FINANCE, signal })],
    ['nativeSnapshot', () => provider.nativeSnapshot({ config, home, signal })],
    ['nativeBreadth', () => provider.nativeBreadth({ config, home, signal })],
    ['marketOverview', () => provider.marketOverview({ config, home, signal })],
    ['search', () => provider.search('600519', { config, home, signal })],
    ['allStocks', () => provider.allStocks({ config, home, signal })],
  ]
  for (const [label, run] of cases) {
    reset()
    await assertAborted(run(), label)
    assert.equal(fetchLog.length, 0, `${label}: a cancelled call must not fetch`)
    assert.equal(Object.values(poolCalls).reduce((a, b) => a + b, 0), 0, `${label}: a cancelled call must not touch the native pool`)
    assert.deepEqual([...memoryCache.map.keys()], [], `${label}: a cancelled call must not write the cache`)
  }
})

await test('预取消：tdx_finance 工具返回 TDX_ABORTED，且后台不取数、不写缓存', async () => {
  reset()
  const ac = new AbortController()
  ac.abort()
  const started = Date.now()
  const value = await financeTool.execute({ code: '600519', periods: 2 }, { signal: ac.signal })
  assert.equal(value.ok, false)
  assert.equal(value.error.code, 'TDX_ABORTED')
  assert.ok(Date.now() - started < 1000, 'a pre-cancelled tool call must return immediately')
  await sleep(20)
  assert.equal(fetchLog.length, 0)
  assert.deepEqual(keys('finance:'), [])
  assert.deepEqual(keys('em:financials'), [])
})

// ── 2. cancelled mid-flight: nothing is cached ─────────────────────────────
await test('中途取消：响应到达后不写缓存，并抛出 TDX_ABORTED', async () => {
  const cases = [
    ['em:financials', signal => eastmoney.financials({ code: '600519', signal }), /RPT_LICO_FN_CPD/],
    ['em:detail', signal => eastmoney.stockDetail({ code: '600519', market: 1, signal }), /stock\/get/],
    ['em:industry', signal => eastmoney.industryPeers({ boardCode: 'BK1277', signal }), /clist\/get/],
    ['em:valuation', signal => eastmoney.valuationSnapshot({ signal }), /RPT_VALUEANALYSIS_DET/],
    ['em:industry-ranking', signal => eastmoney.industryRanking({ signal }), /clist\/get/],
    ['em:overview', signal => eastmoney.marketOverview({ signal }), /clist\/get/],
    ['xq:quote', signal => xueqiu.xueqiuQuote('600519', { market: 1, signal }), /quote\.json/],
    ['xq:indicator', signal => xueqiu.xueqiuFinance('600519', { market: 1, signal }), /indicator\.json/],
  ]
  for (const [prefix, run, pattern] of cases) {
    reset()
    const ac = new AbortController()
    hook = url => { if (pattern.test(url)) ac.abort() }
    await assertAborted(run(ac.signal), prefix)
    assert.deepEqual(keys(prefix), [], `${prefix}: a cancelled call must not write the cache`)
  }
  reset()
  const ac = new AbortController()
  hook = url => { if (/stock\/get/.test(url)) ac.abort() }
  await assertAborted(health.probeSource('eastmoney.detail', { signal: ac.signal }), 'probeSource')
  assert.equal(health.cachedHealth('eastmoney.detail'), null, 'a cancelled probe must not be cached')
})

await test('中途取消：原生池返回后不写缓存（quotes / bars / finance）', async () => {
  reset()
  let ac = new AbortController()
  poolHooks.quotes = () => ac.abort()
  await assertAborted(provider.quotes([SYMBOL], { config, home, signal: ac.signal }), 'quotes')
  assert.deepEqual(keys('quotes:'), [])

  reset()
  ac = new AbortController()
  poolHooks.bars = () => ac.abort()
  await assertAborted(provider.bars(SYMBOL, { config, home, count: 30, adjust: 'qfq', includeLocal: false, signal: ac.signal }), 'bars')
  assert.deepEqual(keys('bars:'), [])
  assert.deepEqual(keys('xdxr:'), [])

  reset()
  ac = new AbortController()
  hook = url => { if (/RPT_LICO_FN_CPD/.test(url)) ac.abort() }
  await assertAborted(provider.finance(SYMBOL, { ...FINANCE, signal: ac.signal }), 'finance')
  assert.deepEqual(keys('finance:'), [])
  assert.deepEqual(keys('em:financials'), [])
})

await test('共享取数：单个调用者取消不影响其他调用者，也不会缓存半成品', async () => {
  reset()
  const ac = new AbortController()
  hook = async url => { if (/clist\/get/.test(url)) await sleep(40) }
  const cancelled = eastmoney.allASnapshot({ signal: ac.signal })
  const joined = eastmoney.allASnapshot({})
  await sleep(5)
  ac.abort()
  await assertAborted(cancelled, 'cancelled caller')
  const result = await joined
  assert.equal(result.complete, true)
  assert.equal(result.rows.length, 1)
  assert.equal(memoryCache.get('em:all-a:v2')?.complete, true)
})

// ── 3. the P1 regression ───────────────────────────────────────────────────
await test('回归：预取消/中途取消后，正常 finance 调用完整且不降级（3 轮）', async () => {
  for (let round = 1; round <= 3; round++) {
    reset()
    const pre = new AbortController()
    pre.abort()
    await assertAborted(provider.finance(SYMBOL, { ...FINANCE, signal: pre.signal }), `round ${round} pre-abort`)
    assert.deepEqual(keys('finance:'), [], `round ${round}: pre-abort wrote the finance cache`)
    assert.deepEqual(keys('em:financials'), [], `round ${round}: pre-abort wrote the Eastmoney cache`)
    assertComplete(await provider.finance(SYMBOL, FINANCE), `round ${round} after pre-abort`)

    reset()
    const mid = new AbortController()
    hook = url => { if (/RPT_DMSK_FN_INCOME/.test(url)) mid.abort() }
    await assertAborted(provider.finance(SYMBOL, { ...FINANCE, signal: mid.signal }), `round ${round} mid-flight`)
    assert.deepEqual(keys('finance:'), [], `round ${round}: cancelled call wrote the finance cache`)
    assert.deepEqual(keys('em:financials'), [], `round ${round}: cancelled call wrote the Eastmoney cache`)
    assertComplete(await provider.finance(SYMBOL, FINANCE), `round ${round} after mid-flight`)
  }
})

// ── 4. localisation ────────────────────────────────────────────────────────
await test('AbortError 本地化：warnings 与错误里不出现英文运行时原文', async () => {
  const { failureText } = datacenter
  assert.equal(failureText(new DOMException('This operation was aborted', 'AbortError')), '请求已取消')
  const fetchFailed = new TypeError('fetch failed')
  fetchFailed.cause = { code: 'UND_ERR_SOCKET' }
  assert.equal(failureText(fetchFailed), '网络请求失败（UND_ERR_SOCKET）')
  assert.match(failureText(new Error('timeout after 20000ms')), /^请求超时/)
  assert.match(failureText(new BridgeError('HTTP_FAILED', '请求失败：https://x（This operation was aborted）')), /请求已取消/)
  assert.equal(failureText(new Error('boom')), '内部错误（Error）')
  assert.equal(failureText(new BridgeError('TDX_ABORTED', 'This operation was aborted')), '请求已取消')

  reset()
  hook = url => { if (/datacenter-web\.eastmoney\.com/.test(url)) throw new TypeError('fetch failed') }
  const result = await provider.finance(SYMBOL, FINANCE)
  assert.equal(result.degraded, true)
  assert.equal(result.warnings.filter(w => /网络请求失败/.test(w)).length, 4, `expected four localised report warnings: ${JSON.stringify(result.warnings)}`)
  for (const warning of result.warnings) assertNoEnglish(warning, 'finance warning')
})

// ── 5. degradation semantics ───────────────────────────────────────────────
await test('finance 降级语义：报表全失败 / 部分失败 / 东财不可用 ⇒ degraded=true', async () => {
  const fail = pattern => { hook = url => { if (pattern.test(url)) throw new BridgeError('HTTP_STATUS', `HTTP 503 ${url}`, { retryable: false }) } }

  reset()
  fail(/datacenter-web\.eastmoney\.com/)
  const all = await provider.finance(SYMBOL, FINANCE)
  assert.equal(all.degraded, true, 'four failed reports must degrade')
  assert.deepEqual([...all.reports.failed].sort(), ['balance', 'cashflow', 'income', 'performance'])
  assert.ok(all.warnings.some(w => /四张报表.*全部获取失败/.test(w)), `missing aggregate warning: ${JSON.stringify(all.warnings)}`)
  assert.equal(all.source, 'tdx+xq', 'a source that contributed nothing must not be listed')
  assert.equal(all.eastmoney.performance.length, 0)

  reset()
  fail(/RPT_DMSK_FN_CASHFLOW/)
  const partial = await provider.finance(SYMBOL, FINANCE)
  assert.equal(partial.degraded, true, 'a missing statement must degrade')
  assert.deepEqual(partial.reports.failed, ['cashflow'])
  assert.ok(partial.warnings.some(w => /部分缺失：现金流量表/.test(w)), `missing partial warning: ${JSON.stringify(partial.warnings)}`)
  assert.equal(partial.eastmoney.statements.balance.length, 1)

  reset()
  router = url => (/datacenter-web\.eastmoney\.com/.test(url) ? jsonResponse({ success: true, result: { data: { not: 'an array' } } }) : defaultRouter(url))
  const down = await provider.finance(SYMBOL, FINANCE)
  assert.equal(down.degraded, true)
  assert.equal(down.eastmoney, null)
  assert.equal(down.source, 'tdx+xq')
  assert.ok(down.warnings.some(w => /四张报表.*全部获取失败/.test(w)))
  for (const warning of down.warnings) assertNoEnglish(warning, 'eastmoney-down warning')

  reset()
  const healthy = await provider.finance(SYMBOL, FINANCE)
  assert.equal(healthy.degraded, false)
  assert.deepEqual(healthy.reports.failed, [])

  reset()
  const perfOnly = await provider.finance(SYMBOL, { ...FINANCE, includeStatements: false })
  assert.equal(perfOnly.degraded, false)
  assert.equal(perfOnly.eastmoney.statements, null)
  assert.equal(fetchLog.filter(url => url.includes('datacenter-web.eastmoney.com')).length, 1, 'statements:false must not request the three statements')

  reset()
  poolHooks.finance = () => { throw new BridgeError('TDX_QUOTE_FAILED', '连接失败', { retryable: false }) }
  hook = url => { throw new BridgeError('HTTP_STATUS', `HTTP 503 ${url}`, { retryable: false }) }
  await assert.rejects(provider.finance(SYMBOL, FINANCE), error => error.code === 'FINANCE_ALL_SOURCES_FAILED')
})

// ── 6. xdxr cache ──────────────────────────────────────────────────────────
await test('除权事件缓存：同一只只取一次，force 穿透，取消不写入', async () => {
  reset()
  const opts = { config, home, count: 30, adjust: 'qfq', includeLocal: false }
  const first = await provider.bars(SYMBOL, opts)
  const second = await provider.bars(SYMBOL, opts)
  assert.equal(poolCalls.xdxr, 1, 'the second call must reuse the cached events')
  assert.deepEqual(first.bars.map(b => b.close), second.bars.map(b => b.close))
  await provider.bars(SYMBOL, { ...opts, force: true })
  assert.equal(poolCalls.xdxr, 2, 'force must bypass the cache')

  reset()
  const ac = new AbortController()
  poolHooks.xdxr = () => ac.abort()
  await assertAborted(provider.bars(SYMBOL, { ...opts, signal: ac.signal }), 'xdxr abort')
  assert.deepEqual(keys('xdxr:'), [])
})

// ── 7. doctor ──────────────────────────────────────────────────────────────
await test('doctor 渲染：warn/fail 项的 remediation 必须输出', async () => {
  const value = {
    ok: true,
    checks: [
      { id: 'protocol.quote', status: 'fail', detail: '原生协议不可用：连接失败', remediation: '检查 7709 端口与网络' },
      { id: 'tdx.local-data', status: 'warn', detail: '本地日线偏旧', remediation: '在通达信执行盘后数据下载' },
      { id: 'tdx.install', status: 'pass', detail: '已定位通达信' },
    ],
    summary: '存在 1 个失败项，相关能力可能不可用。',
    warnings: [],
    asOf: new Date().toISOString(),
    source: 'tdx+eastmoney+xueqiu',
  }
  const text = doctorTool.output.render(null, value)[0].text
  assert.ok(text.includes('## 修复建议'), 'remediation section missing')
  assert.ok(text.includes('检查 7709 端口与网络'), 'fail remediation missing')
  assert.ok(text.includes('在通达信执行盘后数据下载'), 'warn remediation missing')
  assert.ok(text.includes('`protocol.quote`'), 'check id missing')
  const failure = doctorTool.output.render(null, { ok: false, error: { code: 'TDX_ABORTED', message: '调用已取消（宿主超时或用户中断）。', remediation: '稍后重试' }, warnings: [] })[0].text
  assert.ok(failure.includes('TDX_ABORTED') && failure.includes('稍后重试'), 'failure envelope must show code and remediation')
})

await test('doctor 深检：单项失败只产生一行，不整体崩溃', async t => {
  if (process.platform !== 'win32') {
    console.log('  (skipped: the bridge is Windows-only)')
    return
  }
  reset()
  poolHooks.bars = () => { throw new BridgeError('TDX_REQUEST_TIMEOUT', '行情请求超时', { retryable: false }) }
  hook = url => {
    if (url.includes('stock.xueqiu.com')) throw new TypeError('fetch failed')
    if (url.includes('RPT_VALUEANALYSIS_DET')) throw new BridgeError('HTTP_STATUS', `HTTP 503 ${url}`, { retryable: false })
    return undefined
  }
  const original = router
  router = url => hook(url) ?? original(url)
  const value = await doctorTool.execute({ deep: true }, {})
  assert.equal(value.ok, false, 'a failing check must flip ok')
  const byId = new Map(value.checks.map(c => [c.id, c]))
  for (const id of ['tdx.install', 'protocol.quote', 'protocol.bars', 'source.eastmoney', 'source.xueqiu', 'source.health', 'plugin.data-dir', 'plugin.version']) {
    assert.ok(byId.has(id), `missing check: ${id}`)
  }
  assert.equal(byId.get('protocol.bars').status, 'fail')
  assert.equal(byId.get('source.xueqiu').status, 'warn', 'a failing Xueqiu probe is a warn row')
  assertNoEnglish(byId.get('source.xueqiu').detail, 'xueqiu row')
  for (const check of value.checks) assertNoEnglish(check.detail, check.id)
  const text = doctorTool.output.render(null, value)[0].text
  for (const check of value.checks.filter(c => c.status !== 'pass' && c.remediation)) {
    assert.ok(text.includes(check.remediation), `remediation not rendered for ${check.id}`)
  }
})

// ── 8. research routes ─────────────────────────────────────────────────────
await test('research routes：目录 ≥12 条，逐条带用途与参数，且只用代码里真实存在的地址', async () => {
  reset()
  const value = await researchTool.execute({ source: 'routes' }, {})
  const catalog = value.catalog
  assert.ok(Array.isArray(catalog) && catalog.length >= 12, `catalog too small: ${catalog?.length}`)
  const origins = [
    ...Object.values(eastmoney.EM_ENDPOINTS),
    datacenter.DATACENTER_URL,
    xueqiu.XUEQIU_API,
    'https://xueqiu.com/',
    'https://data.eastmoney.com/',
    'https://quote.eastmoney.com/',
  ]
  const ids = new Set()
  for (const route of catalog) {
    assert.ok(route.id && !ids.has(route.id), `duplicate or missing id: ${route.id}`)
    ids.add(route.id)
    assert.ok(route.purpose?.length > 4, `${route.id}: purpose`)
    assert.ok(route.params?.length > 0, `${route.id}: params`)
    assert.ok(route.target?.length > 0, `${route.id}: target`)
    if (/^https?:/.test(route.target)) {
      assert.ok(origins.some(origin => route.target.startsWith(origin)), `${route.id}: unexpected origin ${route.target}`)
    }
  }
  assert.deepEqual([...new Set(catalog.map(r => r.source))].sort(), ['eastmoney', 'tdx', 'xueqiu'])
  const withCode = await researchTool.execute({ source: 'routes', code: '600519' }, {})
  assert.equal(withCode.code, '600519')
  assert.equal(withCode.catalog.find(r => r.id === 'xueqiu.page.quote').target, 'https://xueqiu.com/S/SH600519')
  assert.equal(withCode.xueqiu.quote, 'https://xueqiu.com/S/SH600519')
  const text = researchTool.output.render(null, withCode)[0].text
  assert.ok(text.includes('研究路线目录') && text.includes('https://xueqiu.com/S/SH600519'))
  const ac = new AbortController()
  ac.abort()
  const cancelled = await researchTool.execute({ source: 'routes' }, { signal: ac.signal })
  assert.equal(cancelled.error?.code, 'TDX_ABORTED')
})

// ── 9. finance rendering ───────────────────────────────────────────────────
await test('finance 渲染：口径标签与数值一致；缺值不渲染；statements:false 不出报表摘要', async () => {
  reset()
  const result = await provider.finance(SYMBOL, { ...FINANCE, includeStatements: true })
  const text = financeTool.output.render(null, result)[0].text
  const lines = text.split('\n')
  const rowOf = label => lines.find(line => line.startsWith(`| ${label} |`))
  // 「营业收入」 must never carry the 营业总收入 number, and 「净利润」 never the 归母 one.
  assert.ok(!lines.some(line => line.startsWith('| 营业收入 |') && line.includes('1332.84亿')), '营业收入 labelled with 营业总收入 value')
  assert.ok(!lines.some(line => line.startsWith('| 净利润 |') && line.includes('644.67亿')), '净利润 labelled with 归母净利润 value')
  assert.ok(rowOf('营业总收入')?.includes('1332.84亿'), '营业总收入 row')
  assert.ok(rowOf('营业收入')?.includes('1311.02亿'), `营业收入 row: ${rowOf('营业收入')}`)
  assert.ok(rowOf('营业收入')?.includes('利润表'), '营业收入 must name its source')
  assert.ok(rowOf('净利润')?.includes('667.17亿'), `净利润 row: ${rowOf('净利润')}`)
  assert.ok(rowOf('净利润')?.includes('利润表推导'), '净利润 must say it is derived')
  assert.ok(rowOf('归母净利润')?.includes('644.67亿'), '归母净利润 row')
  assert.ok(rowOf('通达信快照收入（口径不可判定）')?.includes('1309.71亿'), 'native snapshot row must be labelled as no-caliber')
  assert.ok(!text.includes('—%'), 'a missing ratio must drop its row, not print —%')

  // Live shape: OPERATE_INCOME is empty, so 营业收入 is derived exactly as the gate does.
  const live = incomeCalibers({ ...incomeRow, OPERATE_INCOME: null, INTEREST_NI: 21.82e8, FEE_COMMISSION_NI: -216201.81, EARNED_PREMIUM: null })
  assert.equal(Math.round(live.revenue.value / 1e6) / 100, 1311.02, `derived 营业收入: ${live.revenue.value}`)
  assert.match(live.revenue.basis, /利润表推导/)
  assert.equal(incomeCalibers({ ...incomeRow, OPERATE_INCOME: null, INDUSTRY_NAME: '银行' }).revenue.value, 1332.84e8, 'financial issuers are not reduced')
  assert.equal(incomeCalibers({ TOTAL_OPERATE_INCOME: 1, TOTAL_PROFIT: 2 }).netProfit.value, null, '净利润 needs both columns')
  assert.equal(incomeCalibers(null), null, 'no income statement, no calibers')

  // No income statement: the other calibers must not be inferred from the performance table.
  const noIncome = { ...result, eastmoney: { ...result.eastmoney, statements: { ...result.eastmoney.statements, income: [] } } }
  const noIncomeText = financeTool.output.render(null, noIncome)[0].text
  assert.ok(!noIncomeText.split('\n').some(line => line.startsWith('| 营业收入 |')), '营业收入 must not be inferred from the performance table')
  assert.ok(!noIncomeText.split('\n').some(line => line.startsWith('| 净利润 |')), '净利润 must not be inferred from the performance table')

  const perfOnly = await provider.finance(SYMBOL, { ...FINANCE, includeStatements: false })
  const perfOnlyText = financeTool.output.render(null, perfOnly)[0].text
  assert.ok(!perfOnlyText.includes('## 报表摘要'), 'statements:false must not render the statement summary')
  assert.ok(perfOnlyText.includes('## 业绩序列'))

  const empty = financeTool.output.render(null, { ok: true, code: '600519', source: 'tdx', warnings: [], checks: [], latest: null, native: null, eastmoney: null, xueqiu: null, xueqiuQuote: null })[0].text
  assert.ok(!empty.includes('—%') && !empty.includes('## 报表摘要') && !empty.includes('## 业绩序列'), 'missing data renders no table')

  const toolValue = await financeTool.execute({ code: '600519', periods: 2 }, {})
  assert.match(toolValue.calibers['latest.revenue'], /营业总收入/)
  assert.match(toolValue.calibers['native.zhuyingshouru'], /口径不可判定/)
  assert.equal(toolValue.calibers.income.revenue.value, 1311.02e8)
})

// ── 10. pool sizing ────────────────────────────────────────────────────────
await test('连接池：大小恒等于 screenConcurrency；10 路并发全部成功且能排空', async () => {
  reset()
  const pool = provider.getPool(config, home)
  assert.equal(pool.size, 6, 'pool size must be the configured concurrency')
  pool._create = async () => ({ connected: true, socket: { destroyed: false }, close () {} })
  const results = await Promise.all(Array.from({ length: 10 }, () => pool.exec(async () => { await sleep(15); return 'ok' })))
  assert.deepEqual(results, Array(10).fill('ok'))
  assert.equal(pool.size, 6, 'the pool must not resize itself under load')
  assert.equal(pool.queue.length, 0, 'the queue must drain')
  assert.equal(pool.stats.inUse, 0, 'every connection must be handed back')
  assert.equal(pool.stats.acquireTimeouts, 0)
  assert.equal(provider.poolStats().size, 6)
})

// ── report ─────────────────────────────────────────────────────────────────
const failures = results.filter(r => !r.ok)
console.log(`\n${results.length - failures.length}/${results.length} provider tests passed`)
provider.disposePool()
fs.rmSync(TMP, { recursive: true, force: true })
process.exit(failures.length ? 1 : 0)
