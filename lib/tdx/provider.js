import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from '../core/errors.js'
import { BUDGET, withTimeout } from '../core/timeout.js'
import { marketOf, parseSymbol, isIndex, isAShareCode as isAShareCodeShared, isLimitHit } from '../core/codes.js'
import { parseConnectCfg, tdxPaths, DATA_DIRS, ensureDataDirs } from '../core/paths.js'
import { memoryCache } from '../core/state.js'
import { nowIso, num, round, shanghaiDateKey, compactDate } from '../core/util.js'
import { TdxPool, KLINE } from './protocol.js'
import { readLocalDaily, mergeBars, lastDateOf, isLikelyFresh, dataAgeDays, localCatalogCached } from './local.js'
import { allASnapshot, stockDetail, dailyKline as emKline, financials as emFinancials } from '../providers/eastmoney.js'
import { abortFailure, throwIfCancelled, failureText } from '../providers/datacenter.js'

const FALLBACK_HOSTS = [
  '110.41.147.114', '110.41.2.72', '124.70.199.56', '101.35.121.35',
  '101.33.225.16', '124.223.163.242', '122.51.120.217', '43.139.95.83',
]

let pool = null
let poolKey = ''
let poolGeneration = 0

export function serverCandidates (config, home) {
  const out = []
  if (config?.serverHost) out.push({ host: config.serverHost, port: Number(config.serverPort) || 7709, name: 'configured' })
  // The public quote servers known to speak the current 0c02/0c03 protocol
  // are tried first, then the user's own connect.cfg (stock servers only).
  for (const host of FALLBACK_HOSTS) out.push({ host, port: 7709, name: 'known-good' })
  try {
    for (const item of parseConnectCfg(tdxPaths(home).connectCfg)) {
      if (item.port !== 7709) continue
      if (/扩展/.test(item.name ?? '')) continue
      out.push({ ...item, name: item.name || 'connect.cfg' })
    }
  } catch { /* absent config */ }
  const seen = new Set()
  return out.filter(item => {
    if (!item.host || !(item.port > 0)) return false
    const key = `${item.host}:${item.port}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function getPool (config, home, { size } = {}) {
  const candidates = serverCandidates(config, home)
  const key = `${candidates.slice(0, 6).map(x => `${x.host}:${x.port}`).join(',')}|${size ?? config?.screenConcurrency ?? 4}`
  if (pool && poolKey === key) return pool
  if (pool) pool.close()
  // One shared pool, sized by `screenConcurrency` (cap 10): tools that run
  // concurrently must keep using the same pool instead of closing each other's
  // connections, so the size is never changed per caller.
  pool = new TdxPool({
    hosts: candidates,
    size: Math.max(1, Math.min(10, size ?? config?.screenConcurrency ?? 4)),
    timeoutMs: 9000,
    logger: config?.logger ?? null,
  })
  poolKey = key
  poolGeneration += 1
  return pool
}

export function disposePool () {
  if (pool) pool.close()
  pool = null
  poolKey = ''
}

/**
 * Live pool counters for `tdx_doctor`. Values cover the current generation of
 * the pool and reset whenever the pool is rebuilt or disposed.
 */
export function poolStats () {
  if (!pool) return null
  return {
    ...pool.stats,
    size: pool.size,
    ready: pool.readyCount,
    total: pool.all.length,
    idle: pool.idle.length,
    queued: pool.queue.length,
    acquireTimeoutMs: pool.acquireTimeoutMs,
    requestTimeoutMs: pool.timeoutMs,
    host: pool.stats.lastConnectedAt ? (pool.all.find(c => c.connected)?.host ?? '') : '',
  }
}

const INDEX_NAMES = {
  '1:000001': '上证指数',
  '0:399001': '深证成指',
  '0:399006': '创业板指',
  '1:000688': '科创50',
  '1:000300': '沪深300',
  '1:000016': '上证50',
  '1:000300': '沪深300',
  '1:000852': '中证1000',
  '0:399300': '沪深300',
  '1:999999': '上证指数',
  '2:899050': '北证50',
}

let nameIndexPromise = null
let nameIndexController = null

const NAME_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function nameCacheFile () {
  return path.join(DATA_DIRS.cache(), 'name-map.json')
}

function readNameCache () {
  try {
    const parsed = JSON.parse(fs.readFileSync(nameCacheFile(), 'utf8'))
    const at = Date.parse(parsed?.at)
    if (!parsed?.names || !Number.isFinite(at) || Date.now() - at > NAME_CACHE_MAX_AGE_MS) return null
    const entries = Object.entries(parsed.names)
    return entries.length ? new Map(entries) : null
  } catch {
    return null
  }
}

function writeNameCache (map) {
  try {
    ensureDataDirs()
    fs.writeFileSync(nameCacheFile(), JSON.stringify({ at: new Date().toISOString(), names: Object.fromEntries(map) }), 'utf8')
  } catch { /* the cache is best effort */ }
}

/**
 * Display-name index built from one Eastmoney snapshot.
 *
 * Cached only when the fetch actually succeeded: a timeout or failure resets the
 * cache so the next call retries, instead of pinning an empty map — or a stuck
 * promise — for the lifetime of the process (that is how one slow full-market
 * crawl used to drag every name-carrying quote call down with it).
 */
async function nameIndex () {
  if (nameIndexPromise) return await nameIndexPromise
  const controller = new AbortController()
  nameIndexController = controller
  const timer = setTimeout(() => {
    controller.abort(new BridgeError(
      'TDX_NAME_INDEX_TIMEOUT',
      `名称索引超过 ${BUDGET.nameIndexMs}ms，已取消（本次回答不带股票名称，不影响行情数值）。`,
      { retryable: true },
    ))
  }, BUDGET.nameIndexMs)
  timer.unref?.()

  const build = (async () => {
    const map = new Map()
    for (const [key, name] of Object.entries(INDEX_NAMES)) map.set(key, name)
    const { latestPerformance } = await import('../providers/eastmoney.js')
    const perf = await latestPerformance({ signal: controller.signal })
    for (const row of perf.rows) map.set(`${row.market}:${row.code}`, row.name)
    // A cancelled build leaves no trace on disk either.
    if (!controller.signal.aborted) writeNameCache(map)
    return map
  })()

  nameIndexPromise = build
  try {
    return await build
  } catch {
    nameIndexPromise = null
    const fallback = new Map(Object.entries(INDEX_NAMES))
    const cached = readNameCache()
    if (cached) {
      for (const [key, name] of cached) fallback.set(key, name)
      // A usable on-disk map is better than retrying a throttled upstream on
      // every call: keep it for this process, refresh on the next start.
      nameIndexPromise = Promise.resolve(fallback)
    }
    return fallback
  } finally {
    clearTimeout(timer)
    if (nameIndexController === controller) nameIndexController = null
  }
}

/** Drop the cached name index (used by tdx_doctor --refresh and tests). */
export function resetNameIndex () {
  nameIndexPromise = null
  try { nameIndexController?.abort() } catch { /* already settled */ }
  nameIndexController = null
}

/** Cached stock display names (`market:code` → name). Never throws. */
export async function stockNameMap () {
  try { return await nameIndex() } catch { return new Map() }
}

/**
 * Native-market snapshot: the same row shape as the Eastmoney full-market list,
 * built from the local catalog plus a batched native quote sweep.
 *
 * This is the offline fallback for `tdx_screen` when the Eastmoney endpoint is
 * unreachable. Fundamental columns stay null — callers must say so instead of
 * pretending the screen covered valuation.
 */
export async function nativeSnapshot ({ config, home, signal, includeFunds = false } = {}) {
  throwIfCancelled(signal)
  const catalog = localCatalogCached(home)
    .filter(row => !row.isIndex && (row.assetType === 'stock' || (includeFunds && row.assetType === 'fund')))
  if (!catalog.length) throw new BridgeError('TDX_CATALOG_EMPTY', '本地通达信代码表为空，无法构建全市场快照。')
  const rows = []
  const warnings = []
  let missing = 0
  for (let i = 0; i < catalog.length; i += 80) {
    throwIfCancelled(signal)
    const chunk = catalog.slice(i, i + 80).map(row => ({ market: row.market, code: row.code }))
    try {
      const quotes = await nativeQuotes(chunk, { config, home, signal })
      missing += quotes.missing?.length ?? 0
      for (const quote of quotes.quotes) {
        rows.push({
          code: quote.code,
          market: quote.market,
          name: quote.name ?? '',
          price: quote.price ?? null,
          lastClose: quote.lastClose ?? null,
          change: quote.change ?? null,
          pct: quote.pct ?? null,
          open: quote.open ?? null,
          high: quote.high ?? null,
          low: quote.low ?? null,
          volumeLots: quote.volLots ?? null,
          amount: quote.amount ?? null,
          volumeRatio: quote.volumeRatio ?? null,
          turnover: null,
          pe: null,
          pb: null,
          marketCap: null,
          floatMarketCap: null,
          industry: null,
          region: null,
          concepts: null,
          roe: null,
          revenue: null,
          netProfit: null,
          revenueYoY: null,
          profitYoY: null,
          grossMargin: null,
          eps: null,
          bps: null,
          opCashPerShare: null,
          source: 'tdx-protocol',
        })
      }
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(`原生快照批次 ${Math.floor(i / 80) + 1} 失败：${failureText(error)}`)
    }
  }
  if (missing) warnings.push(`原生快照缺少 ${missing} 只（停牌/退市），已跳过。`)
  if (!rows.length) throw new BridgeError('TDX_SNAPSHOT_EMPTY', '原生快照没有任何有效行情。')
  const names = await stockNameMap().catch(() => new Map())
  for (const row of rows) {
    if (!row.name) row.name = names.get(`${row.market}:${row.code}`) ?? ''
  }
  // The performance snapshot comes from datacenter-web (not the blocked list
  // endpoint), so ROE / revenue / growth / industry can still be attached.
  let fundamentals = false
  try {
    const { latestPerformance } = await import('../providers/eastmoney.js')
    const perf = await latestPerformance({ signal })
    const perfMap = new Map((perf.rows ?? []).map(row => [row.code, row]))
    for (const row of rows) {
      const detail = perfMap.get(row.code)
      if (!detail) continue
      row.roe = detail.roe ?? null
      row.revenue = detail.revenue ?? null
      row.netProfit = detail.netProfit ?? null
      row.revenueYoY = detail.revenueYoY ?? null
      row.profitYoY = detail.profitYoY ?? null
      row.grossMargin = detail.grossMargin ?? null
      row.eps = detail.eps ?? null
      row.bps = detail.bps ?? null
      row.opCashPerShare = detail.opCashPerShare ?? null
      row.industry = detail.industry ?? null
    }
    if (perfMap.size) {
      fundamentals = 'partial'
      warnings.push(`基本面来自东方财富财报库（${perfMap.size} 只）：ROE/营收/成长/行业可用，PE/PB/市值需个股快照接口。`)
    }
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    warnings.push(`基本面补充失败（仅行情与技术面可用）：${failureText(error)}`)
  }
  return {
    rows,
    total: catalog.length,
    complete: rows.length >= catalog.length * 0.95,
    fetchedAt: new Date().toISOString(),
    source: 'tdx-protocol',
    fundamentals,
    warnings,
  }
}

/**
 * Run a native attempt with a real budget: on timeout the internal controller is
 * aborted, so the underlying pool/socket work stops instead of running on in the
 * background after the caller already moved to the fallback.
 */
async function withNativeBudget (task, label, signal) {
  const controller = new AbortController()
  const merged = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  return await withTimeout(task(merged), BUDGET.nativeAttemptMs, {
    signal: merged,
    code: 'TDX_NATIVE_TIMEOUT',
    message: `原生${label} ${BUDGET.nativeAttemptMs}ms 未完成，已中止并切换备源。`,
    retryable: true,
    onTimeout: () => controller.abort(new BridgeError('TDX_NATIVE_TIMEOUT', `原生${label}超出预算`, { retryable: true })),
  })
}

async function attachNames (quotes) {
  let map = null
  try { map = await nameIndex() } catch { /* leave names empty */ }
  if (!map) return quotes
  return quotes.map(q => ({
    ...q,
    name: q.name || map.get(`${q.market}:${q.code}`) || INDEX_NAMES[`${q.market}:${q.code}`] || '',
  }))
}

function normalizeQuote (q) {
  const volLots = Number.isFinite(q.vol) ? q.vol : null
  const volShares = volLots === null ? null : volLots * 100
  const amount = Number.isFinite(q.amount) ? q.amount : null
  const warnings = []
  if (q.price > 0 && q.high > 0 && q.low > 0 && q.high < q.low) warnings.push('报价 high < low')
  if (q.price > 0 && q.lastClose > 0) {
    const limit = Math.abs(q.pct ?? 0)
    if (limit > 31) warnings.push(`涨跌幅异常 ${limit.toFixed(2)}%`)
  }
  if (amount && volShares && q.price && !isIndex(q.code, q.market)) {
    // Index "volume" is in a different unit, so a VWAP sanity check would cry wolf.
    const vwap = amount / volShares
    if (vwap < q.low * 0.85 || vwap > q.high * 1.15) warnings.push(`成交均价校验偏离：${vwap.toFixed(3)} vs ${q.low}-${q.high}`)
  }
  return {
    ...q,
    volLots,
    vol: volShares,
    amount,
    // A suspended stock prints price 0; a -100% "change" would be a fabrication.
    pct: q.price > 0 ? q.pct : null,
    change: q.price > 0 ? q.change : null,
    suspended: !(q.price > 0) && Boolean(q.lastClose > 0),
    // Indices have no order book; the 5-level fields would be run-together
    // numbers decoded as prices (e.g. 买一 469,339.67 for SH000001).
    bid: isIndex(q.code, q.market) ? null : (q.bid ?? null),
    bidVol: isIndex(q.code, q.market) ? null : (q.bidVol ?? null),
    ask: isIndex(q.code, q.market) ? null : (q.ask ?? null),
    askVol: isIndex(q.code, q.market) ? null : (q.askVol ?? null),
    warnings,
    source: 'tdx-protocol',
  }
}

export async function nativeQuotes (symbols, { config, home, signal } = {}) {
  throwIfCancelled(signal)
  const p = getPool(config, home)
  const out = []
  const warnings = []
  const missing = []
  const seen = new Set()
  for (let i = 0; i < symbols.length; i += 80) {
    throwIfCancelled(signal)
    const chunk = symbols.slice(i, i + 80).map(x => typeof x === 'string' ? parseSymbol(x) : x)
    try {
      const result = await p.quotes(chunk, { signal })
      // The server answers positionally and may return a *different* security
      // for a code that has no snapshot (suspended/unknown). Never let that
      // record stand in for the requested symbol: match by the request key.
      const byKey = new Map()
      for (const quote of result.quotes) byKey.set(`${quote.market}:${quote.code}`, quote)
      for (const symbol of chunk) {
        const key = `${symbol.market}:${symbol.code}`
        const quote = byKey.get(key)
        if (!quote) {
          if (!seen.has(key)) { seen.add(key); missing.push({ market: symbol.market, code: symbol.code, key }) }
          continue
        }
        out.push(normalizeQuote(quote))
      }
      if (result.orderMismatch && !missing.length) {
        warnings.push('报价返回顺序与请求不一致，已按代码重新对齐。')
      }
      if (result.incomplete) warnings.push('报价响应包含未消费尾部字节，已记录为协议警告。')
      throwIfCancelled(signal)
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(failureText(error))
      if (out.length === 0) {
        throw new BridgeError('TDX_QUOTE_FAILED', `通达信报价失败：${failureText(error)}`, {
          cause: error,
          retryable: true,
          remediation: '检查行情服务器连接；插件会自动尝试东方财富备源。',
        })
      }
    }
  }
  return { quotes: out, warnings, missing }
}

async function emQuoteFor (symbol, options) {
  try {
    const d = await stockDetail({ code: symbol.code, market: symbol.market, ...options })
    return {
      ...d,
      vol: d.volumeLots ? d.volumeLots * 100 : null,
      source: 'eastmoney',
      fallback: true,
      warnings: ['来自东方财富备源；与通达信原生行情可能存在时序差异。'],
    }
  } catch (error) {
    throw new BridgeError('EM_QUOTE_FAILED', `东方财富备源报价失败：${symbol.code}（${failureText(error)}）`, { cause: error })
  }
}

/**
 * Native-first quote path with an explicit fallback. A downgraded answer says
 * so in `source`, `degraded` and `warnings`; it never silently poses as TDX.
 */
export async function quotes (symbols, { config, home, signal, allowFallback = true, force = false } = {}) {
  const parsed = symbols.map(x => typeof x === 'string' ? parseSymbol(x) : x)
  const cacheKey = `quotes:${parsed.map(x => `${x.market}:${x.code}`).sort().join(',')}`
  const reorder = result => {
    if (!result?.quotes?.length) return result
    const byKey = new Map(result.quotes.map(q => [`${q.market}:${q.code}`, q]))
    const ordered = parsed.map(s => byKey.get(`${s.market}:${s.code}`)).filter(Boolean)
    return { ...result, quotes: ordered }
  }
  // A cancelled call returns TDX_ABORTED even when a fresh snapshot is cached:
  // it must not start any fetch, fallback or cache write.
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return reorder(hit)
  }
  try {
    const native = await withNativeBudget(signalIn => nativeQuotes(parsed, { config, home, signal: signalIn }), '行情', signal)
    const named = await attachNames(native.quotes)
    const missing = native.missing ?? []
    if (missing.length && named.length) {
      native.warnings.push(`以下代码没有原生快照（停牌/退市/代码无效），已从结果中剔除：${missing.map(item => item.key).join(', ')}`)
    }
    const result = {
      ok: true,
      quotes: named,
      missing,
      incomplete: missing.length > 0,
      source: 'tdx-protocol',
      degraded: false,
      warnings: native.warnings,
      asOf: nowIso(),
    }
    throwIfCancelled(signal)
    if (!signal?.aborted) memoryCache.set(cacheKey, result, 12_000)
    return reorder(result)
  } catch (error) {
    // Cancellation is not a source failure: report it as cancellation and never
    // fan out to the fallback with an aborted signal.
    if (signal?.aborted) throw abortFailure(signal)
    if (!allowFallback) throw error
    const rows = []
    const warnings = [`通达信原生行情不可用，已降级：${failureText(error)}`]
    for (const symbol of parsed) {
      throwIfCancelled(signal)
      try { rows.push(await emQuoteFor(symbol, { signal })) } catch (e) {
        if (signal?.aborted) throw abortFailure(signal)
        warnings.push(failureText(e))
      }
    }
    throwIfCancelled(signal)
    if (!rows.length) throw new BridgeError('QUOTE_ALL_SOURCES_FAILED', '通达信与东方财富均无法获取行情。', { cause: error })
    const result = {
      ok: true,
      quotes: rows,
      source: 'eastmoney',
      degraded: true,
      warnings,
      asOf: nowIso(),
    }
    // A fallback produced after the caller was cancelled must not be cached:
    // later retries would hit a "timeout snapshot" instead of fresh data.
    if (!signal?.aborted) memoryCache.set(cacheKey, result, 12_000)
    return reorder(result)
  }
}

function normalizeNativeBars (bars) {
  return bars.map(bar => ({
    ...bar,
    volLots: bar.vol,
    vol: Number.isFinite(bar.vol) ? bar.vol * 100 : 0,
    source: 'tdx-protocol',
  }))
}

function normalizeEmBars (bars) {
  // Eastmoney daily volume is reported in lots for A shares. Use the amount
  // and typical price to choose the correct representation when possible.
  return bars.map(bar => {
    const lots = Number.isFinite(bar.vol) ? bar.vol : null
    const shares = lots === null ? null : lots * 100
    return { ...bar, volLots: lots, vol: shares, source: 'eastmoney-adjusted' }
  })
}

/**
 * Adjust a daily series with TDX ex-rights events.
 *
 * `mode: 'qfq'` scales bars *before* each event (the latest price stays as-is);
 * `mode: 'hfq'` scales bars *from* each event onwards (the earliest price stays
 * as-is).
 *
 * Factors are derived from RAW closes once and then compounded per bar. Doing it
 * event-by-event mutated the series in place, so the `prev.close` used for the
 * next event was already adjusted — with a different scaling per mode. That made
 * the hfq/qfq ratio jump at every ex-date (≈ -2.6%..-4.1%, 15% cumulative).
 */
export function adjustBars (bars, xdxrEvents, { mode = 'qfq' } = {}) {
  const events = (xdxrEvents ?? []).filter(e => e.category === 1 && e.date).sort((a, b) => a.date - b.date)
  if (!events.length) return bars
  const raw = [...bars].sort((a, b) => a.date.localeCompare(b.date))

  // 1. factor per event, computed from raw prices only
  const steps = []
  for (const ev of events) {
    const dateStr = `${String(ev.date).slice(0, 4)}-${String(ev.date).slice(4, 6)}-${String(ev.date).slice(6, 8)}`
    const prev = [...raw].reverse().find(bar => bar.date < dateStr)
    if (!prev || !(prev.close > 0)) continue
    const cash = (ev.fenhong || 0) / 10
    const bonus = (ev.songzhuangu || 0) / 10
    const rights = (ev.peigu || 0) / 10
    const rightsPrice = ev.peigujia || 0
    const denom = 1 + bonus + rights
    if (denom <= 0) continue
    const theoretical = (prev.close - cash + rightsPrice * rights) / denom
    if (!(theoretical > 0)) continue
    steps.push({ dateStr, factor: theoretical / prev.close })
  }
  if (!steps.length) return bars

  // 2. compound per bar (O(bars × events), events are a few dozen)
  return bars.map(bar => {
    let scale = 1
    for (const step of steps) {
      const inScope = mode === 'hfq' ? bar.date >= step.dateStr : bar.date < step.dateStr
      if (!inScope) continue
      scale *= mode === 'hfq' ? 1 / step.factor : step.factor
    }
    if (scale === 1) return { ...bar }
    return {
      ...bar,
      open: round(bar.open * scale, 3),
      close: round(bar.close * scale, 3),
      high: round(bar.high * scale, 3),
      low: round(bar.low * scale, 3),
    }
  })
}

/**
 * Aggregate daily bars into weekly (ISO week) or monthly buckets.
 * `date` becomes the last trading day of the bucket, which is what charts and
 * "latest bar" logic expect.
 */
export function aggregateBars (dailyBars, category) {
  if (!Array.isArray(dailyBars) || !dailyBars.length) return []
  if (category !== KLINE.WEEK && category !== KLINE.MONTH) return dailyBars
  const bucketOf = (date) => {
    const [y, m, d] = date.split('-').map(Number)
    if (category === KLINE.MONTH) return `${y}-${String(m).padStart(2, '0')}`
    const t = new Date(Date.UTC(y, m - 1, d))
    t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3) // Thursday of the ISO week
    const weekYear = t.getUTCFullYear()
    const firstThursday = new Date(Date.UTC(weekYear, 0, 4))
    firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3)
    const week = 1 + Math.round((t - firstThursday) / (7 * 86_400_000))
    return `${weekYear}-W${String(week).padStart(2, '0')}`
  }
  const groups = new Map()
  for (const bar of dailyBars) {
    const key = bucketOf(bar.date)
    const group = groups.get(key)
    if (!group) {
      groups.set(key, {
        date: bar.date,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volLots: Number.isFinite(bar.volLots) ? bar.volLots : null,
        vol: Number.isFinite(bar.vol) ? bar.vol : 0,
        amount: Number.isFinite(bar.amount) ? bar.amount : 0,
        source: bar.source,
      })
      continue
    }
    group.date = bar.date
    group.high = Math.max(group.high, bar.high)
    group.low = Math.min(group.low, bar.low)
    group.close = bar.close
    if (Number.isFinite(bar.vol)) group.vol += bar.vol
    if (Number.isFinite(bar.amount)) group.amount += bar.amount
    if (Number.isFinite(bar.volLots)) group.volLots = (group.volLots ?? 0) + bar.volLots
  }
  return [...groups.values()]
}

/** Ex-rights events are historical facts, so ten minutes of reuse is safe. */
const XDXR_TTL_MS = 10 * 60 * 1000

/**
 * Ex-rights events for one security, cached in memory.
 *
 * Every adjusted series needs them, and they used to be re-fetched on every
 * call: an adjusted screen spent about half of its connection time (600 extra
 * round trips) re-reading the same event lists. `force` bypasses the cache, and
 * a list that arrived after the caller was cancelled is never stored.
 */
async function xdxrEvents (p, { market, code, signal, force = false }) {
  const key = `xdxr:${market}:${code}`
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(key)
    if (hit) return hit
  }
  const events = await p.xdxr({ market, code }, { signal })
  if (!signal?.aborted) memoryCache.set(key, events, XDXR_TTL_MS)
  return events
}

export async function nativeBars ({ market, code, category = KLINE.DAY, count = 320, adjust = 'none', config, home, signal, force = false } = {}) {
  throwIfCancelled(signal)
  const p = getPool(config, home)
  const requested = adjust === 'qfq' || adjust === 'hfq' ? adjust : 'none'
  const aggregate = category === KLINE.WEEK || category === KLINE.MONTH
  // Weekly/monthly series are aggregated from daily bars so that the adjustment
  // is applied *before* bucketing (the native API has no adjusted weekly feed).
  const fetchCategory = aggregate ? KLINE.DAY : category
  const periodBars = category === KLINE.WEEK ? 5 : category === KLINE.MONTH ? 21 : 1
  // hfq scales every bar after an event, so the whole history is needed for the
  // factors to be complete; otherwise the same date yields different values
  // depending on how many bars were requested.
  let remaining = requested === 'hfq'
    ? 6000
    : aggregate
      ? Math.min(6000, Math.ceil(Math.max(1, count) * periodBars) + 40)
      : Math.min(Math.max(1, count), 5000)
  const all = []
  let start = 0
  // The ex-rights list does not depend on the bars: start it first so the two
  // round trips overlap instead of the second queueing behind the first. The
  // outcome is captured (never a bare rejection) so a bars failure below can
  // never leave an unhandled rejection behind.
  const eventsTask = requested !== 'none'
    ? xdxrEvents(p, { market, code, signal, force }).then(events => ({ events }), error => ({ error }))
    : null
  while (remaining > 0) {
    throwIfCancelled(signal)
    const batch = Math.min(800, remaining)
    const result = await p.bars({ market, code, category: fetchCategory, start, count: batch, isIndex: isIndex(code, market) }, { signal })
    const bars = result.bars
    if (!bars.length) break
    all.unshift(...bars)
    if (bars.length < batch) break
    remaining -= bars.length
    start += bars.length
    if (start > 6000) break
  }
  let normalized = normalizeNativeBars(all.sort((a, b) => a.date.localeCompare(b.date)))
  const warnings = []
  let effective = 'none'
  let adjustFailed = false
  if (eventsTask) {
    const outcome = await eventsTask
    if (outcome.error) {
      if (signal?.aborted) throw abortFailure(signal)
      adjustFailed = true
      warnings.push(`通达信除权事件获取失败，已返回未复权数据（adjust 实际为 none）：${failureText(outcome.error)}`)
    } else {
      normalized = adjustBars(normalized, outcome.events, { mode: requested })
      normalized.forEach(bar => { bar.source = `tdx-protocol-${requested}` })
      effective = requested
    }
  }
  normalized = aggregate ? aggregateBars(normalized, category) : normalized
  normalized = normalized.slice(-Math.max(1, count))
  throwIfCancelled(signal)
  return {
    bars: normalized,
    warnings,
    source: 'tdx-protocol',
    adjust: effective,
    adjustRequested: requested,
    adjustFailed,
    degraded: adjustFailed,
  }
}

function mergeLocalAndNative (local, native, { maxBars }) {
  const merged = mergeBars(native, local)
  return merged.slice(-Math.max(1, maxBars))
}

export async function bars (symbol, {
  config, home, count = 320, category = KLINE.DAY, adjust = 'none', includeLocal = true, fallback = true, signal, force = false,
} = {}) {
  const { code, market } = typeof symbol === 'string' ? parseSymbol(symbol) : symbol
  // `count <= 0` used to hit `slice(-0)` and return the whole series.
  const requestedCount = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.floor(Number(count)) : 320
  const cacheKey = `bars:${market}:${code}:${category}:${requestedCount}:${adjust}:${includeLocal}`
  // A cancelled call returns TDX_ABORTED even on a cache hit: no fetch, no
  // fallback, no cache write.
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const warnings = []
  let native = null
  let local = null
  let source = 'tdx-protocol'
  let effectiveAdjust = 'none'
  let adjustFailed = false
  try {
    native = await withNativeBudget(
      signalIn => nativeBars({ market, code, category, count: Math.min(5000, requestedCount), adjust, config, home, signal: signalIn, force }),
      ' K 线',
      signal,
    )
    warnings.push(...native.warnings)
    effectiveAdjust = native.adjust ?? 'none'
    adjustFailed = Boolean(native.adjustFailed)
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    warnings.push(`通达信 K 线失败：${failureText(error)}`)
    if (!fallback) throw error
  }
  let bars = native?.bars ?? []
  if (includeLocal && category === KLINE.DAY && effectiveAdjust === 'none') {
    try {
      local = readLocalDaily(home, { market, code })
      if (local.bars.length) {
        bars = mergeLocalAndNative(local.bars, bars, { maxBars: Math.max(requestedCount, 5000) })
        if (!native?.bars.length) source = 'tdx-local'
        if (!native?.bars.length && local.lastDate) warnings.push(`本地通达信日线截止 ${local.lastDate}，已尝试用东方财富补齐当前行情。`)
      }
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(`本地日线读取失败：${failureText(error)}`)
    }
  }
  const lastLocalDate = local?.lastDate ?? null
  const nativeLast = native?.bars?.length ? native.bars.at(-1).date : null
  const needsRemoteFill = (!nativeLast || dataAgeDays(nativeLast) > 5)
  // Minute/week/month series are never "filled" from the Eastmoney daily feed:
  // mixing periods would silently change the meaning of every bar.
  if (fallback && needsRemoteFill && category === KLINE.DAY) {
    try {
      const em = await emKline({
        code, market, limit: Math.max(requestedCount, 420),
        adjust: adjust === 'qfq' ? 'qfq' : adjust === 'hfq' ? 'hfq' : 'none',
        signal,
      })
      const emBars = normalizeEmBars(em.bars)
      if (!nativeLast) {
        // No native bars: use adjusted EM alone; for raw mode keep long local history.
        bars = adjust === 'none' && bars.length
          ? mergeBars(emBars, bars).slice(-Math.max(requestedCount, 5000))
          : emBars
        source = adjust === 'none' && lastLocalDate ? 'eastmoney+tdx-local' : 'eastmoney'
        warnings.push('通达信原生 K 线不可用，已用东方财富补齐当前行情。')
      } else {
        bars = mergeBars(emBars, bars).slice(-Math.max(requestedCount, 5000))
        source = 'tdx-protocol+eastmoney'
        warnings.push(`通达信原生 K 线最后日期为 ${nativeLast}，已用东方财富补齐较新交易日。`)
      }
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(`东方财富 K 线补洞失败：${failureText(error)}`)
      if (!bars.length) throw new BridgeError('KLINE_ALL_SOURCES_FAILED', `所有 K 线源均不可用：${code}`, { details: { warnings } })
    }
  }
  if (!bars.length) {
    throw new BridgeError('KLINE_EMPTY', `没有可用的 K 线数据：${code}`)
  }
  bars = bars.slice(-requestedCount)
  for (let i = 0; i < bars.length; i++) {
    const prev = i > 0 ? bars[i - 1].close : null
    if (Number.isFinite(prev) && prev > 0) {
      bars[i].change = round(bars[i].close - prev, 3)
      bars[i].pct = round((bars[i].close / prev - 1) * 100, 3)
    }
  }
  const last = bars.at(-1)
  if (!isLikelyFresh(last.date, 5)) warnings.push(`最后一根 K 线为 ${last.date}，可能不是最新交易日。`)
  // A month/week bar covering the current, incomplete period is not a finished
  // bar; say so instead of letting it look like a completed candle.
  if (category !== KLINE.DAY) {
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
    const lastMonth = String(last.date).slice(0, 7)
    if (today.startsWith(lastMonth) && category === KLINE.MONTH) {
      warnings.push(`当月（${lastMonth}）K 线尚未收盘，最后一根为进行中的月线。`)
    } else if (category === KLINE.WEEK && Math.abs(Date.parse(today) - Date.parse(last.date)) < 7 * 86_400_000) {
      warnings.push(`最后一根周线覆盖当前未结束的周（截止 ${last.date}）。`)
    }
  }
  const result = {
    ok: true,
    code,
    market,
    category,
    adjust: effectiveAdjust,
    adjustRequested: adjust,
    adjustFailed,
    bars,
    lastDate: last.date,
    lastClose: last.close,
    source,
    degraded: source !== 'tdx-protocol' || adjustFailed,
    warnings,
    asOf: nowIso(),
  }
  throwIfCancelled(signal)
  if (!signal?.aborted) memoryCache.set(cacheKey, result, 5 * 60 * 1000)
  return result
}

export async function latestTradingDates ({ config, home, days = 12 } = {}) {
  const p = getPool(config, home)
  try {
    const r = await p.bars({ market: 1, code: '000001', category: KLINE.DAY, start: 0, count: Math.max(12, Math.min(800, days)), isIndex: true })
    return { dates: r.bars.map(b => b.date), source: 'tdx-protocol', asOf: nowIso() }
  } catch {
    const b = await bars({ code: '000001', market: 1, count: days, category: KLINE.DAY, includeLocal: true, config, home })
    return { dates: b.bars.map(x => x.date), source: b.source, asOf: nowIso() }
  }
}

export async function tradingDateStatus ({ config, home } = {}) {
  try {
    const dates = await latestTradingDates({ config, home, days: 30 })
    const last = dates.dates.at(-1) ?? null
    const ageDays = dataAgeDays(last)
    return {
      lastTradingDate: last,
      ageDays,
      recentDates: dates.dates.slice(-10),
      fresh: last ? ageDays <= 5 : false,
      source: dates.source,
    }
  } catch (error) {
    return { lastTradingDate: null, ageDays: null, recentDates: [], fresh: false, error: failureText(error) }
  }
}

export async function nativeFinance ({ market, code, config, home, signal } = {}) {
  throwIfCancelled(signal)
  const p = getPool(config, home)
  return await p.finance({ market, code }, { signal })
}

export async function nativeF10 (symbol, { config, home, maxChars = 18000, section = null, signal } = {}) {
  throwIfCancelled(signal)
  const { code, market } = typeof symbol === 'string' ? parseSymbol(symbol) : symbol
  const p = getPool(config, home)
  const categories = await p.companyCategories({ market, code }, { signal })
  if (!categories.length) {
    throw new BridgeError('TDX_F10_EMPTY', `通达信 F10 目录为空：${code}`)
  }
  let picked = categories
  if (section) {
    const hit = categories.find(c => c.name.includes(section) || c.filename.includes(section))
    if (!hit) {
      throw new BridgeError('TDX_F10_SECTION_NOT_FOUND', `未找到 F10 栏目：${section}`, { details: { available: categories.map(c => c.name) } })
    }
    picked = [hit]
  }
  const limitChars = Math.max(200, Math.min(60_000, Number(maxChars) || 18_000))
  const gbkBytes = (text) => {
    let bytes = 0
    for (const ch of text) bytes += ch.codePointAt(0) <= 0x7f ? 1 : 2
    return bytes
  }
  const texts = []
  for (const cat of picked.slice(0, section ? 1 : 4)) {
    let offset = cat.start
    let remainingBytes = cat.length
    let collected = ''
    let truncated = false
    while (remainingBytes > 0 && collected.length < limitChars) {
      // `length` is a byte count on the wire; progress must be tracked in bytes
      // too. Comparing decoded char counts with byte counts is what made every
      // section stop after the first chunk.
      const length = Math.min(8000, remainingBytes)
      let text = await p.companyContent({ market, code, filename: cat.filename, offset, length }, { signal })
      if (!text) break
      let consumed = gbkBytes(text)
      // A chunk can end inside a two-byte character: drop the replacement char
      // and resume one byte earlier so the character is decoded next round.
      if (text.endsWith('\uFFFD')) {
        text = text.slice(0, -1)
        consumed = Math.max(1, consumed - 1)
      }
      if (!text) break
      collected += text
      offset += consumed
      remainingBytes -= consumed
    }
    if (collected.length > limitChars) {
      truncated = true
      collected = collected.slice(0, limitChars)
    } else if (remainingBytes > 0 && collected.length >= limitChars) {
      truncated = true
    }
    // Never cut a surrogate pair in half (the old code produced a lone "�").
    if (truncated && /[\uD800-\uDBFF]$/.test(collected)) collected = collected.slice(0, -1)
    texts.push({
      name: cat.name,
      filename: cat.filename,
      chars: collected.length,
      truncated,
      text: truncated ? `${collected}\n\n…（已截断：本节仅返回前 ${collected.length} 字符，可提高 maxChars 或指定 section 查看全文）` : collected,
    })
  }
  return { code, market, categories, sections: texts, asOf: nowIso(), source: 'tdx-f10' }
}

function hasFinanceValues (row) {
  if (!row) return false
  const fields = ['zhuyingshouru', 'jinglirun', 'zongzichan', 'jingzichan', 'jingyingxianjinliu', 'meigujingzichan']
  return fields.some(key => Number(row[key]) > 0)
}

const REPORT_LABELS = { performance: '业绩表', balance: '资产负债表', income: '利润表', cashflow: '现金流量表' }

export async function finance (symbol, { config, home, includeStatements = true, limit = 6, signal, force = false } = {}) {
  const { code, market } = typeof symbol === 'string' ? parseSymbol(symbol) : symbol
  if (isIndex(code, market)) {
    throw new BridgeError('TDX_INDEX_NO_FINANCE', `指数没有财务报表：${code}`, {
      remediation: '改为查询具体成分股；指数行情用 tdx_market / tdx_quote，指数走势用 tdx_kline。',
    })
  }
  if (!isAShareCodeShared(code, market)) {
    // 999999 used to return ok:true with empty statements.
    throw new BridgeError('INVALID_CODE', `${code} 不是 A 股代码，没有财务报表。`, {
      remediation: '使用 6 位 A 股代码，例如 600000、000001、300750、920001；指数与基金请用 tdx_quote / tdx_kline。',
      details: { code, market },
    })
  }
  const cacheKey = `finance:${market}:${code}:${limit}:${includeStatements}`
  // A cancelled call returns TDX_ABORTED even on a cache hit: no fetch, no
  // fallback, no cache write.
  throwIfCancelled(signal)
  if (!force) {
    const hit = memoryCache.get(cacheKey)
    if (hit) return hit
  }
  const warnings = []
  let native = null
  try {
    native = await nativeFinance({ market, code, config, home, signal })
    if (!hasFinanceValues(native)) {
      native = null
      warnings.push('通达信财务返回全 0（无财务报表），已按缺失处理，不使用零值参与比率和交叉核对。')
    }
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    warnings.push(`通达信财务失败：${failureText(error)}`)
  }
  let em = null
  let emError = null
  try {
    // `statements:false` now skips the three statement requests altogether.
    em = await emFinancials({ code, market, limit, signal, force, includeStatements })
    warnings.push(...(em.warnings ?? []))
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    emError = failureText(error)
    warnings.push(`东方财富财报失败：${emError}`)
  }
  let xq = null
  let xqQuote = null
  if (includeStatements) {
    try {
      const { xueqiuFinance, xueqiuQuote } = await import('../providers/xueqiu.js')
      xq = await xueqiuFinance(code, { market, count: Math.min(limit, 5), signal, force })
      xqQuote = await xueqiuQuote(code, { market, signal, force }).catch(error => {
        if (signal?.aborted) throw abortFailure(signal)
        warnings.push(`雪球行情补充失败：${failureText(error)}`)
        return null
      })
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(`雪球财务失败：${failureText(error)}`)
    }
  }
  const checks = []
  if (native && em?.latest) {
    const nRev = native.zhuyingshouru
    const eRev = em.latest.revenue
    const nProf = native.jinglirun
    const eProf = em.latest.netProfit
    // 3% was too loose: a 1.73% difference (and different calibers) still read
    // as "一致". Require 1%, and always publish the delta.
    const within = (a, b, tolerance = 0.01) => {
      if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null
      return Math.abs(a / b - 1) <= tolerance
    }
    const diffPct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? round((a / b - 1) * 100, 2) : null)
    const revOk = within(nRev, eRev)
    const profOk = within(nProf, eProf)
    checks.push({ name: 'native_vs_eastmoney_revenue', ok: revOk, native: nRev, eastmoney: eRev, diffPct: diffPct(nRev, eRev) })
    checks.push({ name: 'native_vs_eastmoney_net_profit', ok: profOk, native: nProf, eastmoney: eProf, diffPct: diffPct(nProf, eProf) })
    if (revOk === false) warnings.push(`通达信快照收入（口径不可判定）与东方财富营业总收入相差 ${diffPct(nRev, eRev)}%，已超过 1% 容差，请核对报告期与口径。`)
    if (profOk === false) warnings.push(`通达信快照利润（口径不可判定）与东方财富归母净利润相差 ${diffPct(nProf, eProf)}%，已超过 1% 容差，请核对报告期与口径。`)
  }
  // `em` is non-null even when every report came back empty, so "em exists"
  // never meant "the statements are there". Degradation follows the reports.
  const requested = includeStatements ? ['performance', 'balance', 'income', 'cashflow'] : ['performance']
  const failed = em ? requested.filter(key => (em.failed ?? []).includes(key)) : [...requested]
  const emUsable = Boolean(em) && failed.length < requested.length
  const left = [native ? '通达信原生财务摘要' : null, xq ? '雪球财务指标' : null].filter(Boolean).join('与') || '降级数据'
  if (!em || failed.length === requested.length) {
    warnings.push(includeStatements
      ? `东方财富四张报表（业绩表/资产负债表/利润表/现金流量表）全部获取失败${emError ? `：${emError}` : ''}；缺少详细报表，当前仅有${left}。`
      : `东方财富业绩表获取失败${emError ? `：${emError}` : ''}；缺少业绩序列，当前仅有${left}。`)
  } else if (failed.length) {
    warnings.push(`东方财富报表部分缺失：${failed.map(key => REPORT_LABELS[key] ?? key).join('、')}；其余报表可用，但相关指标为空。`)
  }
  if (!native && !emUsable && !xq) {
    throw new BridgeError('FINANCE_ALL_SOURCES_FAILED', `财务数据不可用：${code}`, { details: { warnings } })
  }
  const result = {
    ok: true, code, market,
    native,
    eastmoney: em,
    xueqiu: xq,
    xueqiuQuote: xqQuote,
    latest: em?.latest ?? (native ? {
      reportDate: native.updatedDate ? String(native.updatedDate).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null,
      revenue: native.zhuyingshouru,
      netProfit: native.jinglirun,
      bps: native.meigujingzichan,
      roe: null,
      industry: null,
    } : null),
    checks,
    // Which Eastmoney reports were requested and which are missing.
    reports: { requested, failed },
    warnings,
    source: [native ? 'tdx' : null, emUsable ? 'em' : null, xq ? 'xq' : null].filter(Boolean).join('+') || 'tdx',
    // Any missing report is a degradation: four failed statements can never read
    // as a healthy result just because the native snapshot and Xueqiu answered.
    degraded: !native || failed.length > 0,
    asOf: nowIso(),
  }
  throwIfCancelled(signal)
  if (!signal?.aborted) memoryCache.set(cacheKey, result, 10 * 60 * 1000)
  return result
}

function isAShareCode (code, market) {
  return isAShareCodeShared(code, market)
}

let breadthCache = { at: 0, value: null }

export async function nativeBreadth ({ config, home, signal, force = false } = {}) {
  throwIfCancelled(signal)
  if (!force && breadthCache.value && Date.now() - breadthCache.at < 60_000) return breadthCache.value
  const { localCatalogCached } = await import('./local.js')
  const catalog = localCatalogCached(home).filter(r => !r.isIndex && isAShareCode(r.code, r.market))
  const symbols = catalog.map(r => ({ code: r.code, market: r.market }))
  if (!symbols.length) throw new BridgeError('TDX_CATALOG_EMPTY', '本地没有可用的 A 股代码表。')
  const p = getPool(config, home)
  const chunks = []
  for (let i = 0; i < symbols.length; i += 80) chunks.push(symbols.slice(i, i + 80))
  const warnings = []
  const quotes = []
  let cursor = 0
  const workers = Array.from({ length: Math.min(chunks.length, Math.max(1, config?.screenConcurrency ?? 4)) }, async () => {
    while (true) {
      throwIfCancelled(signal)
      const index = cursor++
      if (index >= chunks.length) return
      const chunk = chunks[index]
      try {
        const result = await p.quotes(chunk, { signal })
        quotes.push(...result.quotes.map(normalizeQuote))
      } catch (error) {
        if (signal?.aborted) throw abortFailure(signal)
        warnings.push(`宽表报价批次 ${index + 1}/${chunks.length} 失败：${failureText(error)}`)
      }
    }
  })
  await Promise.all(workers)
  const valid = quotes.filter(q => q.price > 0 && Number.isFinite(q.pct))
  // ST runs on a 5% main-board band and the BSE on 30%: a single 9.7/19.5/29.5
  // threshold would misclassify both. Names come from the cached snapshot.
  const nameMap = await stockNameMap().catch(() => new Map())
  const nameOf = quote => nameMap.get(`${quote.market}:${quote.code}`) ?? ''
  const up = valid.filter(q => q.pct > 0).length
  const down = valid.filter(q => q.pct < 0).length
  const flat = valid.length - up - down
  const limitUp = valid.filter(q => isLimitHit(q.pct, q.code, q.market, nameOf(q), 'up')).length
  const limitDown = valid.filter(q => isLimitHit(q.pct, q.code, q.market, nameOf(q), 'down')).length
  const totalAmount = valid.reduce((a, q) => a + (q.amount || 0), 0)
  const sorted = valid.map(q => q.pct).sort((a, b) => a - b)
  const value = {
    asOf: nowIso(),
    source: 'tdx-protocol',
    universe: valid.length,
    up, down, flat, limitUp, limitDown,
    medianPct: sorted.length ? round(sorted[Math.floor(sorted.length / 2)], 2) : null,
    totalAmount,
    topIndustries: [],
    bottomIndustries: [],
    warnings: [
      ...(symbols.length < 5800 ? [`本地通达信日线代码表覆盖 ${symbols.length} 只，可能缺少本地日线最后日期之后新上市的证券；全市场选股请使用 tdx_screen（东方财富全量快照）。`] : []),
      ...[...new Set(warnings)].slice(0, 20),
    ],
    requested: symbols.length,
    chunks: chunks.length,
  }
  // Industry ranking without the (often blocked) Eastmoney list endpoint: group
  // the native quote sweep by the industry names from the cached performance
  // snapshot. Count and average change stay native, so nothing is fabricated.
  try {
    const { latestPerformance } = await import('../providers/eastmoney.js')
    const perf = await latestPerformance({ signal })
    const industryOf = new Map((perf.rows ?? []).map(row => [row.code, row.industry]))
    const groups = new Map()
    for (const quote of valid) {
      const industry = industryOf.get(quote.code)
      if (!industry) continue
      const bucket = groups.get(industry) ?? { name: industry, count: 0, sum: 0, amount: 0 }
      bucket.count += 1
      bucket.sum += quote.pct
      bucket.amount += quote.amount || 0
      groups.set(industry, bucket)
    }
    const ranked = [...groups.values()]
      .filter(item => item.count > 0)
      .map(item => ({ name: item.name, count: item.count, avgPct: round(item.sum / item.count, 2), amount: item.amount, marketCap: null }))
      .sort((a, b) => b.avgPct - a.avgPct)
    value.industries = {
      source: 'tdx-native',
      top: ranked.slice(0, 10),
      bottom: ranked.slice(-10).reverse(),
    }
  } catch { /* industry aggregation is enrichment, never a hard dependency */ }
  // A breadth table built after cancellation must not be served for the next minute.
  if (!signal?.aborted) breadthCache = { at: Date.now(), value }
  return value
}

export async function indices ({ config, home, signal } = {}) {  const items = [
    { code: '000001', market: 1, name: '上证指数' },
    { code: '399001', market: 0, name: '深证成指' },
    { code: '399006', market: 0, name: '创业板指' },
    { code: '000688', market: 1, name: '科创50' },
    { code: '000300', market: 1, name: '沪深300' },
    { code: '899050', market: 2, name: '北证50' },
  ]
  const q = await quotes(items, { config, home, signal, allowFallback: true })
  return q.quotes.map(row => ({ ...row, displayName: items.find(i => i.code === row.code && i.market === row.market)?.name ?? row.code }))
}

export async function marketOverview ({ config, home, signal, force = false } = {}) {
  throwIfCancelled(signal)
  const warnings = []
  let data = null
  let overviewSource = null
  try {
    data = await nativeBreadth({ config, home, signal, force })
    overviewSource = 'tdx-protocol'
    warnings.push(...(data.warnings ?? []))
    try {
      const { industryRanking } = await import('../providers/eastmoney.js')
      const ranking = await industryRanking({ signal })
      data = { ...data, topIndustries: ranking.top, bottomIndustries: ranking.bottom }
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(`东方财富行业排行不可用（${error.code ?? failureText(error)}），已改用本地行情聚合。`)
      if (data.industries) {
        data = { ...data, topIndustries: data.industries.top, bottomIndustries: data.industries.bottom, industrySource: 'tdx-native' }
      }
    }
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    warnings.push(`原生全市场统计失败，降级东方财富：${failureText(error)}`)
  }
  if (!data) {
    const { marketOverview: emOverview } = await import('../providers/eastmoney.js')
    try {
      const em = await emOverview({ signal, force })
      data = em
      overviewSource = 'eastmoney'
      warnings.push(...(em.warnings ?? []))
    } catch (error) {
      if (signal?.aborted) throw abortFailure(signal)
      warnings.push(`东方财富全市场统计失败：${failureText(error)}`)
    }
  }
  let indexRows = []
  try {
    indexRows = await indices({ config, home, signal })
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    warnings.push(`指数行情失败：${failureText(error)}`)
  }
  if (!data) {
    throw new BridgeError('MARKET_OVERVIEW_FAILED', '没有可用的全市场统计数据。', { details: { warnings } })
  }
  return {
    ok: Boolean(data || indexRows.length),
    indices: indexRows,
    breadth: data,
    warnings: [...new Set(warnings)],
    asOf: nowIso(),
    source: overviewSource ?? 'tdx',
  }
}

export async function search (query, { config, home, limit = 12, signal } = {}) {
  throwIfCancelled(signal)
  const { searchSecurities } = await import('../providers/eastmoney.js')
  try {
    const rows = await searchSecurities(query, { limit, signal })
    if (rows.length) return { rows, source: 'eastmoney-suggest', warnings: [] }
  } catch (error) {
    if (signal?.aborted) throw abortFailure(signal)
    // fall through to local exact-code lookup
  }
  const { localCatalogCached } = await import('./local.js')
  const catalog = localCatalogCached(home)
  const q = String(query).toLowerCase()
  const rows = catalog.filter(r => r.code.includes(q)).slice(0, limit).map(r => ({ ...r, name: '', securityType: r.assetType }))
  return { rows, source: 'tdx-local', warnings: rows.length ? ['仅按本地代码匹配，未取得名称。'] : [] }
}

export async function coverage ({ home } = {}) {
  const { localMarketCoverage } = await import('./local.js')
  return { markets: localMarketCoverage(home), asOf: nowIso() }
}

export async function allStocks ({ config, home, signal, force = false } = {}) {
  throwIfCancelled(signal)
  const { allASnapshot: emSnapshot } = await import('../providers/eastmoney.js')
  const snapshot = await emSnapshot({ force, signal })
  return snapshot
}

export { KLINE }
