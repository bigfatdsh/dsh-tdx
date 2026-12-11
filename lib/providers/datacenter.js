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

/**
 * Cancellation, localisation and cache-guard helpers shared by the provider
 * layer (eastmoney / xueqiu / health, and the native provider built on them).
 *
 * Why they live here: the provider layer is the only place where a cancelled
 * call can still produce a *result* — a swallowed `fetch` rejection becomes a
 * warning, an empty report set or a "probe failed" verdict — and such a result
 * used to be cached for 30 minutes. The rules encoded below:
 *   1. an aborted signal is a typed `TDX_ABORTED` failure, never data;
 *   2. nothing derived from a cancelled call is written to any cache;
 *   3. user-facing text is Chinese — runtime English ("This operation was
 *      aborted", "fetch failed", "timeout after …") never reaches a warning.
 * This is the lowest-level provider module, so importing it creates no cycle.
 */

const CJK = /[\u3400-\u9fff]/
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

/** Localised, typed failure for a cancelled call. */
export function abortFailure (signal, code = 'TDX_ABORTED') {
  const reason = signal?.reason
  // A typed reason (tool timeout, native budget) is already a Chinese BridgeError.
  if (reason instanceof BridgeError) return reason
  return new BridgeError(code, '调用已取消（宿主超时或用户中断）。', { retryable: false, cause: reason })
}

/** Throw the localised abort failure when the signal is already aborted. */
export function throwIfCancelled (signal, code = 'TDX_ABORTED') {
  if (signal?.aborted) throw abortFailure(signal, code)
  return signal
}

/**
 * Chinese text for any failure, for warnings and wrapped error messages.
 * Machine codes (`HTTP_FAILED`, `UND_ERR_SOCKET`) are kept: they are identifiers,
 * not prose. Raw English runtime text is not.
 */
export function failureText (error) {
  if (error === null || error === undefined) return '未知错误'
  const name = String(error?.name ?? '')
  const code = String(error?.code ?? error?.cause?.code ?? '')
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'TDX_ABORTED') return '请求已取消'
  const raw = error instanceof Error ? String(error.message ?? '') : String(error)
  const network = /fetch failed/i.test(raw) || NETWORK_CODES.has(code)
  const networkText = `网络请求失败${code ? `（${code}）` : ''}`
  const timeout = /timeout after (\d+)\s*ms/i.exec(raw)
  if (!(error instanceof BridgeError)) {
    if (network) return networkText
    if (timeout || code === 'ETIMEDOUT') return `请求超时${timeout ? `（${timeout[1]}ms）` : ''}`
  }
  let text = raw
    .replace(/This operation was aborted/gi, '请求已取消')
    .replace(/\bAbortError\b/g, '请求已取消')
    .replace(/TypeError:\s*fetch failed/gi, networkText)
    .replace(/\bfetch failed\b/gi, networkText)
    .replace(/timeout after (\d+)\s*ms/gi, '请求超时（$1ms）')
    .replace(/\bsocket hang up\b/gi, '连接被对端关闭')
    .trim()
  if (!text) return code ? `请求失败（${code}）` : '未知错误'
  // A raw runtime message with no Chinese left is an internal failure the user
  // cannot act on: keep the class name, drop the English prose.
  if (!(error instanceof BridgeError) && !CJK.test(text)) return `内部错误（${name || code || 'Error'}）`
  return text
}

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
