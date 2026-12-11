import { BridgeError } from '../core/errors.js'
import { httpJson } from '../core/http.js'
import { emSecid, isLimitHit, marketOf } from '../core/codes.js'
import { memoryCache } from '../core/state.js'
import { budgetController, withTimeout } from '../core/timeout.js'
import { compactDate, num, round } from '../core/util.js'
import { probeSource } from './health.js'
import { fetchValuationPage, recentWeekdays, valuationUnavailable, VALUATION_REPORT, abortFailure, throwIfCancelled, failureText } from './datacenter.js'

const HEADERS = { Referer: 'https://quote.eastmoney.com/' }
const LIST_URL = 'https://push2.eastmoney.com/api/qt/clist/get'
const STOCK_URL = 'https://push2.eastmoney.com/api/qt/stock/get'
const KLINE_URL = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
const DATA_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
const SEARCH_URL = 'https://searchapi.eastmoney.com/api/suggest/get'

/**
 * Endpoints and report names this module calls. The `tdx_research` route
 * catalog is built from them, so the catalog cannot drift into URL shapes the
 * plugin never uses.
 */
export const EM_ENDPOINTS = Object.freeze({
  list: LIST_URL,
  detail: STOCK_URL,
  kline: KLINE_URL,
  data: DATA_URL,
  search: SEARCH_URL,
})
export const EM_REPORTS = Object.freeze({
  performance: 'RPT_LICO_FN_CPD',
  balance: 'RPT_DMSK_FN_BALANCE',
  income: 'RPT_DMSK_FN_INCOME',
  cashflow: 'RPT_DMSK_FN_CASHFLOW',
  valuation: VALUATION_REPORT,
})

const LIST_FIELDS = [
  'f12', 'f14', 'f13', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10',
  'f15', 'f16', 'f17', 'f18', 'f20', 'f21', 'f23', 'f24', 'f25', 'f26', 'f100', 'f103', 'f124', 'f184',
  'f114', 'f115',
].join(',')

const DETAIL_FIELDS = [
  'f57', 'f58', 'f43', 'f44', 'f45', 'f46', 'f47', 'f48', 'f50', 'f60', 'f84', 'f85', 'f92',
  'f116', 'f117', 'f127', 'f128', 'f129', 'f162', 'f167', 'f168', 'f169', 'f170', 'f171',
  'f183', 'f184', 'f185', 'f186', 'f187', 'f188', 'f189', 'f190', 'f191', 'f192', 'f193', 'f194',
  'f195', 'f196', 'f197', 'f114', 'f164',
].join(',')

function valueOf (row, key) {
  const value = row?.[key]
  if (value === undefined || value === null || value === '-' || value === '') return null
  return value
}

function numberField (row, key) {
  return num(valueOf(row, key))
}

function dateFrom (value) {
  if (!value) return null
  const s = String(value)
  const m = s.match(/\d{4}[-/]?\d{2}[-/]?\d{2}/)
  if (!m) return null
  return m[0].replaceAll('/', '-')
}

export function normalizeListRow (row) {
  const code = String(valueOf(row, 'f12') ?? '').trim()
  if (!/^\d{6}$/.test(code)) return null
  const market = marketOf(code)
  const price = numberField(row, 'f2')
  const lastClose = numberField(row, 'f18')
  const change = numberField(row, 'f4')
  const pct = numberField(row, 'f3')
  const ts = numberField(row, 'f124')
  // A corrupt timestamp must not throw a RangeError that kills the whole table.
  const tsValid = Number.isFinite(ts) && ts > 946_684_800 && ts < 4_102_444_800
  return {
    code,
    market,
    name: String(valueOf(row, 'f14') ?? '').trim(),
    price,
    pct,
    change,
    volumeLots: numberField(row, 'f5'),
    amount: numberField(row, 'f6'),
    amplitude: numberField(row, 'f7'),
    turnover: numberField(row, 'f8'),
    pe: numberField(row, 'f9'),
    // In the clist endpoint f115 is PE(TTM); f164 is a different field entirely
    // (main-capital net inflow), so it must never be mapped to PE here.
    peTtm: numberField(row, 'f115') || null,
    volumeRatio: numberField(row, 'f10'),
    high: numberField(row, 'f15'),
    low: numberField(row, 'f16'),
    open: numberField(row, 'f17'),
    lastClose,
    marketCap: numberField(row, 'f20'),
    floatMarketCap: numberField(row, 'f21'),
    pb: numberField(row, 'f23'),
    change60d: numberField(row, 'f24'),
    changeYtd: numberField(row, 'f25'),
    listDate: valueOf(row, 'f26') ? String(valueOf(row, 'f26')) : null,
    industry: String(valueOf(row, 'f100') ?? '').trim() || null,
    concepts: String(valueOf(row, 'f103') ?? '').trim() || null,
    timestamp: tsValid ? ts : null,
    asOf: tsValid ? new Date(ts * 1000).toISOString() : null,
    mainNetInflow: numberField(row, 'f184'),
    source: 'eastmoney',
  }
}

function normalizeDetail (data, marketHint = null) {
  if (!data || !data.f57) return null
  const code = String(data.f57)
  const market = marketHint === 0 || marketHint === 1 || marketHint === 2 ? marketHint : marketOf(code)
  const price = num(data.f43)
  const lastClose = num(data.f60)
  const change = num(data.f169)
  const pct = num(data.f170)
  return {
    code,
    market,
    name: String(data.f58 ?? ''),
    price,
    lastClose,
    change,
    pct,
    high: num(data.f44),
    low: num(data.f45),
    open: num(data.f46),
    volumeLots: num(data.f47),
    amount: num(data.f48),
    volumeRatio: num(data.f50),
    totalShares: num(data.f84),
    floatShares: num(data.f85),
    bps: num(data.f92),
    marketCap: num(data.f116),
    floatMarketCap: num(data.f117),
    industry: String(data.f127 ?? '').trim() || null,
    region: String(data.f128 ?? '').trim() || null,
    concepts: String(data.f129 ?? '').trim() || null,
    pe: num(data.f162),
    peTtm: num(data.f164) || null,
    peStatic: num(data.f114),
    pb: num(data.f167),
    turnover: num(data.f168),
    amplitude: num(data.f171),
    revenue: num(data.f183),
    revenueYoY: num(data.f184),
    profitYoY: num(data.f185),
    roe: num(data.f187),
    debtRatio: num(data.f188),
    listDate: data.f189 ? String(data.f189) : null,
    source: 'eastmoney',
  }
}

async function fetchListPage (page, pageSize = 100, { timeoutMs = 8000, retries = 2, signal } = {}) {
  const url = `${LIST_URL}?pn=${page}&pz=${pageSize}&po=1&np=1&fltt=2&invt=2&fid=f3`
    + '&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048'
    + `&fields=${LIST_FIELDS}`
  const json = await httpJson(url, { headers: HEADERS, timeoutMs, retries, signal })
  if (json?.rc !== 0 || !json?.data) {
    throw new BridgeError('EASTMONEY_BAD_RESPONSE', '东方财富全市场快照返回异常。', { details: { rc: json?.rc } })
  }
  return {
    total: Number(json.data.total) || 0,
    rows: Array.isArray(json.data.diff) ? json.data.diff : [],
  }
}

async function mapConcurrent (items, limit, fn, { signal } = {}) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      if (signal?.aborted) return
      const index = cursor++
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * Map one datacenter valuation row to the snapshot shape used by screen/peers.
 * `pe` is PE(TTM) here: this report has no dynamic multiple, and labelling a TTM
 * number as dynamic (or vice versa) is exactly the mistake the PE rules forbid.
 */
export function normalizeValuationRow (row) {
  const code = String(row?.SECURITY_CODE ?? '').trim()
  if (!/^\d{6}$/.test(code)) return null
  const suffix = /\.([A-Z]{2})$/i.exec(String(row?.SECUCODE ?? ''))?.[1]?.toUpperCase()
  const market = suffix === 'SH' ? 1 : suffix === 'SZ' ? 0 : suffix === 'BJ' ? 2 : marketOf(code)
  if (market === null) return null
  const tradeDate = String(row?.TRADE_DATE ?? '').slice(0, 10) || null
  const peTtm = num(row?.PE_TTM)
  const pb = num(row?.PB_MRQ)
  return {
    code,
    market,
    name: String(row?.SECURITY_NAME_ABBR ?? '').trim(),
    price: num(row?.CLOSE_PRICE),
    pct: num(row?.CHANGE_RATE),
    change: null,
    volumeLots: null,
    amount: null,
    turnover: null,
    volumeRatio: null,
    pe: peTtm,
    peTtm,
    // Keep the raw multiple (including negative equity); callers filter on >0.
    pb,
    marketCap: num(row?.TOTAL_MARKET_CAP),
    floatMarketCap: num(row?.NOTLIMITED_MARKETCAP_A),
    industry: String(row?.BOARD_NAME ?? '').trim() || null,
    boardCode: null,
    timestamp: tradeDate ? Date.parse(`${tradeDate}T15:00:00+08:00`) / 1000 : null,
    asOf: tradeDate ? `${tradeDate}T15:00:00+08:00` : null,
    source: 'eastmoney-valuation',
  }
}

/**
 * Start one detached background fetch and let any number of callers join it.
 *
 * The work is bound to its own budgeted controller, never to a caller's signal:
 * one cancelled caller used to abort the shared promise and hand every other
 * joiner a `TDX_ABORTED` for a request it never cancelled. A joiner that is
 * cancelled stops waiting at once (`joinFlight`), while the flight either
 * completes and caches a complete result or fails and leaves nothing behind.
 */
function startFlight (key, ttlMs, budgetMs, label, work) {
  const budget = budgetController(budgetMs, label)
  const flight = (async () => await work(budget.signal))().finally(() => {
    budget.dispose()
    if (memoryCache.get(key) === flight) memoryCache.delete(key)
  })
  memoryCache.set(key, flight, ttlMs)
  return flight
}

/** Wait for a shared flight; a cancelled caller leaves without touching it. */
async function joinFlight (flight, signal) {
  throwIfCancelled(signal)
  try {
    return await withTimeout(flight, 0, { signal })
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    throw error
  }
}

/**
 * Whole-market valuation snapshot from datacenter-web. This is the fallback when
 * the push2 list endpoint is reset: ~5.6k rows (incl. BSE), PE/PB/market cap
 * covered, three 2000-row pages. It carries no turnover/amount.
 */
export async function valuationSnapshot ({ signal, force = false } = {}) {
  const cacheKey = 'em:valuation:v1'
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  for (const date of recentWeekdays(8)) {
    throwIfCancelled(signal)
    let first
    try {
      first = await fetchValuationPage(date, 1, 2000, { signal })
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      // A failed page does not prove the date is empty; try the previous day.
      continue
    }
    if (!first.rows.length) continue
    const pages = Math.max(1, Math.min(10, Math.ceil(first.count / 2000)))
    const payloads = [first]
    for (let page = 2; page <= pages; page++) {
      try {
        payloads.push(await fetchValuationPage(date, page, 2000, { signal }))
      } catch (error) {
        if (signal?.aborted) throw abortFailure(signal)
        payloads.push({ count: first.count, rows: [], empty: true })
      }
    }
    const rows = payloads.flatMap(payload => payload.rows)
      .map(row => { try { return normalizeValuationRow(row) } catch { return null } })
      .filter(Boolean)
    if (!rows.length) continue
    const total = first.count || rows.length
    const complete = rows.length >= total * 0.99
    const warnings = [
      `估值快照来自东方财富 datacenter（${date}）：${rows.length}/${total} 只，含北交所；PE/PB/市值可用，但该报表不含成交额与换手率。`,
    ]
    if (!complete) warnings.push(`估值快照仅获取 ${rows.length}/${total} 只，选股与行业统计可能不完整。`)
    const result = {
      rows,
      total,
      fetchedAt: new Date().toISOString(),
      source: 'eastmoney-valuation',
      complete,
      date,
      fundamentals: true,
      warnings,
    }
    // A partial snapshot produced after cancellation must never be cached.
    throwIfCancelled(signal)
    memoryCache.set(cacheKey, result, 60_000)
    return result
  }
  throw valuationUnavailable('东方财富 datacenter 估值快照不可用（近 8 个工作日均无数据）')
}

/** Group a valuation snapshot into an industry ranking (no amount available). */
function industryRankingFromValuation (snapshot, asOf) {
  const groups = new Map()
  for (const row of snapshot.rows) {
    if (!row.industry || !Number.isFinite(row.pct)) continue
    const bucket = groups.get(row.industry) ?? { name: row.industry, count: 0, sum: 0 }
    bucket.count += 1
    bucket.sum += row.pct
    groups.set(row.industry, bucket)
  }
  const ranked = [...groups.values()]
    .map(item => ({ name: item.name, count: item.count, avgPct: round(item.sum / item.count, 2), amount: null, marketCap: null }))
    .sort((a, b) => b.avgPct - a.avgPct)
  return {
    top: ranked.slice(0, 20),
    bottom: ranked.slice(-20).reverse(),
    asOf,
    source: 'eastmoney-valuation',
    warnings: ['行业排行由 datacenter 估值快照聚合（无成交额字段）。'],
  }
}

/**
 * All A-share snapshot. Eastmoney caps pz at 100, so the full market requires
 * ~60 bounded pages. The result is cached and shared across concurrent calls.
 */
export async function allASnapshot ({ force = false, signal, maxPages = 80, pageConcurrency = 8 } = {}) {
  const cacheKey = 'em:all-a:v2'
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const existing = memoryCache.get('em:all-a:inflight')
  if (existing) return await joinFlight(existing, signal)
  const flight = startFlight('em:all-a:inflight', 45_000, 60_000, '东方财富全市场快照', async flightSignal => {
    // The list endpoint is reset at the socket level on networks that filter it;
    // probe first so the failure is immediate and self-describing instead of
    // three retries per call. When it is down, the datacenter valuation report is
    // the fallback: it still carries PE/PB/market cap for the whole market.
    const probe = await probeSource('eastmoney.list', { signal: flightSignal }).catch(() => null)
    if (probe && !probe.ok) {
      try {
        return await valuationSnapshot({ signal: flightSignal, force })
      } catch (valuationError) {
        throw new BridgeError('EM_LIST_UNAVAILABLE', `东方财富全市场列表接口不可用（${probe.code}：${probe.message}），datacenter 估值快照也不可用（${failureText(valuationError)}）`, {
          retryable: true,
          remediation: '列表接口被网络重置时会自动改用 datacenter 估值快照（含 PE/PB/市值）；两者都不可用时 tdx_screen 回退原生行情快照并在结果中标注。',
          details: { probe, valuation: failureText(valuationError) },
        })
      }
    }
    try {
      const first = await fetchListPage(1, 100, { timeoutMs: 12_000, retries: 1, signal: flightSignal })
      const total = first.total || first.rows.length
      const pages = Math.min(Math.ceil(total / 100), maxPages)
      const pageNumbers = Array.from({ length: pages }, (_, i) => i + 1)
      const pageWarnings = []
      const payloads = await mapConcurrent(pageNumbers, pageConcurrency, async page => {
        if (page === 1) return first
        if (flightSignal?.aborted) return { total, rows: [] }
        try {
          return await fetchListPage(page, 100, { signal: flightSignal })
        } catch (error) {
          pageWarnings.push(`第 ${page} 页：${failureText(error)}`)
          return { total, rows: [] }
        }
      }, { signal: flightSignal })
      // Never turn a cancelled crawl into a "partial snapshot": it would be
      // cached and make every later screen look incomplete.
      throwIfCancelled(flightSignal)
      const rows = payloads.flatMap(p => p.rows).map(row => { try { return normalizeListRow(row) } catch { return null } }).filter(Boolean)
      const complete = total > 0 && rows.length >= total * 0.99
      const warnings = []
      if (total > pages * 100) warnings.push(`行情快照分页达到上限 ${maxPages}，仅覆盖 ${rows.length}/${total}。`)
      if (!complete) warnings.push(`全市场快照仅获取 ${rows.length}/${total} 条；缺失页会导致选股/行业统计不完整。`)
      if (pageWarnings.length) warnings.push(...pageWarnings.slice(0, 5))
      const result = {
        rows,
        total,
        fetchedAt: new Date().toISOString(),
        source: 'eastmoney',
        complete,
        pagesFetched: pages,
        warnings,
      }
      throwIfCancelled(flightSignal)
      memoryCache.set(cacheKey, result, complete ? 90_000 : 25_000)
      return result
    } catch (error) {
      // Even when the probe says "ok", a page can still fail (TLS reset mid-run).
      const fallback = await valuationSnapshot({ signal: flightSignal, force }).catch(() => null)
      if (fallback) return fallback
      throw error
    }
  })
  return await joinFlight(flight, signal)
}

/**
 * One industry board (e.g. BK0475) is a much cheaper peer universe than the
 * full market and is the preferred path for single-stock analysis.
 */
export async function industryPeers ({ boardCode, signal } = {}) {
  if (!boardCode) return null
  const key = `em:industry:${boardCode}`
  throwIfCancelled(signal)
  const hit = memoryCache.get(key)
  if (hit) return hit
  // f164 (TTM) and f114 (static) must be requested here too: without them the
  // industry median silently fell back to f9 (dynamic) and was then compared
  // against a TTM per-share figure.
  // In clist f115 is PE(TTM); f164 is not a PE field on this endpoint.
  const fields = 'f12,f14,f2,f3,f9,f115,f20,f23,f114,f100'
  // Sort by market cap, not by intraday change: the top gainers are a biased
  // sample for an industry median and made peer PE swing with market mood.
  const url = `${LIST_URL}?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f20&fs=b:${encodeURIComponent(boardCode)}&fields=${fields}`
  const json = await httpJson(url, { headers: HEADERS, timeoutMs: 10_000, retries: 1, signal })
  if (json?.rc !== 0 || !json?.data) return null
  const rows = (json.data.diff ?? []).map(row => { try { return normalizeListRow(row) } catch { return null } }).filter(Boolean)
  const result = { boardCode, rows, total: Number(json.data.total) || rows.length, source: 'eastmoney', fetchedAt: new Date().toISOString() }
  throwIfCancelled(signal)
  memoryCache.set(key, result, 5 * 60_000)
  return result
}

export async function stockDetail ({ code, market = marketOf(code), signal, force = false } = {}) {
  const cacheKey = `em:detail:${market}:${code}`
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const secid = emSecid(code, market)
  const url = `${STOCK_URL}?secid=${secid}&invt=2&fltt=2&fields=${DETAIL_FIELDS}`
  const json = await httpJson(url, { headers: HEADERS, timeoutMs: 15_000, signal, retries: 2 })
  if (json?.rc !== 0 || !json?.data) {
    throw new BridgeError('EASTMONEY_BAD_RESPONSE', `东方财富个股快照为空：${code}`, { details: { rc: json?.rc } })
  }
  const row = normalizeDetail(json.data, market)
  throwIfCancelled(signal)
  memoryCache.set(cacheKey, row, 45_000)
  return row
}

export async function quotesByCodes (codes, options = {}) {
  throwIfCancelled(options.signal)
  const rows = []
  const warnings = []
  for (const item of codes) {
    try {
      rows.push(await stockDetail({ ...item, ...options }))
    } catch (error) {
      if (options.signal?.aborted) throw abortFailure(options.signal)
      warnings.push(`${item.code}: ${failureText(error)}`)
    }
  }
  return { rows, warnings }
}

export async function dailyKline ({ code, market = marketOf(code), limit = 320, adjust = 'qfq', signal } = {}) {
  throwIfCancelled(signal)
  const fqt = adjust === 'qfq' ? 1 : adjust === 'hfq' ? 2 : 0
  const secid = emSecid(code, market)
  const end = compactDate()
  const url = `${KLINE_URL}?secid=${secid}&klt=101&fqt=${fqt}&beg=19900101&end=${end}`
    + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61'
  const json = await httpJson(url, { headers: { Referer: 'https://quote.eastmoney.com/' }, timeoutMs: 20_000, signal, retries: 2 })
  const lines = json?.data?.klines
  if (!Array.isArray(lines)) {
    throw new BridgeError('EASTMONEY_KLINE_EMPTY', `东方财富 K 线为空：${code}`, { details: { rc: json?.rc } })
  }
  const bars = lines.map(line => {
    const p = line.split(',')
    return {
      date: p[0],
      open: num(p[1]), close: num(p[2]), high: num(p[3]), low: num(p[4]),
      vol: num(p[5]), amount: num(p[6]),
      amplitude: num(p[7]), pct: num(p[8]), change: num(p[9]), turnover: num(p[10]),
      source: fqt ? 'eastmoney-adjusted' : 'eastmoney-raw',
    }
  }).filter(b => b.date && Number.isFinite(b.close))
  throwIfCancelled(signal)
  return { code, market, bars: bars.slice(-Math.max(1, limit)), adjust, source: 'eastmoney' }
}

function buildDataUrl (reportName, code, { pageSize = 8, sortColumn = 'REPORT_DATE', page = 1 } = {}) {
  const filter = code ? `(SECURITY_CODE%3D%22${encodeURIComponent(code)}%22)` : ''
  return `${DATA_URL}?reportName=${reportName}&columns=ALL&filter=${filter}`
    + `&pageNumber=${page}&pageSize=${pageSize}&sortTypes=-1&sortColumns=${sortColumn}`
}

const CJK = /[\u3400-\u9fff]/

async function fetchReport (reportName, code, options = {}) {
  try {
    const json = await httpJson(buildDataUrl(reportName, code, options), {
      headers: { Referer: 'https://data.eastmoney.com/' },
      timeoutMs: 25_000,
      retries: 2,
      signal: options.signal,
    })
    if (!json?.success || !json?.result?.data) {
      const upstream = String(json?.message ?? '').trim()
      // Only a Chinese upstream note is quoted; anything else is just "empty".
      return { rows: [], error: CJK.test(upstream) ? `接口返回：${upstream}` : '接口未返回数据（报表为空）' }
    }
    return { rows: json.result.data, total: json.result.count ?? json.result.data.length }
  } catch (error) {
    // Cancellation is not an empty report: it must reach the caller as TDX_ABORTED
    // instead of being cached as "all four statements failed".
    if (options.signal?.aborted) throw abortFailure(options.signal)
    return { rows: [], error: failureText(error) }
  }
}

function normalizePerformance (row) {
  if (!row) return null
  return {
    reportDate: dateFrom(row.REPORTDATE),
    reportType: String(row.DATATYPE ?? ''),
    eps: num(row.BASIC_EPS),
    epsDeducted: num(row.DEDUCT_BASIC_EPS),
    revenue: num(row.TOTAL_OPERATE_INCOME),
    netProfit: num(row.PARENT_NETPROFIT),
    roe: num(row.WEIGHTAVG_ROE),
    revenueYoY: num(row.YSTZ),
    profitYoY: num(row.SJLTZ),
    bps: num(row.BPS),
    grossMargin: num(row.XSMLL),
    opCashPerShare: num(row.MGJYXJJE),
    industry: row.PUBLISHNAME ?? row.BOARD_NAME ?? null,
    boardCode: row.BOARD_CODE ?? null,
  }
}

function newestRows (rows, dateKey = 'REPORT_DATE') {
  return [...rows].sort((a, b) => String(b[dateKey] ?? '').localeCompare(String(a[dateKey] ?? '')))
}

/**
 * Bulk latest performance data for the whole market. The endpoint exposes
 * several report generations per code; dedupe by the newest report date.
 */
export async function latestPerformance ({ force = false, signal } = {}) {
  const cacheKey = 'em:performance:latest:v3'
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const existing = memoryCache.get('em:perf:inflight')
  if (existing) return await joinFlight(existing, signal)
  const flight = startFlight('em:perf:inflight', 10 * 60_000, 60_000, '东方财富业绩报表', async flightSignal => {
    const seed = await httpJson(
      `${DATA_URL}?reportName=RPT_LICO_FN_CPD&columns=ALL&pageNumber=1&pageSize=1&sortTypes=-1&sortColumns=REPORTDATE`,
      { headers: { Referer: 'https://data.eastmoney.com/' }, timeoutMs: 20_000, retries: 2, signal: flightSignal },
    )
    if (!seed?.success || !seed?.result?.data?.length) {
      throw new BridgeError('EASTMONEY_PERFORMANCE_EMPTY', '东方财富业绩报表为空。')
    }
    const reportDate = String(seed.result.data[0].REPORTDATE ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
      throw new BridgeError('EASTMONEY_PERFORMANCE_BAD_DATE', '无法识别东方财富最新报告期。')
    }
    const filter = encodeURIComponent(`(REPORTDATE='${reportDate}')`)
    const pageUrl = page => `${DATA_URL}?reportName=RPT_LICO_FN_CPD&columns=ALL&filter=${filter}&pageNumber=${page}&pageSize=500&sortTypes=-1&sortColumns=REPORTDATE`
    const first = await httpJson(pageUrl(1), { headers: { Referer: 'https://data.eastmoney.com/' }, timeoutMs: 25_000, retries: 2, signal: flightSignal })
    if (!first?.success || !first?.result?.data) {
      throw new BridgeError('EASTMONEY_PERFORMANCE_EMPTY', `东方财富 ${reportDate} 业绩报表为空。`)
    }
    const total = Number(first.result.count) || first.result.data.length
    const pages = Math.min(Math.ceil(total / 500), 40)
    const numbers = Array.from({ length: pages }, (_, i) => i + 1)
    const warnings = []
    const payloads = await mapConcurrent(numbers, 5, async page => {
      if (page === 1) return first.result.data
      if (flightSignal?.aborted) return []
      try {
        const json = await httpJson(pageUrl(page), { headers: { Referer: 'https://data.eastmoney.com/' }, timeoutMs: 25_000, retries: 2, signal: flightSignal })
        return json?.result?.data ?? []
      } catch (error) {
        warnings.push(`业绩第 ${page} 页失败：${failureText(error)}`)
        return []
      }
    }, { signal: flightSignal })
    // A cancelled crawl must not become a six-hour "incomplete" snapshot.
    throwIfCancelled(flightSignal)
    const best = new Map()
    for (const row of payloads.flat()) {
      const code = String(row.SECURITY_CODE ?? '')
      if (!/^\d{6}$/.test(code)) continue
      const normalized = normalizePerformance(row)
      if (!normalized?.reportDate) continue
      const prev = best.get(code)
      if (!prev || normalized.reportDate > prev.reportDate) {
        best.set(code, { code, name: row.SECURITY_NAME_ABBR ?? '', market: marketOf(code), ...normalized })
      }
    }
    const rows = [...best.values()]
    const complete = total > 0 && rows.length >= total * 0.95
    if (!complete) warnings.push(`最新报告期 ${reportDate} 仅获取 ${rows.length}/${total} 只，业绩筛选覆盖不完整。`)
    const result = {
      rows,
      total,
      reportDate,
      fetchedAt: new Date().toISOString(),
      source: 'eastmoney',
      complete,
      warnings,
    }
    throwIfCancelled(flightSignal)
    memoryCache.set(cacheKey, result, 6 * 60 * 60 * 1000)
    return result
  })
  return await joinFlight(flight, signal)
}

const STATEMENTS = [
  ['balance', EM_REPORTS.balance, '资产负债表'],
  ['income', EM_REPORTS.income, '利润表'],
  ['cashflow', EM_REPORTS.cashflow, '现金流量表'],
]

export async function financials ({ code, market = marketOf(code), limit = 6, signal, force = false, includeStatements = true } = {}) {
  // `includeStatements` belongs in the key: `statements:false` now really skips
  // the three statement requests instead of fetching them and dropping them.
  const cacheKey = `em:financials:${code}:${limit}:${includeStatements ? 'full' : 'perf'}`
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const wanted = includeStatements ? STATEMENTS : []
  const [performance, ...statementResults] = await Promise.all([
    fetchReport(EM_REPORTS.performance, code, { pageSize: Math.max(4, limit), sortColumn: 'REPORTDATE', signal }),
    ...wanted.map(([, report]) => fetchReport(report, code, { pageSize: Math.max(4, limit), sortColumn: 'REPORT_DATE', signal })),
  ])
  const warnings = []
  const failed = []
  // A report that answered with no rows is missing data too, not "ok".
  if (performance.error || !performance.rows?.length) {
    failed.push('performance')
    warnings.push(`业绩表：${performance.error ?? '接口未返回数据（报表为空）'}`)
  }
  const statements = {}
  for (let i = 0; i < wanted.length; i++) {
    const [name, , label] = wanted[i]
    const result = statementResults[i]
    if (result.error || !result.rows?.length) {
      failed.push(name)
      warnings.push(`${label}：${result.error ?? '接口未返回数据（报表为空）'}`)
    }
    statements[name] = newestRows(result.rows ?? []).slice(0, limit)
  }
  const performanceRows = newestRows(performance.rows ?? [], 'REPORTDATE').slice(0, limit).map(normalizePerformance).filter(Boolean)
  const output = {
    code,
    market,
    performance: performanceRows,
    latest: performanceRows[0] ?? null,
    statements: includeStatements ? statements : null,
    // Which reports were asked for and which came back empty or failed. The
    // aggregator turns this into `degraded`, so "all four failed" can never be
    // reported as a healthy result.
    requested: ['performance', ...wanted.map(([name]) => name)],
    failed,
    complete: failed.length === 0,
    warnings,
    source: 'eastmoney',
    fetchedAt: new Date().toISOString(),
  }
  throwIfCancelled(signal)
  memoryCache.set(cacheKey, output, 30 * 60 * 1000)
  return output
}

export async function searchSecurities (query, { limit = 12, signal } = {}) {
  throwIfCancelled(signal)
  const q = String(query ?? '').trim()
  if (!q) return []
  const url = `${SEARCH_URL}?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=${Math.max(5, Math.min(30, limit))}`
  const json = await httpJson(url, { headers: { Referer: 'https://www.eastmoney.com/' }, timeoutMs: 12_000, signal, retries: 1 })
  const rows = json?.QuotationCodeTable?.Data
  if (!Array.isArray(rows)) return []
  throwIfCancelled(signal)
  return rows.map(row => {
    const code = String(row.Code ?? '')
    return {
      code,
      name: String(row.Name ?? ''),
      market: Number(row.MktNum) === 1 ? 1 : marketOf(code),
      securityType: String(row.SecurityTypeName ?? ''),
      marketType: row.MarketType,
      source: 'eastmoney-suggest',
    }
  }).filter(x => /^\d{6}$/.test(x.code)).slice(0, limit)
}

export async function industryRanking ({ signal } = {}) {
  const key = 'em:industry-ranking:v1'
  throwIfCancelled(signal)
  const hit = memoryCache.get(key)
  if (hit) return hit
  const probe = await probeSource('eastmoney.list', { signal }).catch(() => null)
  if (probe && !probe.ok) {
    // The board list also comes from push2; fall back to grouping the datacenter
    // valuation snapshot by industry instead of claiming "no industry ranking".
    try {
      const snapshot = await valuationSnapshot({ signal })
      const ranking = industryRankingFromValuation(snapshot, new Date().toISOString())
      throwIfCancelled(signal)
      memoryCache.set(key, ranking, 60_000)
      return ranking
    } catch (valuationError) {
      if (signal?.aborted) throw abortFailure(signal)
      throw new BridgeError('EM_LIST_UNAVAILABLE', `东方财富行业排行不可用（${probe.code}），datacenter 估值快照也不可用（${failureText(valuationError)}）`, {
        retryable: true,
        remediation: '行业榜将改用本地行情聚合；或稍后重试。',
        details: { probe, valuation: failureText(valuationError) },
      })
    }
  }
  const fields = 'f12,f14,f3,f6,f20,f104,f105'
  const base = `${LIST_URL}?pn=1&pz=100&np=1&fltt=2&invt=2&fs=m:90+t:2&fields=${fields}`
  throwIfCancelled(signal)
  const [top, bottom] = await Promise.all([
    httpJson(`${base}&po=1&fid=f3`, { headers: HEADERS, timeoutMs: 10_000, retries: 1, signal }),
    httpJson(`${base}&po=0&fid=f3`, { headers: HEADERS, timeoutMs: 10_000, retries: 1, signal }),
  ])
  const map = row => ({ code: row.f12, name: row.f14, avgPct: num(row.f3), count: num(row.f104), amount: num(row.f6), marketCap: num(row.f20) })
  const usable = list => (list?.data?.diff ?? [])
    .map(map)
    .filter(x => x.name)
    // A sector with no constituents still carries an index quote; showing it in
    // a breadth ranking is misleading, so drop empty buckets.
    .filter(x => Number.isFinite(x.count) ? x.count > 0 : true)
  const result = {
    top: usable(top),
    bottom: usable(bottom),
    asOf: new Date().toISOString(),
    source: 'eastmoney',
  }
  throwIfCancelled(signal)
  memoryCache.set(key, result, 60_000)
  return result
}

export async function marketOverview ({ signal, force = false } = {}) {
  const cacheKey = 'em:overview:v2'
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const snapshot = await allASnapshot({ signal, force })
  const rows = snapshot.rows
  const valid = rows.filter(r => Number.isFinite(r.pct) && Number.isFinite(r.price) && r.price > 0)
  const up = valid.filter(r => r.pct > 0).length
  const down = valid.filter(r => r.pct < 0).length
  const flat = valid.length - up - down
  const limitUp = valid.filter(r => isLimitHit(r.pct, r.code, marketOf(r.code), r.name, 'up')).length
  const limitDown = valid.filter(r => isLimitHit(r.pct, r.code, marketOf(r.code), r.name, 'down')).length
  const totalAmount = valid.reduce((sum, r) => sum + (r.amount || 0), 0)
  const sortedPct = valid.map(r => r.pct).sort((a, b) => a - b)
  const medianPct = sortedPct.length ? sortedPct[Math.floor(sortedPct.length / 2)] : null
  const industries = new Map()
  for (const row of valid) {
    if (!row.industry) continue
    const item = industries.get(row.industry) || { name: row.industry, count: 0, sum: 0, amount: 0 }
    item.count += 1
    item.sum += row.pct
    item.amount += row.amount || 0
    industries.set(row.industry, item)
  }
  const industryRank = [...industries.values()].map(x => ({ name: x.name, count: x.count, avgPct: round(x.sum / x.count, 2), amount: x.amount }))
    .sort((a, b) => b.avgPct - a.avgPct)
  const result = {
    asOf: snapshot.fetchedAt,
    source: 'eastmoney',
    universe: valid.length,
    up, down, flat, limitUp, limitDown,
    medianPct: medianPct === null ? null : round(medianPct, 2),
    totalAmount,
    topIndustries: industryRank.slice(0, 8),
    bottomIndustries: industryRank.slice(-8).reverse(),
    warnings: snapshot.warnings,
  }
  throwIfCancelled(signal)
  memoryCache.set(cacheKey, result, 60_000)
  return result
}

export const __test = { normalizeListRow, normalizeDetail, normalizePerformance, newestRows }
