/**
 * Capability probes for the public data sources.
 *
 * Why this exists: on this network the Eastmoney *list* endpoint
 * (`/api/qt/clist/get`, used for the full-market snapshot and the industry
 * ranking) is reset at the socket level — every host alias and both HTTP
 * schemes return `UND_ERR_SOCKET` — while `stock/get`, `push2his` K-line and
 * `datacenter-web` reports all answer normally. Without a probe the plugin
 * spent three retries per call learning that again and again, and could not
 * tell the user *which* capability was missing.
 *
 * Probes are cached (default 5 minutes) so a fast-fail costs nothing after the
 * first call, and `tdx_doctor` can report the matrix.
 */
import { BridgeError } from '../core/errors.js'
import { httpJson } from '../core/http.js'
import { fetchValuationPage, recentWeekdays, abortFailure, throwIfCancelled, failureText } from './datacenter.js'

const HEADERS = { Referer: 'https://quote.eastmoney.com/' }
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }

const PROBES = {
  'eastmoney.list': {
    label: '东方财富全市场列表（clist）',
    url: 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=2&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:0+t:6&fields=f12,f14,f2',
    check: json => Array.isArray(json?.data?.diff) && json.data.diff.length > 0,
    timeoutMs: 6000,
    impact: '全市场 PE/PB/ROE 快照与行业排行；不可用时 tdx_screen 先走 datacenter 估值快照（PE/PB/市值），再回退原生快照；行业榜改用 datacenter 聚合或本地聚合',
  },
  'eastmoney.detail': {
    label: '东方财富个股快照（stock/get）',
    url: 'https://push2.eastmoney.com/api/qt/stock/get?secid=1.600000&fields=f43,f57,f58,f60,f170',
    check: json => json?.data?.f57 === '600000',
    timeoutMs: 6000,
    impact: '估值/市值/换手补充',
  },
  'eastmoney.report': {
    label: '东方财富财报库（datacenter-web）',
    url: 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD&columns=ALL&filter=(SECURITY_CODE%3D%22600000%22)&pageNumber=1&pageSize=1',
    check: json => Boolean(json?.result || json?.data),
    timeoutMs: 10_000,
    impact: '三大报表与业绩序列（tdx_finance）',
  },
  'eastmoney.valuation': {
    label: '东方财富估值快照（datacenter RPT_VALUEANALYSIS_DET）',
    timeoutMs: 15_000,
    impact: '全市场列表被重置时提供 PE/PB/市值（约 5.6k 只，含北交所）；不含成交额/换手率',
    // The report requires a trading date, so try the last few weekdays: a holiday
    // must not be reported as "the endpoint is down".
    run: async ({ signal } = {}) => {
      let code = 'EMPTY'
      let message = '近 5 个工作日均无估值数据'
      for (const date of recentWeekdays(5)) {
        try {
          const page = await fetchValuationPage(date, 1, 1, { signal, timeoutMs: 8000, retries: 0 })
          if (page.rows.length) return { ok: true, message: `${date} 可用，共 ${page.count} 条` }
        } catch (error) {
          // Cancellation is not "this date is empty": stop probing and report it.
          if (signal?.aborted) throw abortFailure(signal)
          code = error?.code ?? 'PROBE_FAILED'
          message = failureText(error)
        }
      }
      return { ok: false, code, message }
    },
  },
}

const cache = new Map()
const DEFAULT_TTL = 5 * 60 * 1000

export const PROBE_NAMES = Object.freeze(Object.keys(PROBES))

export function probeMeta (name) {
  return PROBES[name] ?? null
}

/** Probe one capability; results are cached for `ttlMs`. */
export async function probeSource (name, { signal, ttlMs = DEFAULT_TTL, force = false } = {}) {
  const probe = PROBES[name]
  if (!probe) throw new BridgeError('INVALID_ARGS', `未知探测项：${name}`)
  throwIfCancelled(signal)
  const hit = cache.get(name)
  if (!force && hit && Date.now() - hit.at < ttlMs) return hit
  const started = Date.now()
  let result
  try {
    if (typeof probe.run === 'function') {
      const custom = await probe.run({ signal })
      const ok = Boolean(custom?.ok)
      result = {
        name,
        label: probe.label,
        impact: probe.impact,
        ok,
        code: ok ? 'OK' : (custom?.code ?? 'PROBE_FAILED'),
        message: ok ? (custom?.message ?? '可用') : (custom?.message ?? '探测失败'),
        latencyMs: Date.now() - started,
        at: Date.now(),
      }
    } else {
      const json = await httpJson(probe.url, {
        headers: { ...UA, ...HEADERS },
        timeoutMs: probe.timeoutMs,
        retries: 0,
        signal,
      })
      const ok = probe.check(json)
      result = {
        name,
        label: probe.label,
        impact: probe.impact,
        ok,
        code: ok ? 'OK' : 'BAD_PAYLOAD',
        message: ok ? '可用' : '已连接但返回数据不符合预期',
        latencyMs: Date.now() - started,
        at: Date.now(),
      }
    }
  } catch (error) {
    // A cancelled probe is not a capability verdict: never cache "unavailable"
    // for five minutes just because one caller went away.
    if (signal?.aborted) throw abortFailure(signal)
    result = {
      name,
      label: probe.label,
      impact: probe.impact,
      ok: false,
      code: error?.code ?? 'PROBE_FAILED',
      message: failureText(error),
      latencyMs: Date.now() - started,
      at: Date.now(),
    }
  }
  if (signal?.aborted) throw abortFailure(signal)
  cache.set(name, result)
  return result
}

/** Last cached result without probing. */
export function cachedHealth (name) {
  return cache.get(name) ?? null
}

export function clearHealthCache () {
  cache.clear()
}

/** Full matrix, probed in parallel. Never throws for a source failure: failures are data. */
export async function sourceHealth ({ signal, force = false } = {}) {
  throwIfCancelled(signal)
  const results = await Promise.all(PROBE_NAMES.map(name => probeSource(name, { signal, force })))
  throwIfCancelled(signal)
  return {
    ok: results.every(item => item.ok),
    results,
    asOf: new Date().toISOString(),
  }
}
