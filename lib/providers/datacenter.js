/**
 * Eastmoney datacenter-web access.
 *
 * `push2.eastmoney.com` (the quote/list host) is reset at the TLS level on some
 * networks, while `datacenter-web.eastmoney.com` answers normally. The valuation
 * report below carries PE(TTM), PB, market cap and float market cap for the whole
 * market (~5.6k rows, three 2000-row pages), so screening and peer comparison can
 * keep working with real fundamentals instead of degrading to a ROE proxy.
 */
import { httpJson } from '../core/http.js'
import { BridgeError } from '../core/errors.js'

export const DATACENTER_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
export const VALUATION_REPORT = 'RPT_VALUEANALYSIS_DET'
export const VALUATION_COLUMNS = [
  'SECURITY_CODE', 'SECUCODE', 'SECURITY_NAME_ABBR', 'BOARD_NAME', 'BOARD_CODE',
  'TOTAL_MARKET_CAP', 'NOTLIMITED_MARKETCAP_A', 'CLOSE_PRICE', 'CHANGE_RATE',
  'PE_TTM', 'PB_MRQ', 'TRADE_DATE',
].join(',')

const HEADERS = { Referer: 'https://data.eastmoney.com/' }

/** Most recent weekdays (Asia/Shanghai) in descending order, weekends skipped. */
export function recentWeekdays (count = 8, now = Date.now()) {
  const out = []
  const shanghaiNow = new Date(now + 8 * 3_600_000)
  for (let i = 0; i < count * 2 && out.length < count; i++) {
    const day = new Date(shanghaiNow.getTime() - i * 86_400_000)
    const weekday = day.getUTCDay()
    if (weekday === 0 || weekday === 6) continue
    out.push(day.toISOString().slice(0, 10))
  }
  return out
}

export function valuationUrl (date, page = 1, size = 500, columns = VALUATION_COLUMNS) {
  const filter = encodeURIComponent(`(TRADE_DATE='${date}')`)
  return `${DATACENTER_URL}?reportName=${VALUATION_REPORT}&columns=${columns}`
    + `&pageNumber=${page}&pageSize=${size}&filter=${filter}&source=WEB&client=WEB`
}

export async function fetchValuationPage (date, page, size, { signal, timeoutMs = 15_000, retries = 1 } = {}) {
  const json = await httpJson(valuationUrl(date, page, size), {
    headers: HEADERS,
    timeoutMs,
    retries,
    signal,
  })
  const data = json?.result?.data
  if (!Array.isArray(data)) {
    return { count: Number(json?.result?.count) || 0, rows: [], empty: true }
  }
  return { count: Number(json?.result?.count) || data.length, rows: data }
}

export function valuationUnavailable (message, details) {
  return new BridgeError('EM_VALUATION_UNAVAILABLE', message, {
    retryable: true,
    remediation: 'datacenter-web 估值快照也不可用时，tdx_screen 会回退原生行情快照（无 PE/PB），行业榜回退本地聚合。',
    details,
  })
}
