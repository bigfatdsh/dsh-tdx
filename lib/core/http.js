import { BridgeError } from './errors.js'
import { sleep } from './util.js'

export const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
}

export class CookieJar {
  constructor () { this.cookies = new Map() }

  addFromResponse (response) {
    let list = []
    try {
      list = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    } catch { list = [] }
    for (const item of list) {
      const first = item.split(';')[0]
      const eq = first.indexOf('=')
      if (eq > 0) this.cookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim())
    }
  }

  header () {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

function timeoutSignal (timeoutMs, parentSignal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
  let onAbort
  if (parentSignal) {
    onAbort = () => controller.abort(parentSignal.reason)
    if (parentSignal.aborted) onAbort()
    else parentSignal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose () {
      clearTimeout(timer)
      if (parentSignal && onAbort) parentSignal.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Fetch with bounded timeout, transparent gzip decoding, status checks and
 * bounded retries. Callers always receive a meaningful failure code.
 */
export async function httpRequest (url, {
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 20_000,
  retries = 2,
  signal,
  jar,
  wantBuffer = false,
  maxBytes = 20 * 1024 * 1024,
} = {}) {
  let lastError
  for (let attempt = 0; attempt <= retries; attempt++) {
    const guard = timeoutSignal(timeoutMs, signal)
    try {
      const h = { ...DEFAULT_HEADERS, ...headers }
      if (jar) {
        const cookie = jar.header()
        if (cookie) h.Cookie = cookie
      }
      const response = await fetch(url, { method, headers: h, body, signal: guard.signal, redirect: 'follow' })
      if (jar) jar.addFromResponse(response)
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        lastError = new BridgeError('HTTP_STATUS', `HTTP ${response.status} ${url}`, {
          details: { status: response.status, body: text.slice(0, 400) },
          retryable: response.status === 429 || response.status >= 500,
        })
        if (response.status === 429 || response.status >= 500) {
          if (attempt < retries) { await sleep(400 * (attempt + 1), signal); continue }
        }
        throw lastError
      }
      if (wantBuffer) {
        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.length > maxBytes) {
          throw new BridgeError('HTTP_TOO_LARGE', `响应超过上限 ${maxBytes} 字节：${url}`)
        }
        return { response, buffer, url: response.url }
      }
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new BridgeError('HTTP_TOO_LARGE', `响应超过上限 ${maxBytes} 字节：${url}`)
      }
      return { response, text, url: response.url }
    } catch (error) {
      lastError = error instanceof BridgeError ? error : new BridgeError('HTTP_FAILED', `请求失败：${url}（${error?.message ?? error}）`, {
        cause: error,
        retryable: true,
        remediation: '检查网络/代理或稍后重试；东方财富接口偶发断连属于环境问题，原生通达信行情不受影响。',
      })
      if (signal?.aborted) throw signal.reason ?? lastError
      if (attempt < retries && lastError.retryable !== false) {
        await sleep(400 * (attempt + 1), signal)
        continue
      }
    } finally {
      guard.dispose()
    }
  }
  throw lastError
}

export async function httpJson (url, options = {}) {
  const { text } = await httpRequest(url, options)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new BridgeError('HTTP_BAD_JSON', `响应不是合法 JSON：${url}`, {
      cause: error,
      details: { preview: text.slice(0, 300) },
    })
  }
}

export async function postForm (url, form, options = {}) {
  return httpRequest(url, {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', ...(options.headers || {}) },
    body: new URLSearchParams(form).toString(),
  })
}

export function decodeBuffer (buffer, encoding = 'utf-8') {
  try { return new TextDecoder(encoding, { fatal: false }).decode(buffer) } catch { return buffer.toString('utf8') }
}
