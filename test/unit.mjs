import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decodePrice, decodeVolume, parseQuotes, parseBars } from '../lib/tdx/protocol.js'
import { TdxPool } from '../lib/tdx/protocol.js'
import { parseSymbol, isIndex, marketOf, normalizeSymbols, priceLimitPercent, isLimitHit, tdxBlockCode, emSecid, xueqiuSymbol } from '../lib/core/codes.js'
import { computeTechnical, supportResistance, volatility, maxDrawdownStats, ema } from '../lib/analysis/indicators.js'
import { peProfile, peerPeStats, comparablePe, PE_KIND } from '../lib/analysis/valuation.js'
import { buildReport, adjudicateSignals, valuationScore } from '../lib/analysis/analyze.js'
import { __test as verifyTest } from '../lib/analysis/verify.js'
import { parseBlockConfig as blockConfig, normalizeCodes } from '../lib/tdx/blocks.js'
import { table, bridgeTool, displayCode, normalizeEnvelope } from '../lib/tools/common.js'
import { BridgeError } from '../lib/core/errors.js'
import { withTimeout, abortError, BUDGET } from '../lib/core/timeout.js'
import { windowStats, withPrice, applyCriteria, sortRows } from '../lib/analysis/range.js'
import { adjustBars, aggregateBars } from '../lib/tdx/provider.js'
import { readDailyWindow } from '../lib/tdx/history.js'
import { shiftMonths, normalizeWindow } from '../lib/tools/range.js'
import { screen } from '../lib/analysis/screen.js'
import { Config } from '../lib/core/config.js'
import { matchUniverse, isSTName, mapLimit } from '../lib/core/universe.js'
import { toLossless, isStrictJson } from '../lib/core/json.js'
import { num } from '../lib/core/util.js'

function putPrice (value) {
  const negative = value < 0
  value = Math.abs(value)
  let first = value & 0x3f
  value >>= 6
  if (negative) first |= 0x40
  if (value) first |= 0x80
  const out = [first]
  while (value) {
    let b = value & 0x7f
    value >>= 7
    if (value) b |= 0x80
    out.push(b)
  }
  return Buffer.from(out)
}

let passed = 0
const cases = []

// Tests are queued so async cases can be awaited in declaration order.
function test (name, fn) {
  cases.push([name, fn])
}

async function run () {
  for (const [name, fn] of cases) {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  }
}

test('decodePrice round-trips signed values', () => {
  for (const n of [0, 1, 63, 64, -1, 1055, -17224280, 798730]) {
    const b = putPrice(n)
    const [v, pos] = decodePrice(b, 0)
    assert.equal(v, n)
    assert.equal(pos, b.length)
  }
})

test('decodeVolume returns a finite non-negative number for a normal raw value', () => {
  const v = decodeVolume(0x12345678)
  assert.ok(Number.isFinite(v))
  assert.ok(v > 0)
})

test('quote parser reads price, close and amount from a real TDX record', () => {
  const body = Buffer.from(
    '011b010001363030303030dc119f10110e114baecacb0edf108ac061a5a7016b53494e84b631868a3000ab970a000198139502410287050c42038d0ea20b4304a30483174405800ba2af01560500000000eeffdc11',
    'hex',
  )
  const { quotes, incomplete } = parseQuotes(body, [{ market: 1, code: '600000' }])
  assert.equal(quotes.length, 1)
  assert.equal(quotes[0].code, '600000')
  assert.equal(quotes[0].price, 10.55)
  assert.equal(quotes[0].lastClose, 10.72)
  assert.equal(quotes[0].amount, 844421824)
  assert.equal(incomplete, false)
})

test('K-line parser reads a synthetic daily bar', () => {
  const buf = Buffer.alloc(64)
  buf.writeUInt16LE(1, 0)
  buf.writeUInt32LE(20261127, 2)
  let off = 6
  // absolute price = 10.55: openDiff=10550, close=0, high=10, low=-110
  const diffs = [putPrice(10550), putPrice(0), putPrice(10), putPrice(-110)]
  for (const d of diffs) { d.copy(buf, off); off += d.length }
  buf.writeFloatLE(798730, off); off += 4
  buf.writeFloatLE(844421824, off); off += 4
  const body = buf.subarray(0, off)
  const { bars } = parseBars(body, { category: 9 })
  assert.equal(bars.length, 1)
  assert.equal(bars[0].date, '2026-11-27')
  assert.equal(bars[0].open, 10.55)
  assert.equal(bars[0].close, 10.55)
  assert.equal(bars[0].vol, 798730)
})

test('symbol parsing keeps explicit market prefixes', () => {
  assert.deepEqual(parseSymbol('SH000001'), { code: '000001', market: 1 })
  assert.deepEqual(parseSymbol('000001'), { code: '000001', market: 0 })
  assert.deepEqual(parseSymbol('BJ920001'), { code: '920001', market: 2 })
  assert.equal(tdxBlockCode('600000', 1), '1600000')
  assert.equal(emSecid('600000', 1), '1.600000')
  assert.equal(xueqiuSymbol('920001', 2), 'BJ920001')
})

test('block config parser decodes GBK name and file stem', () => {
  const buf = Buffer.alloc(240)
  Buffer.from('b2e2cad4', 'hex').copy(buf, 0)
  Buffer.from('TEST', 'ascii').copy(buf, 50)
  Buffer.from('bbf9bdf0', 'hex').copy(buf, 120)
  Buffer.from('BASE', 'ascii').copy(buf, 170)
  const records = blockConfig(buf)
  assert.equal(records.length, 2)
  assert.equal(records[0].name, '测试')
  assert.equal(records[0].file, 'TEST')
  assert.equal(records[1].name, '基金')
  assert.equal(records[1].file, 'BASE')
})

test('technical indicators compute MA/MACD/RSI on a simple series', () => {
  const bars = Array.from({ length: 80 }, (_, i) => {
    const close = 10 + i * 0.1
    return { date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, open: close, high: close + 0.1, low: close - 0.1, close, vol: 1000 + i }
  })
  const t = computeTechnical(bars)
  assert.ok(t.ok)
  assert.ok(t.ma['20'] > 0)
  assert.ok(t.macd.dif !== null)
  assert.ok(t.rsi.rsi14 > 50)
  const levels = supportResistance(t, bars.at(-1).close)
  const keys = levels.map(x => `${x.type}:${x.price}`)
  assert.equal(new Set(keys).size, keys.length)
})

test('claim comparison respects percentage and price tolerances', () => {
  assert.equal(verifyTest.compareValue(10.55, 10.56, 0.02, 'price').ok, true)
  assert.equal(verifyTest.compareValue(-1.586, -1.59, 0.15, 'pct').ok, true)
  assert.equal(verifyTest.compareValue(10.55, 12, 0.02, 'price').ok, false)
})

test('markdown table escapes pipe characters', () => {
  const out = table(['A'], [['x|y']])
  assert.ok(out.includes('x\\|y'))
})

// ── Deadline / cancellation regressions ─────────────────────────────────────
// These lock in the fix for the "pool queue waits forever" hang: DSH timeouts
// are cooperative, so every wait the plugin performs must carry its own bound.

test('withTimeout rejects at the deadline and leaves no unhandled rejection', async () => {
  const late = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late failure')), 120))
  let unhandled = null
  const onUnhandled = (reason) => { unhandled = reason }
  process.on('unhandledRejection', onUnhandled)
  try {
    await assert.rejects(
      () => withTimeout(late, 20, { code: 'TDX_TEST_TIMEOUT' }),
      (error) => error.code === 'TDX_TEST_TIMEOUT' && error.retryable === true,
    )
    // The raced-out promise settles later; it must not surface as unhandled.
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(unhandled, null, 'the losing promise must keep a rejection handler')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('abortError is non-retryable and preserves a typed abort reason', () => {
  const typed = new AbortController()
  typed.abort(new BridgeError('TDX_TOOL_TIMEOUT', 'deadline', { retryable: true }))
  assert.equal(abortError(typed.signal).code, 'TDX_TOOL_TIMEOUT')

  const plain = new AbortController()
  plain.abort()
  const error = abortError(plain.signal)
  assert.equal(error.code, 'TDX_ABORTED')
  assert.equal(error.retryable, false)
})

test('pool: waiting for a connection times out instead of hanging forever', async () => {
  const pool = new TdxPool({ hosts: [], size: 1, acquireTimeoutMs: 40 })
  pool.all.push({ connected: true, socket: { destroyed: false }, close () { this.connected = false } })
  const started = Date.now()
  await assert.rejects(
    () => pool.acquire({ waitTimeoutMs: 40 }),
    (error) => error.code === 'TDX_POOL_TIMEOUT' && error.retryable === true,
  )
  assert.ok(Date.now() - started >= 30, 'should wait for the budget, not fail instantly')
  assert.equal(pool.queue.length, 0, 'timed-out waiter must leave the queue')
  assert.equal(pool.stats.acquireTimeouts, 1)
  assert.equal(pool.stats.inUse, 0)
  pool.close()
})

test('pool: an aborted caller leaves the queue immediately', async () => {
  const pool = new TdxPool({ hosts: [], size: 1, acquireTimeoutMs: 5_000 })
  pool.all.push({ connected: true, socket: { destroyed: false }, close () { this.connected = false } })
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('host deadline')), 20)
  const started = Date.now()
  await assert.rejects(
    () => pool.acquire({ signal: controller.signal }),
    (error) => error.code === 'TDX_ABORTED' && error.retryable === false,
  )
  assert.ok(Date.now() - started < 1_000, 'abort should not wait for the pool budget')
  assert.equal(pool.queue.length, 0)
  pool.close()
})

test('pool: exec always hands the connection back', async () => {
  const pool = new TdxPool({ hosts: [], size: 1, acquireTimeoutMs: 100 })
  const conn = { connected: true, socket: { destroyed: false }, close () { this.connected = false } }
  pool._obtain = async () => conn

  assert.equal(await pool.exec(async () => 'ok'), 'ok')
  assert.equal(pool.idle.length, 1, 'successful call returns the connection to idle')
  assert.equal(pool.stats.inUse, 0)

  const failure = new BridgeError('TDX_REQUEST_TIMEOUT', 'boom', { retryable: false })
  await assert.rejects(
    () => pool.exec(async () => { throw failure }),
    (error) => error === failure,
  )
  assert.equal(pool.idle.length, 0, 'failed call must not return a poisoned connection')
  assert.equal(pool.all.length, 0)
  assert.equal(pool.stats.inUse, 0)
})

test('bridgeTool: a hung tool returns a structured timeout and aborts inner work', async () => {
  let aborted = null
  const tool = bridgeTool({
    name: 'tdx_test_hang',
    description: 'test tool that never settles',
    parameters: { type: 'object', properties: {} },
    timeoutMs: 40,
    execute: (_args, exec) => new Promise(() => {
      exec.signal.addEventListener('abort', () => { aborted = exec.signal.reason })
    }),
  })
  const started = Date.now()
  const value = await tool.execute({}, {})
  assert.equal(value.ok, false)
  assert.equal(value.error.code, 'TDX_TOOL_TIMEOUT')
  assert.ok(Date.now() - started < 1_000, 'tool must not outlive its own budget')
  assert.ok(aborted, 'the inner signal must be aborted so pool/socket work is cancelled')
  assert.ok(BUDGET.toolMs >= 40)
})

test('pool: a stuck holder makes the next call fail fast instead of parking', async () => {
  // Reproduces the reported incident: one call holds the only connection and
  // never returns. Before the fix the next caller queued forever; now it gets a
  // retryable TDX_POOL_TIMEOUT inside one budget.
  const pool = new TdxPool({ hosts: [], size: 1, acquireTimeoutMs: 40 })
  pool.all.push({ connected: true, socket: { destroyed: false }, close () { this.connected = false } })
  const started = Date.now()
  await assert.rejects(
    () => pool.exec(async () => 'unreachable', { retries: 0 }),
    (error) => error.code === 'TDX_POOL_TIMEOUT' && error.retryable === true,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 500, `expected a bounded wait, took ${elapsed}ms`)
  assert.equal(pool.stats.acquireTimeouts, 1)
  assert.equal(pool.stats.queued, 0)
  pool.close()
})

// ── Historical window scan (tdx_range) ──────────────────────────────────────

function dayRecord (dateKey, open, high, low, close, amount = 1_000_000, vol = 10_000) {
  const buffer = Buffer.alloc(32)
  buffer.writeUInt32LE(dateKey, 0)
  buffer.writeUInt32LE(Math.round(open * 100), 4)
  buffer.writeUInt32LE(Math.round(high * 100), 8)
  buffer.writeUInt32LE(Math.round(low * 100), 12)
  buffer.writeUInt32LE(Math.round(close * 100), 16)
  buffer.writeFloatLE(amount, 20)
  buffer.writeUInt32LE(vol, 24)
  return buffer
}

function makeTempTdxHome (records) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tdx-histo-'))
  fs.mkdirSync(path.join(home, 'vipdoc', 'sh', 'lday'), { recursive: true })
  fs.writeFileSync(path.join(home, 'vipdoc', 'sh', 'lday', 'sh600000.day'), Buffer.concat(records))
  return home
}

test('windowStats computes range high/low, position, return, drawdown and jump flag', () => {
  const bars = [
    { date: '2020-01-02', open: 10, high: 11, low: 9, close: 10.5, amount: 100 },
    { date: '2020-01-03', open: 10.5, high: 16, low: 10, close: 15, amount: 200 },
    { date: '2020-06-01', open: 15, high: 15, low: 6, close: 6.5, amount: 300 },
    { date: '2020-12-31', open: 6.5, high: 8, low: 6, close: 7, amount: 400 },
  ]
  const stats = windowStats(bars)
  assert.equal(stats.high, 16)
  assert.equal(stats.highDate, '2020-01-03')
  assert.equal(stats.low, 6)
  assert.equal(stats.lowDate, '2020-06-01')
  assert.equal(stats.bars, 4)
  assert.equal(stats.returnPct, -33.33)
  assert.equal(stats.drawdownPct, -56.25)
  assert.equal(stats.positionPct, 10)
  assert.equal(stats.maxDrawdownPct, -56.67)
  assert.equal(stats.avgAmount, 250)
  assert.equal(stats.suspectAdjust, true, 'a 56% single-day drop must be flagged as a possible ex-rights event')

  const repriced = withPrice(stats, 12)
  assert.equal(repriced.price, 12)
  assert.equal(repriced.positionPct, 60)
  assert.equal(repriced.drawdownPct, -25)
  assert.equal(repriced.returnPct, 14.29)
})

test('range criteria and sorting behave like the tool contract', () => {
  const rows = [
    { code: '600000', name: '浦发银行', returnPct: 12, positionPct: 80 },
    { code: '002865', name: '钧达股份', returnPct: -40, positionPct: 5 },
    { code: '000001', name: '平安银行', returnPct: 3, positionPct: 45 },
  ]
  assert.equal(applyCriteria(rows, [{ field: 'positionPct', op: 'lt', value: 20 }]).length, 1)
  assert.equal(applyCriteria(rows, [{ field: 'code', op: 'in', value: ['600000', '000001'] }]).length, 2)
  assert.equal(applyCriteria(rows, [{ field: 'returnPct', op: 'between', value: [0, 20] }]).length, 2)
  assert.equal(sortRows(rows, { sortBy: 'returnPct', order: 'desc' })[0].code, '600000')
  assert.equal(sortRows(rows, { sortBy: 'returnPct', order: 'asc' })[0].code, '002865')
  assert.throws(() => applyCriteria(rows, [{ field: 'nope', op: 'gt', value: 1 }]), BridgeError)
})

test('window dates: absolute range, month default, and invalid input', () => {
  assert.deepEqual(normalizeWindow({ from: '2020-01-01', to: '2022-12-31' }, { cutoff: '2026-07-10' }),
    { from: '2020-01-01', to: '2022-12-31', months: 16 })
  assert.deepEqual(normalizeWindow({ to: '2022-12-31' }, { cutoff: '2026-07-10' }),
    { from: '2021-08-31', to: '2022-12-31', months: 16 })
  assert.deepEqual(normalizeWindow({ months: 6 }, { cutoff: '2026-07-10' }),
    { from: '2026-01-10', to: '2026-07-10', months: 6 })
  assert.equal(shiftMonths('2022-03-31', 1), '2022-02-28')
  assert.throws(() => normalizeWindow({ from: '2023-01-01', to: '2022-01-01' }, { cutoff: null }), BridgeError)
  assert.throws(() => normalizeWindow({ to: '2022/01/01' }, { cutoff: null }), BridgeError)
})

test('readDailyWindow returns exactly the requested window from a .day file', async () => {
  const records = []
  const start = Date.UTC(2020, 0, 1)
  for (let i = 0; i < 1200; i++) {
    const date = new Date(start + i * 86_400_000)
    const key = Number(`${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}`)
    const price = 10 + (i % 20) * 0.1
    records.push(dayRecord(key, price, price + 0.2, price - 0.2, price))
  }
  const home = makeTempTdxHome(records)
  try {
    const full = await readDailyWindow(home, { market: 1, code: '600000' })
    assert.equal(full.bars.length, 1200)
    assert.equal(full.lastDate, '2023-04-14')

    const window = await readDailyWindow(home, { market: 1, code: '600000', from: '2021-01-01', to: '2021-12-31' })
    assert.equal(window.bars[0].date, '2021-01-01')
    assert.equal(window.bars.at(-1).date, '2021-12-31')
    assert.equal(window.bars.length, 365)
    assert.ok(window.bytes < Buffer.concat(records).length, 'window read must be smaller than the whole file')

    const missing = await readDailyWindow(home, { market: 1, code: '600001' })
    assert.equal(missing.exists, false)
    assert.deepEqual(missing.bars, [])

    const future = await readDailyWindow(home, { market: 1, code: '600000', from: '2030-01-01' })
    assert.equal(future.bars.length, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ── Data-semantics regressions (QA report 2026-11-30) ───────────────────────

test('isIndex is market-scoped: 000688/000016 are SZ stocks, SH indices only on market 1', () => {
  assert.equal(isIndex('000688', 0), false, '000688 is 国城矿业 on Shenzhen')
  assert.equal(isIndex('000016', 0), false, '000016 is *ST康佳A on Shenzhen')
  assert.equal(isIndex('000688', 1), true, '000688 is STAR 50 on Shanghai')
  assert.equal(isIndex('000016', 1), true, '000016 is SSE 50 on Shanghai')
  assert.equal(isIndex('000001', 1), true, 'SH000001 is the Shanghai index')
  assert.equal(isIndex('000001', 0), false, '000001 alone is Ping An Bank')
  assert.equal(isIndex('399001', 0), true)
  assert.equal(isIndex('899050', 2), true)
  assert.equal(isIndex('600000', 1), false)
})

test('marketOf routes convertible bonds to the right exchange', () => {
  assert.equal(marketOf('113001'), 1, 'SH convertible bond')
  assert.equal(marketOf('110059'), 1)
  assert.equal(marketOf('123001'), 0, 'SZ convertible bond')
  assert.equal(marketOf('127045'), 0)
  assert.equal(marketOf('600000'), 1)
  assert.equal(marketOf('000001'), 0)
})

test('claim comparison normalizes 亿/万 units and numeric strings', () => {
  assert.equal(verifyTest.compareValue(351_376_594_065, 3513.77, 0.03, 'marketCap').ok, true, '亿元 market cap')
  assert.equal(verifyTest.compareValue(351_376_594_065, '3513.77 亿元', 0.03, 'marketCap').ok, true)
  assert.equal(verifyTest.compareValue(-1.586, '-1.59%', 0.15, 'pct').ok, true, 'string percentage claim')
  assert.equal(verifyTest.compareValue(10.55, '10.55', 0.02, 'price').ok, true)
  assert.equal(verifyTest.compareValue(10.55, 12, 0.02, 'price').ok, false)
  assert.equal(verifyTest.compareValue(12_3456_0000, 12.3456, 0.03, 'revenue').ok, true, 'value written in 亿')
})

test('code extraction ignores figures followed by units and keeps name/code pairs', () => {
  const rows = verifyTest.extractCodes('公司营收 123456 万元，浦发银行（600000）收盘 10.55，上证指数 SH000001 上涨。', [])
  const codes = rows.map(item => item.code)
  assert.ok(codes.includes('600000'))
  assert.ok(codes.includes('000001'))
  assert.equal(codes.includes('123456'), false, 'a revenue figure is not a security code')
  assert.equal(rows.find(item => item.code === '600000').contextual, true)
})

test('name mentions are extracted even when the name is wrong', () => {
  const mentions = verifyTest.extractNameMentions('工商银行（600000）与 600519（贵州茅台）')
  assert.equal(mentions.find(item => item.code === '600000').name, '工商银行')
  assert.equal(mentions.find(item => item.code === '600519').name, '贵州茅台')
})

test('adjustBars supports qfq and hfq directions', () => {
  const bars = [
    { date: '2020-01-02', open: 20, high: 20, low: 20, close: 20 },
    { date: '2020-06-01', open: 10, high: 10, low: 10, close: 10 },
    { date: '2020-12-31', open: 11, high: 11, low: 11, close: 11 },
  ]
  // 10-for-10 bonus: theoretical price = prevClose / 2.
  const events = [{ date: 20200601, category: 1, songzhuangu: 10, fenhong: 0, peigu: 0, peigujia: 0 }]
  const qfq = adjustBars(bars, events, { mode: 'qfq' })
  assert.equal(qfq[0].close, 10)
  assert.equal(qfq[1].close, 10)
  const hfq = adjustBars(bars, events, { mode: 'hfq' })
  assert.equal(hfq[0].close, 20, 'hfq keeps the earliest price')
  assert.equal(hfq[1].close, 20)
  assert.equal(hfq[2].close, 22)
})

test('aggregateBars buckets daily bars into ISO weeks and months', () => {
  const daily = [
    { date: '2026-01-05', open: 1, high: 2, low: 1, close: 1.5, vol: 10, amount: 100 },
    { date: '2026-01-06', open: 1.5, high: 3, low: 1, close: 2, vol: 20, amount: 200 },
    { date: '2026-01-12', open: 2, high: 2.5, low: 1.8, close: 1.9, vol: 5, amount: 50 },
  ]
  const weekly = aggregateBars(daily, 5)
  assert.equal(weekly.length, 2)
  assert.equal(weekly[0].high, 3)
  assert.equal(weekly[0].close, 2)
  assert.equal(weekly[0].vol, 30)
  assert.equal(weekly[0].date, '2026-01-06')
  const monthly = aggregateBars(daily, 6)
  assert.equal(monthly.length, 1)
  assert.equal(monthly[0].amount, 350)
})

test('range position is not clamped when the price leaves the window', () => {
  const bar = { date: '2020-01-02', open: 10, high: 12, low: 8, close: 10, amount: 1 }
  const stats = windowStats([bar])
  assert.equal(stats.positionStatus, 'inside')
  const below = withPrice(stats, 6)
  assert.equal(below.positionStatus, 'below')
  assert.equal(below.positionPct, -50)
  const above = withPrice(stats, 14)
  assert.equal(above.positionStatus, 'above')
  assert.equal(above.positionPct, 150)
})

test('displayCode turns TDX block codes into exchange-prefixed codes', () => {
  assert.equal(displayCode('1600000'), 'SH600000')
  assert.equal(displayCode('0000001'), 'SZ000001')
  assert.equal(displayCode('2300750'), 'BJ300750')
  assert.equal(displayCode('600000'), '600000')
})

test('screen rejects an unknown dataSource instead of silently defaulting', async () => {
  await assert.rejects(
    () => screen({ preset: 'custom', dataSource: 'yahoo' }),
    (error) => error.code === 'INVALID_ARGS',
  )
})

test('universe filters derive the board from the code when the row has none', () => {
  const row = (code, market, extra = {}) => ({ code, market, ...extra })
  assert.equal(matchUniverse(row('600000', 1), 'main'), true)
  assert.equal(matchUniverse(row('300750', 0), 'gem'), true)
  assert.equal(matchUniverse(row('300750', 0), 'main'), false)
  assert.equal(matchUniverse(row('688981', 1), 'star'), true)
  assert.equal(matchUniverse(row('920001', 2), 'bj'), true)
  assert.equal(matchUniverse(row('600000', 1, { board: '主板' }), 'main'), true)
  assert.equal(matchUniverse(row('000001', 0, { name: '*ST康佳A' }), 'excludeST'), false)
  assert.equal(matchUniverse(row('000002', 0, { name: '万科A' }), 'excludeST'), true)
  assert.equal(isSTName('海润退'), true, 'delisting suffix 退')
  assert.equal(isSTName('退市海润'), false, 'a former name is not a current ST flag')
  assert.equal(isSTName('浦发银行'), false)
})

test('mapLimit keeps input order under concurrency', async () => {
  const out = await mapLimit([1, 2, 3, 4, 5], 2, async n => {
    await new Promise(resolve => setTimeout(resolve, (6 - n) * 5))
    return n * 2
  })
  assert.deepEqual(out, [2, 4, 6, 8, 10])
})

test('toLossless makes tool results survive the DSH JSON check', () => {
  const value = {
    ok: true,
    missing: undefined,
    checks: [{ id: 'a', remediation: undefined }, { id: 'b', remediation: 'x' }],
    ratio: Number.NaN,
    series: [1, undefined, Number.POSITIVE_INFINITY],
    when: new Date('2026-12-01T00:00:00Z'),
    nested: { keep: 1, drop: undefined },
  }
  const safe = toLossless(value)
  assert.equal('missing' in safe, false)
  assert.equal('remediation' in safe.checks[0], false)
  assert.equal(safe.checks[1].remediation, 'x')
  assert.equal(safe.ratio, null)
  assert.deepEqual(safe.series, [1, null, null])
  assert.equal(safe.when, '2026-12-01T00:00:00.000Z')
  assert.deepEqual(safe.nested, { keep: 1 })
  assert.equal(JSON.stringify(safe).includes('null'), true)
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  assert.equal(JSON.stringify(toLossless(cyclic)), '{"a":1}')
})

test('stated change detection feeds the percent mismatch check', () => {
  const stated = verifyTest.extractStatedChanges('涨跌幅 +9.99%，另一下跌 3.2%，20日涨幅 12%')
  assert.deepEqual(stated.map(item => item.pct), [9.99, -3.2, 12])
})

test('value-proxy preset works on partial fundamentals', async () => {
  const { applyPreset } = await import('../lib/analysis/screen.js')
  assert.equal(applyPreset({ roe: 8, revenueYoY: 12 }, 'value'), false, 'value needs PE/PB')
  assert.equal(applyPreset({ roe: 8, revenueYoY: 12 }, 'value-proxy'), true)
  assert.equal(applyPreset({ roe: -1, revenueYoY: 12 }, 'value-proxy'), false)
})

test('lossless JSON also normalises -0 and array holes', () => {
  assert.equal(Object.is(toLossless(-0), 0), true)
  const sparse = []
  sparse[0] = 1
  sparse[2] = 3
  const safe = toLossless(sparse)
  assert.equal(safe.length, 3)
  assert.deepEqual(safe, [1, null, 3])
  assert.equal(isStrictJson(safe), true)
  assert.deepEqual(toLossless({ pct: -0, diff: -0.004 }), { pct: 0, diff: -0.004 })
})

test('one invalid code no longer discards the whole batch', () => {
  const symbols = normalizeSymbols(['ABCDEF', '600000.SH'])
  assert.equal(symbols.length, 1)
  assert.equal(symbols[0].code, '600000')
  assert.throws(() => normalizeSymbols(['ABCDEF']), (error) => error.code === 'INVALID_CODE')
})

test('price-limit buckets follow board and ST status', () => {
  assert.equal(priceLimitPercent('600000', 1, '浦发银行'), 10)
  assert.equal(priceLimitPercent('600001', 1, '*ST某某'), 5)
  assert.equal(priceLimitPercent('300750', 0, '宁德时代'), 20)
  assert.equal(priceLimitPercent('300001', 0, '*ST某某'), 20, 'GEM ST keeps the 20% band')
  assert.equal(priceLimitPercent('688981', 1, '中芯国际'), 20)
  assert.equal(priceLimitPercent('920001', 2, '北交所某'), 30)
  assert.equal(isLimitHit(9.98, '600000', 1, ''), true)
  assert.equal(isLimitHit(4.0, '600001', 1, '*ST某某'), false)
  assert.equal(isLimitHit(5.0, '600001', 1, '*ST某某'), true)
  assert.equal(isLimitHit(29.9, '920001', 2, ''), true)
  assert.equal(isLimitHit(-19.8, '300750', 0, ''), false, 'limit-down uses its own band')
  assert.equal(isLimitHit(-19.8, '300750', 0, '', 'down'), true)
})

test('volatility uses a fixed 60-return window regardless of array length', () => {
  const closes = Array.from({ length: 300 }, (_, i) => 10 + i * 0.01)
  const tail = closes.slice(-61)
  assert.equal(volatility(closes), volatility(tail), 'prefix must not change the value')
  assert.equal(volatility(closes.slice(0, 5)), null, 'fewer than 5 returns is not enough')
})

test('pool.exec hands the abort signal to the operation', async () => {
  const pool = new TdxPool({ hosts: [], size: 1, acquireTimeoutMs: 100 })
  const conn = { connected: true, socket: { destroyed: false }, close () { this.connected = false } }
  pool._obtain = async () => conn
  const controller = new AbortController()
  let seen = null
  const value = await pool.exec(async (_conn, ctx) => { seen = ctx; return 'ok' }, { signal: controller.signal })
  assert.equal(value, 'ok')
  assert.equal(seen.signal, controller.signal)
  pool.close()
})

test('config clamps hand-edited values instead of propagating NaN', () => {
  const config = new Config({ screenConcurrency: 'abc', screenMaxCandidates: 'x', serverPort: 'oops' })
  assert.equal(config.screenConcurrency, 10)
  assert.equal(config.screenMaxCandidates, 600)
  assert.equal(config.serverPort, 7709)
  assert.equal(Number.isFinite(config.screenConcurrency), true)
})

test('mapLimit tolerates a non-numeric limit', async () => {
  const out = await mapLimit([1, 2, 3], 'abc', async value => value * 2)
  assert.deepEqual(out, [2, 4, 6])
  assert.equal(out.filter(value => value !== undefined).length, 3)
})

test('alignment can be bull without MA250 when the stack is rising', () => {
  const start = Date.UTC(2025, 0, 1)
  const bars = Array.from({ length: 120 }, (_, index) => {
    const date = new Date(start + index * 86_400_000).toISOString().slice(0, 10)
    const close = 10 + index * 0.08
    return { date, open: close - 0.02, high: close + 0.05, low: close - 0.05, close, vol: 1000 + index, amount: 10000 }
  })
  const technical = computeTechnical(bars)
  assert.equal(technical.alignment, 'bull')
  assert.equal(technical.ma['250'], null, 'MA250 still needs 250 bars')
})

test('every tool renders a structured failure without throwing', async () => {
  const mod = await import('../lib/tools/index.js')
  for (const tool of mod.tools) {
    const rendered = tool.output.render({}, { ok: false, error: { code: 'TDX_TEST', message: 'boom' }, warnings: [] })
    assert.equal(typeof rendered[0]?.text, 'string', `${tool.name} render did not return text`)
    assert.ok(rendered[0].text.length > 0, `${tool.name} render returned empty text`)
  }
})

// ── Valuation / envelope / adjudication invariants (architecture pass) ──────

function makeBars (length, { step = 0.05, base = 10, wave = 0 } = {}) {
  const start = Date.UTC(2025, 0, 1)
  return Array.from({ length }, (_, index) => {
    const close = base + index * step + (wave ? Math.sin(index / 9) * wave : 0)
    return {
      date: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      open: close - 0.02, high: close + 0.05, low: close - 0.05, close, vol: 1000 + index, amount: 10000,
    }
  })
}

test('PE(TTM) label never wraps a dynamic value', () => {
  const technical = computeTechnical(makeBars(300))
  const base = {
    code: '600000', market: 1,
    quote: { price: 10.26, pct: 0.29, name: '浦发银行', source: 'tdx-protocol' },
    technical,
    metrics: {
      revenue: 1, netProfit: 2, netMargin: 3, roe: 5.2, revenueYoY: 4.4, profitYoY: 4.5,
      opCashToProfit: 6.6, debtRatio: 91.9, reportDate: '2026-09-30', reportType: '三季报', industry: '银行',
    },
    peer: null, financeResult: null, flags: [], signals: [], adjudication: null,
    horizon: 'short', marketContext: null,
  }
  const withTtm = buildReport({ ...base, detail: { peTtm: 6.6, pe: 6.32, pb: 0.45, marketCap: 3.4e11, industry: '银行' } })
  assert.match(withTtm, /PE\(TTM\)：6\.60（动态 6\.32）/)
  const dynamicOnly = buildReport({ ...base, detail: { pe: 6.32, pb: 0.45, industry: '银行' } })
  assert.match(dynamicOnly, /PE\(动态\)：6\.32（TTM 缺失/)
  assert.doesNotMatch(dynamicOnly, /PE\(TTM\)/, 'a missing TTM must not be relabelled')
})

test('PE comparison never mixes TTM with dynamic', () => {
  assert.equal(peProfile({ peTtm: 6.6, pe: 6.32 }).primaryKind, PE_KIND.TTM)
  assert.equal(peProfile({ pe: 6.32 }).primaryKind, PE_KIND.DYNAMIC)
  const stats = peerPeStats([{ peTtm: 10, pe: 8 }, { peTtm: 14, pe: 9 }])
  assert.equal(stats.ttm, 12)
  assert.equal(stats.dynamic, 8.5)
  // Self only has TTM, peers only have dynamic -> no comparison at all.
  assert.equal(comparablePe(peProfile({ peTtm: 6.6 }), peerPeStats([{ pe: 8 }])), null)
  assert.equal(comparablePe(peProfile({ pe: 6.32 }), stats)?.kind, PE_KIND.DYNAMIC)
})

test('conflicting signals are adjudicated into one stance', () => {
  const verdict = adjudicateSignals([
    { side: 'bearish', label: 'MACD 绿柱', strength: 'medium' },
    { side: 'bullish', label: '业绩双增', strength: 'low' },
  ])
  assert.equal(verdict.label, '偏空')
  assert.equal(verdict.net, -0.5)
  assert.equal(verdict.conflicts, 1)
  assert.match(verdict.summary, /多空冲突/)
  assert.equal(adjudicateSignals([]).strength, 'none')
})

test('max drawdown is window-stable', () => {
  const closes = Array.from({ length: 600 }, (_, index) => 10 + Math.sin(index / 9) * 2 + index * 0.01)
  const full = maxDrawdownStats(closes)
  const tail = maxDrawdownStats(closes.slice(-400))
  assert.equal(full.pct, tail.pct, 'same tail must give the same drawdown')
  assert.equal(full.window, 252)
  const short = maxDrawdownStats(closes.slice(-120))
  assert.equal(short.complete, false)
  assert.equal(short.window, 120)
})

test('EMA seeds from an SMA so short and long windows agree', () => {
  const values = Array.from({ length: 200 }, (_, index) => 10 + Math.sin(index / 7))
  const long = ema(values, 12)
  const tail = ema(values.slice(60), 12)
  // An SMA seed converges geometrically: after 128 steps the residual seed
  // difference is below 1e-4, versus the old first-close seed which drifted by
  // ~0.2pp of RSI between 60 and 120 bars.
  assert.ok(Math.abs(long[199] - tail[139]) < 1e-4, `EMA drifted: ${long[199]} vs ${tail[139]}`)
  assert.equal(long[0], null, 'EMA must stay null until the seed window fills')
})

test('tool results always carry the same envelope', () => {
  const filled = normalizeEnvelope({ warnings: ['行情降级：使用缓存'] })
  assert.equal(filled.ok, true)
  assert.equal(filled.degraded, true)
  assert.equal(Array.isArray(filled.warnings), true)
  assert.equal(typeof filled.asOf, 'string')
  const failure = normalizeEnvelope({ ok: false, error: { code: 'TDX_X', message: 'boom' } })
  assert.equal(failure.ok, false)
  assert.equal(failure.degraded, true)
  assert.equal(failure.source, 'none')
  const explicit = normalizeEnvelope({ ok: true, degraded: false, warnings: [] })
  assert.equal(explicit.degraded, false)
  assert.equal(explicit.source, null)
  assert.equal(normalizeEnvelope({ ok: true, source: 'tdx' }).source, 'tdx')
})

test('num() never coerces null/true/blank into 0 or 1', () => {
  assert.equal(num(null), null)
  assert.equal(num(undefined), null)
  assert.equal(num(''), null)
  assert.equal(num('   '), null)
  assert.equal(num(true), null)
  assert.equal(num(false), null)
  assert.equal(num({}), null)
  assert.equal(num('1.5'), 1.5)
  assert.equal(num(0), 0)
})

test('hfq/qfq ratio stays constant across ex-rights events', () => {
  const bars = [
    { date: '2020-01-02', open: 20, high: 20, low: 20, close: 20 },
    { date: '2020-06-01', open: 10, high: 10, low: 10, close: 10 },
    { date: '2021-06-01', open: 11, high: 11, low: 11, close: 11 },
    { date: '2021-07-01', open: 9, high: 9, low: 9, close: 9 },
  ]
  const events = [
    { date: 20200601, category: 1, songzhuangu: 10, fenhong: 0, peigu: 0, peigujia: 0 },
    { date: 20210701, category: 1, songzhuangu: 0, fenhong: 2, peigu: 0, peigujia: 0 },
  ]
  const qfq = adjustBars(bars, events, { mode: 'qfq' })
  const hfq = adjustBars(bars, events, { mode: 'hfq' })
  const ratios = bars.map((_, index) => qfq[index].close / hfq[index].close)
  for (const ratio of ratios) {
    // Prices are rounded to 3 decimals per bar, so the ratio drifts at the 1e-4
    // level; anything larger would be a real compounding error.
    assert.ok(Math.abs(ratio - ratios[0]) / ratios[0] < 1e-4, `ratio drifted: ${ratios.map(v => v.toFixed(6)).join(', ')}`)
  }
})

test('breakout preset reads the row-level breakout60 flag', async () => {
  const { applyPreset } = await import('../lib/analysis/screen.js')
  const technicals = { volume: { vol5: 200, vol20: 100 } }
  assert.equal(applyPreset({ technicals, breakout60: true, pct: 2 }, 'breakout'), true)
  assert.equal(applyPreset({ technicals, breakout60: false, pct: 2 }, 'breakout'), false)
  assert.equal(applyPreset({ technicals: { volume: { vol5: 100, vol20: 100 } }, breakout60: true, pct: 2 }, 'breakout'), false)
})

test('block codes keep an explicit exchange prefix', () => {
  assert.deepEqual(normalizeCodes(['SH000001']), ['1000001'], 'SH index must not become Shenzhen')
  assert.deepEqual(normalizeCodes(['SZ000001']), ['0000001'])
  assert.deepEqual(normalizeCodes(['600000.SH']), ['1600000'])
  assert.deepEqual(normalizeCodes(['000001']), ['0000001'])
  assert.deepEqual(normalizeCodes(['1600000']), ['1600000'])
})

test('399300 belongs to Shenzhen and prose facts are extracted', () => {
  assert.equal(marketOf('399300'), 0)
  assert.equal(isIndex('399300', marketOf('399300')), true)
  const facts = verifyTest.extractFactClaims('总市值 3.8 万亿，PE 12，PB 2.1，营收 1332.84 亿')
  const fields = facts.map(item => item.field).sort()
  assert.deepEqual(fields, ['marketCap', 'netProfit', 'pb', 'pe', 'revenue'].filter(field => field !== 'netProfit'))
  const marketCap = facts.find(item => item.field === 'marketCap')
  assert.equal(marketCap.value, 3.8)
  assert.equal(marketCap.unit, '万亿')
  assert.equal(marketCap.value * marketCap.scale, 3.8e12)
})

test('period returns are not treated as the daily change', () => {
  const stated = verifyTest.extractStatedChanges('20日涨幅 12%，近5日上涨 3%，今日涨跌幅 +0.29%')
  assert.equal(stated.filter(item => item.period?.window).length, 2)
  const daily = stated.filter(item => !item.period?.window)
  assert.equal(daily.length, 1)
  assert.equal(daily[0].pct, 0.29)
})

test('loss-making PE is visible to valuation and capped low', () => {
  const profile = peProfile({ peTtm: -8.5, pe: -9 })
  assert.equal(profile.rawTtm, -8.5)
  assert.equal(profile.lossMaking, true)
  const score = valuationScore({ pe: null, lossMaking: true, pb: 0.9 })
  assert.ok(score <= 35, `loss valuation must stay low, got ${score}`)
  assert.equal(peProfile({}).rawTtm, null, 'missing PE must not become 0')
  assert.equal(peProfile({}).lossMaking, false, 'missing PE must not be treated as a loss')
  assert.equal(valuationScore({ pe: null, lossMaking: false, pb: 0.9 }), 58, 'no PE must stay neutral, not capped')
})

test('claims module parses separators, negatives, ranges and full-width ％', async () => {
  const { extractClaims } = await import('../lib/analysis/claims.js')
  const parsed = extractClaims('总市值 99,999 亿元，净利润 -999 亿元，营收 9999-10000 亿元，涨跌幅 +9.99％')
  const fields = parsed.facts.map(f => `${f.field}=${f.value}${f.unit ?? ''}`)
  assert.deepEqual(fields, ['marketCap=99999亿', 'netProfit=-999亿', 'revenue=9999亿'])
  const range = parsed.facts.find(f => f.field === 'revenue')
  assert.equal(range.range, true)
  assert.equal(range.high, 10000)
  assert.equal(parsed.changes[0].pct, 9.99, 'full-width ％ must be a percentage')
})

test('claims module classifies periods, dates and compliance wording', async () => {
  const { extractClaims } = await import('../lib/analysis/claims.js')
  const dateCase = extractClaims('600519 在 12 月 2 日涨跌幅 +9.99%')
  assert.equal(dateCase.changes[0].period.date, true)
  assert.equal(dateCase.changes[0].period.window, false, 'a date is not a return window')

  const windowCase = extractClaims('20日涨幅 12%，近5日上涨 3%，今日涨跌幅 +0.29%')
  assert.deepEqual(windowCase.changes.map(c => c.period.window), [true, true, false])

  const yoy = extractClaims('2026 中报营业收入同比上涨 1.82%')
  assert.equal(yoy.changes[0].period.yoy, true)
  assert.equal(yoy.changes[0].period.reportKind, '中报')

  const negated = extractClaims('本报告不保证收益，建议不要满仓')
  assert.equal(negated.compliance.length, 0)

  const risky = extractClaims('明年股价将翻倍')
  assert.ok(risky.compliance.length >= 1)

  const whitelisted = extractClaims('以无风险利率 2.5% 折现')
  assert.equal(whitelisted.compliance.length, 0)
})

test('price claims use absolute tolerance and dates normalise', () => {
  // 1481.78 vs 1459.55 is a 1.5% relative difference but 22 yuan in absolute terms.
  const price = verifyTest.compareValue(1481.78, 1459.55, 0.02, 'price')
  assert.equal(price.ok, false)
  assert.equal(verifyTest.compareValue(1481.78, 1481.80, 0.02, 'price').ok, true)
  assert.equal(verifyTest.compareValue('2026-09-30', '2026年9月30日', 0.02, 'reportDate').ok, true)
})

test('SMA/RSI/KDJ survive nulls and flat series', async () => {
  const { sma, rsi, kdj, macd } = await import('../lib/analysis/indicators.js')
  const closes = Array.from({ length: 300 }, (_, i) => 100 + Math.sin(i / 7) * 10)
  closes[295] = null
  const ma20 = sma(closes, 20)
  assert.equal(ma20[299], null, 'a null inside the window must poison only that window')
  assert.ok(Number.isFinite(ma20[294]))
  assert.ok(Math.abs(ma20[299 - 5]) < 200, 'values recover after the null leaves the window')

  assert.equal(rsi(Array.from({ length: 30 }, () => 100), 14).at(-1), 50, 'flat series is neutral')
  assert.equal(rsi(Array.from({ length: 30 }, (_, i) => 100 + i), 14).at(-1), 100, 'all gains is 100')

  const highs = Array.from({ length: 40 }, (_, i) => 110 + i * 0.1)
  const lows = Array.from({ length: 40 }, (_, i) => 100 + i * 0.1)
  lows[30] = null
  const k = kdj(highs, lows, lows.map(v => (v === null ? 105 : v + 2)))
  assert.equal(k.k[30], null, 'a null low must skip the bar, not spike K')

  // DEA is seeded from the first DIF values, not from zeros.
  const linear = Array.from({ length: 120 }, (_, i) => 100 + i)
  const m = macd(linear)
  assert.ok(Math.abs(m.dea[33] - 7) < 0.01, `DEA at 33 should be 7, got ${m.dea[33]}`)
  assert.ok(Math.abs(m.hist[33]) < 0.01, `hist at 33 should be 0, got ${m.hist[33]}`)
})

test('block file names accept TDX special characters and reject traversal', async () => {
  const { safeBlkPath, BLOCK_RECORD_SIZE, BLOCK_NAME_SIZE, BLOCK_FILE_SIZE } = await import('../lib/tdx/blocks.js')
  const { listBlocks } = await import('../lib/tdx/blocks.js')
  for (const name of ['60%', 'XH30~', 'A.B', 'X@1', 'A#B', 'A&B', 'A$B', 'A!B', 'A+B', 'S(1)']) {
    assert.ok(safeBlkPath('C:/tdx/T0002/blocknew', name).endsWith(`${name}.blk`), `${name} should be accepted`)
  }
  for (const bad of ['..', '../x', 'a/b', 'a\\b', '', 'x'.repeat(21), 'a b']) {
    assert.throws(() => safeBlkPath('C:/tdx/T0002/blocknew', bad), `${JSON.stringify(bad)} should be rejected`)
  }
  // A synthetic cfg with the real-world names must list as existing, not missing.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdx-blocks-'))
  const blocknew = path.join(tmp, 'T0002', 'blocknew')
  fs.mkdirSync(blocknew, { recursive: true })
  const records = ['60%', 'XH30~']
  const cfg = Buffer.alloc(BLOCK_RECORD_SIZE * records.length)
  records.forEach((file, index) => {
    const off = index * BLOCK_RECORD_SIZE
    Buffer.from(`板块${index}`, 'ascii').copy(cfg, off, 0, BLOCK_NAME_SIZE)
    Buffer.from(file, 'ascii').copy(cfg, off + BLOCK_NAME_SIZE, 0, BLOCK_FILE_SIZE)
    fs.writeFileSync(path.join(blocknew, `${file}.blk`), '1600000\r\n0000001\r\n', 'utf8')
  })
  fs.writeFileSync(path.join(blocknew, 'blocknew.cfg'), cfg)
  const listed = listBlocks(tmp)
  assert.equal(listed.blocks.length, 2)
  assert.equal(listed.warnings.length, 0, listed.warnings.join(';'))
  assert.deepEqual(listed.blocks.map(b => [b.file, b.exists, b.count]), [['60%', true, 2], ['XH30~', true, 2]])
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('total liabilities uses the identity, never current+long-term as total', async () => {
  const { totalLiabilities, debtRatio } = await import('../lib/analysis/balance.js')
  assert.equal(totalLiabilities({ balance: { TOTAL_LIABILITIES: 9.6e12 } }).value, 9.6e12)
  const derived = totalLiabilities({ balance: { TOTAL_ASSETS: 10.45e12, TOTAL_EQUITY: 0.846e12 } })
  assert.ok(Math.abs(derived.value - 9.604e12) < 1e6)
  assert.equal(derived.approximate, false)
  const nativeDerived = totalLiabilities({ native: { zongzichan: 10.45e12, jingzichan: 0.84e12, liudongfuzhai: 0, changqifuzhai: 6.7e9 } })
  assert.ok(nativeDerived.value > 9e12, 'native assets-equity must win over the tiny current+long-term sum')
  const approx = totalLiabilities({ native: { liudongfuzhai: 1e9, changqifuzhai: 6.7e9 } })
  assert.equal(approx.approximate, true)
  assert.equal(Math.round(debtRatio({ balance: { TOTAL_ASSETS: 10.45e12, TOTAL_EQUITY: 0.846e12 } })), 92)
})

test('datacenter valuation rows map PE/PB/market cap with the right market', async () => {
  const { normalizeValuationRow } = await import('../lib/providers/eastmoney.js')
  const bj = normalizeValuationRow({ SECURITY_CODE: '920001', SECUCODE: '920001.BJ', SECURITY_NAME_ABBR: '北交所股', BOARD_NAME: '软件开发', TOTAL_MARKET_CAP: 123, CLOSE_PRICE: 10.5, CHANGE_RATE: 1.2, PE_TTM: 22.5, PB_MRQ: 3.1, TRADE_DATE: '2026-12-03 00:00:00' })
  assert.equal(bj.market, 2)
  assert.equal(bj.pe, 22.5)
  assert.equal(bj.peTtm, 22.5)
  assert.equal(bj.pb, 3.1)
  assert.equal(bj.industry, '软件开发')
  assert.equal(bj.asOf, '2026-12-03T15:00:00+08:00')
  const loss = normalizeValuationRow({ SECURITY_CODE: '600000', SECUCODE: '600000.SH', PE_TTM: -3.2, PB_MRQ: -0.5 })
  assert.equal(loss.market, 1)
  assert.equal(loss.pe, -3.2, 'negative PE is a real value, not null')
  assert.equal(loss.pb, -0.5)
  assert.equal(normalizeValuationRow({ SECURITY_CODE: 'bad' }), null)
})

await run()
console.log(`\n${passed} unit tests passed`)
