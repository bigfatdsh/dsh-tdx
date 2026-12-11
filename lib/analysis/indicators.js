import { mean, num, pctChange, round } from '../core/util.js'

export function sma (values, period) {
  const out = new Array(values.length).fill(null)
  if (!(period > 0)) return out
  // A rolling sum breaks permanently once a null enters the window (the old
  // implementation reset `sum` but kept subtracting), so recompute per window.
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0
    let ok = true
    for (let j = i - period + 1; j <= i; j++) {
      const v = num(values[j])
      if (v === null) { ok = false; break }
      sum += v
    }
    if (ok) out[i] = sum / period
  }
  return out
}

/**
 * EMA seeded with the SMA of the first `period` values (the standard
 * Wilder/TA-Lib style initialisation) instead of the first close.
 *
 * Seeding on the first close made every EMA-derived number depend on where the
 * caller's window happened to start: RSI14 read 48.18 on 60 bars and 48.36 on
 * 120 bars for the same stock and date. An SMA seed converges far faster, and
 * combined with the fixed indicator window used by the tools it removes the
 * drift that made identically-named metrics disagree across calls.
 */
export function ema (values, period) {
  const out = new Array(values.length).fill(null)
  if (!values.length || period <= 0) return out
  const k = 2 / (period + 1)
  let prev = null
  let seedSum = 0
  let seedCount = 0
  for (let i = 0; i < values.length; i++) {
    const v = num(values[i])
    if (v === null) { out[i] = prev; continue }
    if (prev === null) {
      seedSum += v
      seedCount += 1
      if (seedCount < period) { out[i] = null; continue }
      prev = seedSum / period
      out[i] = prev
      continue
    }
    prev = v * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

export function stdev (values, period) {
  const out = new Array(values.length).fill(null)
  for (let i = period - 1; i < values.length; i++) {
    const slice = values.slice(i - period + 1, i + 1).filter(Number.isFinite)
    if (slice.length < period) continue
    const m = mean(slice)
    const variance = slice.reduce((sum, v) => sum + (v - m) ** 2, 0) / period
    out[i] = Math.sqrt(variance)
  }
  return out
}

export function macd (closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast)
  const es = ema(closes, slow)
  const dif = closes.map((_, i) => ef[i] === null || es[i] === null ? null : ef[i] - es[i])
  // Feeding zeros for the leading nulls seeded DEA at 0 and biased the first
  // ~14 MACD values; ema() already carries nulls forward.
  const dea = ema(dif, signal)
  const hist = dif.map((v, i) => v === null || dea[i] === null ? null : (v - dea[i]) * 2)
  return { dif, dea, hist }
}

/** RSI with the flat-series case: no gains AND no losses means neutral 50. */
function rsiValue (avgGain, avgLoss) {
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100
  if (avgGain === 0) return 0
  return 100 - 100 / (1 + avgGain / avgLoss)
}

export function rsi (closes, period = 14) {
  const out = new Array(closes.length).fill(null)
  if (closes.length <= period) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1]
    if (diff >= 0) gain += diff
    else loss -= diff
  }
  let avgGain = gain / period
  let avgLoss = loss / period
  out[period] = rsiValue(avgGain, avgLoss)
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1]
    const g = diff > 0 ? diff : 0
    const l = diff < 0 ? -diff : 0
    avgGain = (avgGain * (period - 1) + g) / period
    avgLoss = (avgLoss * (period - 1) + l) / period
    out[i] = rsiValue(avgGain, avgLoss)
  }
  return out
}

export function kdj (highs, lows, closes, n = 9, m1 = 3, m2 = 3) {
  const k = new Array(closes.length).fill(null)
  const d = new Array(closes.length).fill(null)
  const j = new Array(closes.length).fill(null)
  let prevK = 50
  let prevD = 50
  for (let i = 0; i < closes.length; i++) {
    if (i < n - 1) continue
    // Math.max over a window containing null coerces it to 0 and produces a
    // spurious spike; skip the bar instead.
    const windowHighs = highs.slice(i - n + 1, i + 1).map(num)
    const windowLows = lows.slice(i - n + 1, i + 1).map(num)
    const close = num(closes[i])
    if (close === null || windowHighs.some(v => v === null) || windowLows.some(v => v === null)) continue
    const hh = Math.max(...windowHighs)
    const ll = Math.min(...windowLows)
    const rsv = hh === ll ? 50 : ((close - ll) / (hh - ll)) * 100
    const curK = (m1 - 1) / m1 * prevK + (1 / m1) * rsv
    const curD = (m2 - 1) / m2 * prevD + (1 / m2) * curK
    k[i] = curK
    d[i] = curD
    j[i] = 3 * curK - 2 * curD
    prevK = curK
    prevD = curD
  }
  return { k, d, j }
}

export function boll (closes, period = 20, mult = 2) {
  const mid = sma(closes, period)
  const sd = stdev(closes, period)
  const upper = mid.map((m, i) => m === null || sd[i] === null ? null : m + mult * sd[i])
  const lower = mid.map((m, i) => m === null || sd[i] === null ? null : m - mult * sd[i])
  return { mid, upper, lower }
}

export function trueRanges (highs, lows, closes) {
  const out = []
  for (let i = 0; i < closes.length; i++) {
    if (i === 0) { out.push(highs[i] - lows[i]); continue }
    out.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])))
  }
  return out
}

export function atr (highs, lows, closes, period = 14) {
  const tr = trueRanges(highs, lows, closes)
  const out = new Array(closes.length).fill(null)
  if (closes.length < period) return out
  let prev = mean(tr.slice(0, period))
  out[period - 1] = prev
  for (let i = period; i < closes.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period
    out[i] = prev
  }
  return out
}

/**
 * Wilder smoothing of a raw series whose first meaningful value is at index 1
 * (the directional movement of bar 0 has no predecessor).
 *
 * The seed is the SUM of the first `period` values, so `sum / period` is the
 * RMA of the same shape the ATR uses; every later step is
 * `prev - prev / period + x`. Returns the smoothed sums, null before the seed.
 */
function wilderSum (values, period) {
  const out = new Array(values.length).fill(null)
  if (values.length <= period) return out
  let sum = 0
  for (let i = 1; i <= period; i++) sum += values[i]
  out[period] = sum
  for (let i = period + 1; i < values.length; i++) {
    sum = sum - sum / period + values[i]
    out[i] = sum
  }
  return out
}

/**
 * ADX(14) with +DI / -DI, all on Wilder's smoothing.
 *
 * +DM, -DM and the true range must share one smoothing: averaging the raw
 * ±DM over a finite 14-bar window and dividing it by the infinite-memory
 * Wilder ATR mixed two impulse responses, so the DI values matched no known
 * definition (000725 read ADX 37.49 against a Wilder 24.62). Here the
 * numerator is the Wilder-smoothed ±DM, the denominator is the same Wilder
 * ATR that `atr()` returns, and ADX is the Wilder RMA of DX seeded with the
 * mean of the first `period` DX values.
 */
export function adx (highs, lows, closes, period = 14) {
  const plusDM = new Array(closes.length).fill(0)
  const minusDM = new Array(closes.length).fill(0)
  for (let i = 1; i < closes.length; i++) {
    const up = highs[i] - highs[i - 1]
    const down = lows[i - 1] - lows[i]
    plusDM[i] = up > down && up > 0 ? up : 0
    minusDM[i] = down > up && down > 0 ? down : 0
  }
  const atrArr = atr(highs, lows, closes, period)
  const plusSmooth = wilderSum(plusDM, period)
  const minusSmooth = wilderSum(minusDM, period)
  const plusDI = new Array(closes.length).fill(null)
  const minusDI = new Array(closes.length).fill(null)
  const dx = new Array(closes.length).fill(null)
  for (let i = period; i < closes.length; i++) {
    // A zero ATR (14 identical bars) would divide by zero; leave the bar empty
    // instead of emitting Infinity, which the tool layer cannot serialise.
    if (!atrArr[i] || plusSmooth[i] === null || minusSmooth[i] === null) continue
    const p = plusSmooth[i] / period / atrArr[i] * 100
    const m = minusSmooth[i] / period / atrArr[i] * 100
    plusDI[i] = p
    minusDI[i] = m
    dx[i] = p + m === 0 ? 0 : Math.abs(p - m) / (p + m) * 100
  }
  const adxArr = new Array(closes.length).fill(null)
  let prevAdx = null
  for (let i = 0; i < closes.length; i++) {
    if (dx[i] === null) continue
    if (prevAdx === null) {
      const start = dx.slice(Math.max(0, i - period + 1), i + 1).filter(Number.isFinite)
      if (start.length === period) { prevAdx = mean(start); adxArr[i] = prevAdx }
    } else {
      prevAdx = (prevAdx * (period - 1) + dx[i]) / period
      adxArr[i] = prevAdx
    }
  }
  return { adx: adxArr, plusDI, minusDI }
}

export function obv (closes, volumes) {
  const out = new Array(closes.length).fill(0)
  for (let i = 1; i < closes.length; i++) {
    out[i] = out[i - 1] + (closes[i] > closes[i - 1] ? volumes[i] : closes[i] < closes[i - 1] ? -volumes[i] : 0)
  }
  return out
}

export function mfi (highs, lows, closes, volumes, period = 14) {
  const typical = closes.map((c, i) => (c + highs[i] + lows[i]) / 3)
  const pos = new Array(closes.length).fill(0)
  const neg = new Array(closes.length).fill(0)
  for (let i = 1; i < closes.length; i++) {
    const flow = typical[i] * volumes[i]
    if (typical[i] > typical[i - 1]) pos[i] = flow
    else if (typical[i] < typical[i - 1]) neg[i] = flow
  }
  const out = new Array(closes.length).fill(null)
  for (let i = period; i < closes.length; i++) {
    const p = pos.slice(i - period + 1, i + 1).reduce((a, b) => a + b, 0)
    const n = neg.slice(i - period + 1, i + 1).reduce((a, b) => a + b, 0)
    out[i] = n === 0 ? 100 : 100 - 100 / (1 + p / n)
  }
  return out
}

export function slopePercent (values, lookback = 20) {
  const xs = []
  const ys = []
  for (let i = Math.max(0, values.length - lookback); i < values.length; i++) {
    if (Number.isFinite(values[i])) { xs.push(i); ys.push(values[i]) }
  }
  if (xs.length < 3) return null
  const mx = mean(xs)
  const my = mean(ys)
  const denom = xs.reduce((sum, x) => sum + (x - mx) ** 2, 0)
  if (!denom) return null
  const slope = xs.reduce((sum, x, i) => sum + (x - mx) * (ys[i] - my), 0) / denom
  return my ? round((slope / my) * 100, 3) : null
}

/**
 * Peak-to-trough drawdown over a FIXED lookback (default 252 closes ≈ 1 year).
 *
 * The previous implementation walked the whole array, so the same stock
 * reported -28.61% with 420 bars and -26.05% with 260 bars — a metric whose
 * value depends on the caller's window cannot be compared across tools.
 * `complete` tells the caller whether a full window was available.
 */
export function maxDrawdownStats (values, { window = 252 } = {}) {
  const source = values.length > window ? values.slice(-window) : values
  let peak = -Infinity
  let max = 0
  for (const v of source) {
    if (!Number.isFinite(v)) continue
    if (v > peak) peak = v
    if (peak > 0) max = Math.min(max, (v / peak - 1) * 100)
  }
  return { pct: round(max, 2), window: source.length, complete: values.length >= window }
}

export function maxDrawdown (values, options) {
  return maxDrawdownStats(values, options).pct
}

/**
 * Annualised volatility over a FIXED lookback (default 60 returns).
 * Using the whole array made the same stock report 23.67% / 22.18% / 20.88%
 * depending on how many bars the caller happened to request.
 */
export function volatility (closes, { window = 60, annualize = true } = {}) {
  const source = closes.length > window + 1 ? closes.slice(-(window + 1)) : closes
  const returns = []
  for (let i = 1; i < source.length; i++) {
    if (source[i - 1] > 0) returns.push(source[i] / source[i - 1] - 1)
  }
  if (returns.length < 5) return null
  const m = mean(returns)
  const variance = returns.reduce((sum, r) => sum + (r - m) ** 2, 0) / returns.length
  const daily = Math.sqrt(variance) * 100
  return round(annualize ? daily * Math.sqrt(252) : daily, 2)
}

export function relativeStrength (stockBars, indexBars, period = 60) {
  const smap = new Map(stockBars.map(b => [b.date, b.close]))
  const imap = new Map(indexBars.map(b => [b.date, b.close]))
  const dates = [...smap.keys()].filter(d => imap.has(d)).sort()
  if (dates.length < 3) return null
  const start = dates[Math.max(0, dates.length - 1 - period)]
  const end = dates[dates.length - 1]
  const s = smap.get(end) / smap.get(start) - 1
  const i = imap.get(end) / imap.get(start) - 1
  return round((s - i) * 100, 2)
}

export function pctReturn (bars, days) {
  if (bars.length <= days) return null
  return pctChange(bars[bars.length - 1 - days].close, bars[bars.length - 1].close)
}

export function computeTechnical (bars, { indexBars = null } = {}) {
  if (!Array.isArray(bars) || !bars.length) {
    return { ok: false, error: 'no bars' }
  }
  const closes = bars.map(b => b.close)
  const highs = bars.map(b => b.high)
  const lows = bars.map(b => b.low)
  const volumes = bars.map(b => b.vol ?? 0)
  const ma = { 5: sma(closes, 5), 10: sma(closes, 10), 20: sma(closes, 20), 60: sma(closes, 60), 120: sma(closes, 120), 250: sma(closes, 250) }
  const m = macd(closes)
  const r6 = rsi(closes, 6)
  const r14 = rsi(closes, 14)
  const r24 = rsi(closes, 24)
  const kd = kdj(highs, lows, closes)
  const bb = boll(closes)
  const a = atr(highs, lows, closes)
  const ad = adx(highs, lows, closes)
  const ob = obv(closes, volumes)
  const mf = mfi(highs, lows, closes, volumes)
  const last = closes.length - 1
  const latest = (arr) => arr[last] === null || arr[last] === undefined ? null : round(arr[last], 4)
  const lastClose = closes[last]
  const ma20 = latest(ma[20])
  const ma60 = latest(ma[60])
  const ma120 = latest(ma[120])
  const ma250 = latest(ma[250])
  const vol5 = mean(volumes.slice(-5))
  const vol20 = mean(volumes.slice(-20))
  const vol60 = mean(volumes.slice(-60))
  const high252 = Math.max(...highs.slice(-252))
  const low252 = Math.min(...lows.slice(-252))
  const high60 = Math.max(...highs.slice(-60))
  const priorHigh60 = highs.length > 1 ? Math.max(...highs.slice(Math.max(0, highs.length - 61), highs.length - 1)) : null
  const low60 = Math.min(...lows.slice(-60))
  const high20 = Math.max(...highs.slice(-20))
  const low20 = Math.min(...lows.slice(-20))
  // Use whatever MAs are actually available: requiring MA250 made `bull`
  // unreachable for any request shorter than 250 bars (the default is 250 now,
  // but explicit small windows must still classify honestly).
  const maStack = [ma20, ma60, ma120, ma250].filter(value => Number.isFinite(value))
  const bullStack = Number.isFinite(lastClose) && maStack.length >= 2
    && lastClose > maStack[0]
    && maStack.every((value, index) => index === 0 || maStack[index - 1] > value)
  const alignment = bullStack
    ? 'bull'
    : (Number.isFinite(ma20) && Number.isFinite(ma60) && lastClose < ma20 && ma20 < ma60 ? 'bear' : 'mixed')
  const trendScore = (() => {
    let score = 50
    if (ma20 && lastClose > ma20) score += 8
    if (ma60 && lastClose > ma60) score += 8
    if (ma20 && ma60 && ma20 > ma60) score += 8
    if (m.hist[last] !== null && m.hist[last] > 0) score += 8
    if (r14[last] !== null && r14[last] > 50) score += 5
    if (ad.adx[last] !== null && ad.adx[last] > 25) score += 5
    if (alignment === 'bull') score += 8
    return Math.max(0, Math.min(100, Math.round(score)))
  })()
  const momentumScore = (() => {
    const r20 = pctReturn(bars, 20) ?? 0
    const r60 = pctReturn(bars, 60) ?? 0
    let score = 50
    score += Math.max(-20, Math.min(20, r20 * 0.8))
    score += Math.max(-15, Math.min(15, r60 * 0.25))
    if (r14[last] !== null) score += (r14[last] - 50) * 0.25
    if (m.hist[last] !== null) score += Math.sign(m.hist[last]) * 5
    return Math.max(0, Math.min(100, Math.round(score)))
  })()
  const drawdown = maxDrawdownStats(closes)
  return {
    ok: true,
    lastDate: bars[last].date,
    lastClose: round(lastClose, 3),
    bars: bars.length,
    ma: Object.fromEntries(Object.entries(ma).map(([k, v]) => [k, latest(v)])),
    macd: { dif: latest(m.dif), dea: latest(m.dea), hist: latest(m.hist) },
    rsi: { rsi6: latest(r6), rsi14: latest(r14), rsi24: latest(r24) },
    kdj: { k: latest(kd.k), d: latest(kd.d), j: latest(kd.j) },
    boll: { upper: latest(bb.upper), mid: latest(bb.mid), lower: latest(bb.lower), position: latest(bb.upper) && latest(bb.lower) ? round((lastClose - latest(bb.lower)) / (latest(bb.upper) - latest(bb.lower)) * 100, 1) : null },
    atr: { value: latest(a), pct: latest(a) && lastClose ? round(latest(a) / lastClose * 100, 2) : null },
    adx: { adx: latest(ad.adx), plusDI: latest(ad.plusDI), minusDI: latest(ad.minusDI) },
    mfi: latest(mf),
    obvSlope: slopePercent(ob, 20),
    volume: {
      vol5: Math.round(vol5 || 0), vol20: Math.round(vol20 || 0), vol60: Math.round(vol60 || 0),
      ratio5to20: vol20 ? round(vol5 / vol20, 2) : null,
    },
    returns: {
      d5: pctReturn(bars, 5), d20: pctReturn(bars, 20), d60: pctReturn(bars, 60), d120: pctReturn(bars, 120), d250: pctReturn(bars, 250),
    },
    range: {
      high252: round(high252, 3), low252: round(low252, 3),
      high252Complete: bars.length >= 252,
      rangeBars: Math.min(252, bars.length),
      high60: round(high60, 3), low60: round(low60, 3),
      priorHigh60: Number.isFinite(priorHigh60) ? round(priorHigh60, 3) : null,
      high20: round(high20, 3), low20: round(low20, 3),
      drawdownFromHigh: high252 ? round((lastClose / high252 - 1) * 100, 2) : null,
      upsideToHigh: high252 ? round((high252 / lastClose - 1) * 100, 2) : null,
    },
    volatility: volatility(closes),
    volatilityWindow: Math.min(60, Math.max(0, closes.length - 1)),
    maxDrawdown: drawdown.pct,
    maxDrawdownWindow: drawdown.window,
    maxDrawdownComplete: drawdown.complete,
    relativeStrength: indexBars ? { d60: relativeStrength(bars, indexBars, 60), d120: relativeStrength(bars, indexBars, 120) } : null,
    alignment,
    trendScore,
    momentumScore,
    series: { ma20: ma[20], ma60: ma[60], macd: m, rsi14: r14, boll: bb },
    asOf: bars[last].date,
  }
}

export function supportResistance (technical, lastClose) {
  const levels = []
  const seen = new Set()
  const add = (value, type, source) => {
    if (!Number.isFinite(value) || value <= 0) return
    const price = round(value, 3)
    const key = `${type}:${price}`
    if (seen.has(key)) return
    seen.add(key)
    levels.push({ price, type, source, distancePct: round((value / lastClose - 1) * 100, 2) })
  }
  if (!technical?.ok) return levels
  add(technical.range?.high20, 'resistance', '20日高点')
  add(technical.range?.high60, 'resistance', '60日高点')
  add(technical.range?.high252, 'resistance', '52周高点')
  add(technical.ma?.['20'], 'support/resistance', 'MA20')
  add(technical.ma?.['60'], 'support/resistance', 'MA60')
  add(technical.ma?.['120'], 'support/resistance', 'MA120')
  add(technical.boll?.upper, 'resistance', '布林上轨')
  add(technical.boll?.lower, 'support', '布林下轨')
  add(technical.range?.low20, 'support', '20日低点')
  add(technical.range?.low60, 'support', '60日低点')
  add(technical.range?.low252, 'support', '52周低点')
  return levels.sort((a, b) => a.price - b.price)
}

export function atrStops (technical, lastClose) {
  const a = technical?.atr?.value
  if (!Number.isFinite(a)) return null
  return {
    atr: round(a, 3),
    stop1x: round(lastClose - a, 3),
    stop2x: round(lastClose - 2 * a, 3),
    target1x: round(lastClose + a, 3),
    target2x: round(lastClose + 2 * a, 3),
  }
}
