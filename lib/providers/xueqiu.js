import { BridgeError } from '../core/errors.js'
import { CookieJar, httpJson } from '../core/http.js'
import { marketOf, xueqiuSymbol } from '../core/codes.js'
import { memoryCache } from '../core/state.js'
import { budgetController, withTimeout } from '../core/timeout.js'
import { num, round } from '../core/util.js'
import { abortFailure, throwIfCancelled, failureText } from './datacenter.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const HOME = 'https://xueqiu.com/'
export const XUEQIU_API = 'https://stock.xueqiu.com/v5/stock'
const API = XUEQIU_API
const CJK = /[\u3400-\u9fff]/
const jar = new CookieJar()
let sessionPromise = null

/**
 * Human-facing Xueqiu pages as templates; the route catalog in `tdx_research`
 * is built from these, so it cannot drift from the pages the plugin links to.
 */
export const XUEQIU_ROUTE_TEMPLATES = Object.freeze({
  quote: 'https://xueqiu.com/S/{symbol}',
  finance: 'https://xueqiu.com/S/{symbol}/finance',
  news: 'https://xueqiu.com/S/{symbol}/news',
  holders: 'https://xueqiu.com/S/{symbol}/holders',
  f10: 'https://xueqiu.com/S/{symbol}/F10',
  search: 'https://xueqiu.com/k?q={keyword}',
})

export const XUEQIU_ROUTES = {
  quote: code => XUEQIU_ROUTE_TEMPLATES.quote.replace('{symbol}', xueqiuSymbol(code)),
  finance: code => XUEQIU_ROUTE_TEMPLATES.finance.replace('{symbol}', xueqiuSymbol(code)),
  news: code => XUEQIU_ROUTE_TEMPLATES.news.replace('{symbol}', xueqiuSymbol(code)),
  holders: code => XUEQIU_ROUTE_TEMPLATES.holders.replace('{symbol}', xueqiuSymbol(code)),
  f10: code => XUEQIU_ROUTE_TEMPLATES.f10.replace('{symbol}', xueqiuSymbol(code)),
  search: q => XUEQIU_ROUTE_TEMPLATES.search.replace('{keyword}', encodeURIComponent(q)),
}

let sessionAt = 0
const SESSION_TTL_MS = 30 * 60_000

/**
 * Build (or reuse) the cookie session.
 *
 * The bootstrap runs on its own 10s budget, never on a caller's signal: one
 * cancelled caller used to abort the shared session fetch and fail every other
 * caller with XUEQIU_SESSION_FAILED. A cancelled caller stops waiting at once;
 * a failed bootstrap clears the promise so the next call rebuilds it instead of
 * pinning a stuck one for the lifetime of the process.
 */
async function ensureSession (signal) {
  throwIfCancelled(signal)
  if (!sessionPromise || Date.now() - sessionAt >= SESSION_TTL_MS) {
    const budget = budgetController(10_000, '雪球会话')
    sessionAt = Date.now()
    const pending = (async () => {
      try {
        const res = await fetch(HOME, {
          headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
          signal: budget.signal,
          redirect: 'follow',
        })
        jar.addFromResponse(res)
        await res.text().catch(() => '')
        return true
      } catch (error) {
        throw new BridgeError('XUEQIU_SESSION_FAILED', `无法建立雪球会话：${failureText(error)}`, { cause: error, retryable: true })
      } finally {
        budget.dispose()
      }
    })()
    sessionPromise = pending
    pending.catch(() => { if (sessionPromise === pending) sessionPromise = null })
  }
  try {
    return await withTimeout(sessionPromise, 0, { signal })
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    throw error
  }
}

async function xqJson (path, { signal, force = false, cacheKey, ttl = 60_000 } = {}) {
  throwIfCancelled(signal)
  if (!force && cacheKey) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  await ensureSession(signal)
  const url = `${API}${path}`
  const headers = {
    'User-Agent': UA,
    Referer: 'https://xueqiu.com/',
    Accept: 'application/json, text/plain, */*',
    Cookie: jar.header(),
  }
  const json = await httpJson(url, { headers, timeoutMs: 15_000, retries: 1, signal })
  if (json?.error_code && json.error_code !== 0) {
    const description = String(json.error_description ?? '').trim()
    throw new BridgeError('XUEQIU_ERROR', CJK.test(description) ? description : '雪球接口返回错误。', { details: { code: json.error_code } })
  }
  if (!json?.data) throw new BridgeError('XUEQIU_EMPTY', '雪球接口没有返回数据。')
  // A response that arrived after the caller was cancelled is never cached, and
  // the caller gets TDX_ABORTED rather than data it no longer waits for.
  throwIfCancelled(signal)
  if (cacheKey && !signal?.aborted) memoryCache.set(cacheKey, json, ttl)
  return json
}

function pairValue (value) {
  if (Array.isArray(value)) return num(value[0])
  return num(value)
}

export async function xueqiuQuote (code, { market = marketOf(code), signal, force = false } = {}) {
  const symbol = xueqiuSymbol(code, market)
  const json = await xqJson(`/quote.json?symbol=${symbol}&extend=detail`, {
    signal, force, cacheKey: `xq:quote:${symbol}`, ttl: 45_000,
  })
  const q = json?.data?.quote
  if (!q) {
    throw new BridgeError('XUEQIU_NO_DATA', `雪球没有 ${symbol} 的行情数据（代码可能不存在或不支持）。`, {
      remediation: '用 tdx_market?action=search 确认代码，或改用 source=tdx-f10 / eastmoney。',
    })
  }
  return {
    code,
    market,
    symbol,
    name: q.name,
    price: num(q.current),
    pct: num(q.percent),
    change: num(q.chg),
    open: num(q.open),
    high: num(q.high),
    low: num(q.low),
    lastClose: num(q.last_close),
    volume: num(q.volume),
    amount: num(q.amount),
    marketCap: num(q.market_capital),
    floatMarketCap: num(q.float_market_capital),
    peTtm: num(q.pe_ttm),
    peForecast: num(q.pe_forecast),
    pb: num(q.pb),
    ps: num(q.ps),
    dividendYield: num(q.dividend_yield),
    turnover: num(q.turnover_rate),
    volumeRatio: num(q.volume_ratio),
    high52w: num(q.high52w),
    low52w: num(q.low52w),
    eps: num(q.eps),
    bps: num(q.navps),
    limitUp: num(q.limit_up),
    limitDown: num(q.limit_down),
    status: q.status ?? null,
    marketStatus: json.data.market?.status ?? null,
    timestamp: q.timestamp ? new Date(q.timestamp).toISOString() : null,
    source: 'xueqiu',
    route: XUEQIU_ROUTES.quote(code),
  }
}

function normalizeDate (value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && value > 1e12) {
    // Xueqiu report dates are epoch milliseconds at Beijing midnight.
    return new Date(value + 8 * 3600 * 1000).toISOString().slice(0, 10)
  }
  const s = String(value)
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const n = Number(s)
  if (Number.isFinite(n) && n > 1e12) return new Date(n + 8 * 3600 * 1000).toISOString().slice(0, 10)
  return s
}

function normalizeIndicatorRow (row) {
  const get = key => pairValue(row[key])
  return {
    reportDate: normalizeDate(row.report_date),
    reportName: row.report_name ?? null,
    eps: get('basic_eps'),
    roe: get('avg_roe'),
    revenue: get('total_revenue'),
    netProfit: get('net_profit_atsopc'),
    revenueYoY: get('operating_income_yoy'),
    profitYoY: get('net_profit_atsopc_yoy'),
    bps: get('np_per_share'),
    opCashPerShare: get('operate_cash_flow_ps'),
    debtRatio: get('asset_liab_ratio'),
    grossMargin: get('gross_selling_rate'),
    netMargin: get('net_selling_rate'),
    currentRatio: get('current_ratio'),
    quickRatio: get('quick_ratio'),
    totalAssetTurnover: get('total_capital_turnover'),
    equityMultiplier: get('equity_multiplier'),
    reportDateRaw: row.report_date,
  }
}
export async function xueqiuFinance (code, { market = marketOf(code), count = 5, signal, force = false } = {}) {
  const symbol = xueqiuSymbol(code, market)
  const json = await xqJson(`/finance/cn/indicator.json?symbol=${symbol}&type=Q4&is_detail=true&count=${Math.max(1, Math.min(8, count))}`, {
    signal, force, cacheKey: `xq:indicator:${symbol}:${count}`, ttl: 10 * 60_000,
  })
  const list = json.data.list ?? []
  return {
    code,
    market,
    symbol,
    name: json.data.quote_name ?? null,
    currency: json.data.currency ?? null,
    lastReportName: json.data.last_report_name ?? null,
    rows: list.map(normalizeIndicatorRow).filter(r => r.reportDate),
    source: 'xueqiu',
    route: XUEQIU_ROUTES.finance(code),
    warnings: [],
  }
}

export async function xueqiuSnapshot (code, options = {}) {
  throwIfCancelled(options.signal)
  const [quote, finance] = await Promise.allSettled([
    xueqiuQuote(code, options),
    xueqiuFinance(code, { ...options, count: 2 }),
  ])
  const warnings = []
  if (quote.status === 'rejected') warnings.push(`雪球行情：${failureText(quote.reason)}`)
  if (finance.status === 'rejected') warnings.push(`雪球财务：${failureText(finance.reason)}`)
  return {
    quote: quote.status === 'fulfilled' ? quote.value : null,
    finance: finance.status === 'fulfilled' ? finance.value : null,
    warnings,
    source: 'xueqiu',
  }
}

export function xueqiuRoutes (code, market = marketOf(code)) {
  return Object.fromEntries(Object.entries(XUEQIU_ROUTES).map(([key, fn]) => [key, key === 'search' ? fn('') : fn(code, market)]))
}

export const __test = { normalizeIndicatorRow }
