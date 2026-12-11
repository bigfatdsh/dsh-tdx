import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from '../core/errors.js'
import { ensureDir, nowIso, shanghaiDateKey } from '../core/util.js'
import { DATA_DIRS } from '../core/paths.js'
import { marketOf } from '../core/codes.js'
import { bars, KLINE, stockNameMap } from '../tdx/provider.js'
import { computeTechnical } from './indicators.js'

/**
 * Canvas geometry. The three panels keep their 0.16.0 coordinates; the canvas
 * grew from 640 to 660 so the footer clears the MACD panel. A 10px Microsoft
 * YaHei line reaches 11px above its baseline (Chromium getBBox), so a footer
 * at 614 left only 0-2px between the MACD panel and the glyph box and the DIF
 * line could run into the text.
 */
export const CHART_LAYOUT = Object.freeze({
  width: 1000,
  height: 660,
  left: 54,
  right: 24,
  priceTop: 52,
  priceBottom: 390,
  volumeTop: 420,
  volumeBottom: 500,
  macdTop: 530,
  macdBottom: 605,
  footerY: 632,
  xLabelY: 650,
  xLabelSize: 10,
})

/** Clip-path ids, namespaced so an inlined SVG cannot resolve a foreign element. */
const PRICE_CLIP_ID = 'dsh-tdx-price-clip'
const MACD_CLIP_ID = 'dsh-tdx-macd-clip'

/** Adjacent x labels must be at least this many label widths apart (centre to centre). */
const X_LABEL_GAP_EM = 1.3

/** Most a moving average may push the price axis beyond the candle range, as a fraction of that range. */
const MA_AXIS_EXPANSION = 0.15

/** Indicator window shared with tdx_kline's default so the two never disagree. */
const technicalWindow = 260

function esc (text) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/**
 * Upper-bound glyph widths in em for the characters the axis labels use. The
 * digits and punctuation are Chromium getBBox measurements on Microsoft YaHei
 * rounded up to the widest common fallback (DejaVu Sans digits are 0.64em), so
 * a spacing computed here never under-estimates the rendered label.
 */
const GLYPH_EM = { '-': 0.45, '.': 0.36, ',': 0.36, ':': 0.36, ' ': 0.32, '/': 0.4, '%': 0.95, '+': 0.62, '(': 0.36, ')': 0.36 }
const DIGIT_EM = 0.65

function textWidth (text, size) {
  let width = 0
  for (const ch of String(text)) {
    if (ch.codePointAt(0) >= 0x2e80) width += 1.02
    else if (ch >= '0' && ch <= '9') width += DIGIT_EM
    else if (ch >= 'A' && ch <= 'Z') width += 0.74
    else if (ch >= 'a' && ch <= 'z') width += 0.58
    else width += GLYPH_EM[ch] ?? 0.6
  }
  return width * size
}

/** Compact volume-axis label; the long `money()` form is too wide for the 54px margin. */
function axisMoney (value) {
  if (!Number.isFinite(value)) return '—'
  if (value === 0) return '0'
  if (value >= 1e8) return `${(value / 1e8).toFixed(1)}亿`
  if (value >= 1e4) return `${(value / 1e4).toFixed(0)}万`
  return value.toFixed(0)
}

function axisNumber (value) {
  if (!Number.isFinite(value)) return '—'
  return value === 0 ? '0' : value.toFixed(2)
}

function scale (value, min, max, y0, y1) {
  if (!Number.isFinite(value) || max === min) return (y0 + y1) / 2
  return y1 - ((value - min) / (max - min)) * (y1 - y0)
}

function polyline (values, x0, x1, y0, y1, min, max) {
  const pts = []
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) continue
    const x = x0 + (i / Math.max(1, values.length - 1)) * (x1 - x0)
    const y = scale(values[i], min, max, y0, y1)
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`)
  }
  return pts.length ? pts.join(' ') : ''
}

function niceStep (raw) {
  if (!(raw > 0)) return 0.01
  const exponent = Math.floor(Math.log10(raw))
  const base = raw / 10 ** exponent
  const multiplier = base <= 1 ? 1 : base <= 2 ? 2 : base <= 5 ? 5 : 10
  return multiplier * 10 ** exponent
}

/** Next smaller rung of the 1/2/5 × 10^k ladder: 10 → 5 → 2 → 1 → 0.5 … */
function stepDown (step) {
  const exponent = Math.floor(Math.log10(step) + 1e-9)
  const base = step / 10 ** exponent
  if (base > 5.0000001) return 5 * 10 ** exponent
  if (base > 2.0000001) return 2 * 10 ** exponent
  if (base > 1.0000001) return 1 * 10 ** exponent
  return 5 * 10 ** (exponent - 1)
}

function tickValues (min, max, step) {
  const first = Math.ceil(min / step - 1e-9)
  const last = Math.floor(max / step + 1e-9)
  const out = []
  for (let k = first; k <= last; k++) out.push(k * step)
  return out
}

/**
 * Grid-line values for an axis.
 *
 * One "nice" step sized for ~4 lines can still leave a single tick when the
 * range straddles few multiples of it (23 of 90 charts had 1-2 grid lines), so
 * walk down the ladder until at least three fit. `positive` drops non-positive
 * values, which a price axis must never show.
 */
function axisTicks (min, max, { positive = false } = {}) {
  const usable = step => tickValues(min, max, step).filter(v => !positive || v > 0)
  let step = niceStep((max - min) / 4)
  let ticks = usable(step)
  for (let guard = 0; ticks.length < 3 && guard < 24; guard++) {
    step = stepDown(step)
    ticks = usable(step)
  }
  const decimals = step >= 1 ? 0 : Math.max(2, Math.ceil(-Math.log10(step) - 1e-9))
  return { step, decimals, ticks }
}

function normalizeCount (count) {
  const n = Number(count)
  if (!Number.isFinite(n)) return 120
  return Math.max(30, Math.min(500, Math.floor(n)))
}

/** `SH600519` / `SZ000001` / `BJ920001`; the bare code only when the market is unknown. */
function symbolOf (code, market) {
  const resolved = marketOf(code, market)
  const prefix = resolved === 1 ? 'SH' : resolved === 2 ? 'BJ' : resolved === 0 ? 'SZ' : ''
  return `${prefix}${code}`
}

/**
 * Price axis range for one drawing window.
 *
 * Candle highs/lows with 8% padding. MA points at the start of the window
 * average closes from *before* it, so they can sit far outside that range.
 * Pull in the nearest out-of-range MA point only when that costs at most 15%
 * of the candle range (plus 2% headroom); anything further stays outside and
 * is removed by the panel clip path instead of flattening the candles.
 *
 * Exported so the geometry checks can verify the rendered scale without
 * duplicating the rule.
 */
export function priceAxisRange (data, maValues = []) {
  const min = Math.min(...data.map(d => d.low))
  const max = Math.max(...data.map(d => d.high))
  const span = max - min
  const pad = span * 0.08 || 1
  const baseMin = min - pad
  const baseMax = max + pad
  const limit = span * MA_AXIS_EXPANSION
  const headroom = span * 0.02
  const above = maValues.filter(v => v > baseMax)
  const below = maValues.filter(v => v < baseMin)
  let yMin = baseMin
  let yMax = baseMax
  if (above.length) {
    const need = Math.min(...above) - baseMax
    if (need <= limit) yMax = baseMax + Math.min(limit, need + headroom)
  }
  if (below.length) {
    const need = baseMin - Math.max(...below)
    if (need <= limit) yMin = baseMin - Math.min(limit, need + headroom)
  }
  return { min, max, span, pad, baseMin, baseMax, yMin, yMax, expandedUp: yMax - baseMax, expandedDown: baseMin - yMin, limit }
}

/**
 * Pure SVG renderer: bars in, SVG string out. No I/O, so the geometry checks
 * can render synthetic series without a quote source.
 */
export function renderChart ({ code, market, period = 'day', name = '', bars: allBars = [], technical, source = '', adjust = 'qfq', count = 120 } = {}) {
  if (!allBars.length) throw new BridgeError('CHART_NO_DATA', `无法生成图表：${code} 无 K 线。`)
  const { width, height, left, right, priceTop, priceBottom, volumeTop, volumeBottom, macdTop, macdBottom, footerY, xLabelY, xLabelSize } = CHART_LAYOUT
  const plotRight = width - right
  const displayCount = normalizeCount(count)
  // Indicators are computed on the fetched window (>= 260 bars) and the drawing
  // window is the *last* displayCount of them. Every series is sliced with the
  // same offset: indexing the 260-length series with a 0..119 drawing index was
  // what put MA20 across the full width and moved the MACD panel 7 months back.
  const data = allBars.slice(-displayCount)
  const offset = allBars.length - data.length
  const n = data.length
  const slot = (width - left - right) / n
  const body = Math.max(1.2, slot * 0.58)
  const series = technical.series
  const ma20 = series.ma20.slice(offset)
  const ma60 = series.ma60.slice(offset)
  const macd = {
    dif: series.macd.dif.slice(offset),
    dea: series.macd.dea.slice(offset),
    hist: series.macd.hist.slice(offset),
  }
  const volumes = data.map(d => d.vol ?? 0)
  const maxVol = Math.max(...volumes) || 1
  const macdVals = [...macd.dif, ...macd.dea, ...macd.hist].filter(Number.isFinite)
  const macdAbs = Math.max(0.01, ...macdVals.map(v => Math.abs(v)))
  const last = data[n - 1]

  // y range: candle highs/lows with 8% padding, widened for a nearby MA only
  // within 15% of the candle range (see priceAxisRange).
  const axis = priceAxisRange(data, [...ma20, ...ma60].filter(Number.isFinite))
  const { min, max, pad, yMin, yMax } = axis

  const svg = []
  svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Microsoft YaHei, Segoe UI, sans-serif">`)
  svg.push('<rect width="100%" height="100%" fill="#ffffff"/>')
  svg.push(`<defs><clipPath id="${PRICE_CLIP_ID}"><rect x="${left}" y="${priceTop}" width="${plotRight - left}" height="${priceBottom - priceTop}"/></clipPath><clipPath id="${MACD_CLIP_ID}"><rect x="${left}" y="${macdTop}" width="${plotRight - left}" height="${macdBottom - macdTop}"/></clipPath></defs>`)
  const symbol = symbolOf(code, market)
  svg.push(`<text x="${left}" y="26" font-size="18" font-weight="700" fill="#17233d">${esc(symbol)}  ${esc(name)}  ${period === 'week' ? '周线' : period === 'month' ? '月线' : '日线'}</text>`)
  svg.push(`<text x="${plotRight}" y="26" text-anchor="end" font-size="11" fill="#7b8496">来源 ${esc(source)} · 截止 ${esc(last.date)} · ${adjust === 'qfq' ? '前复权' : '未复权'}</text>`)
  // grid with "nice" price ticks
  const priceAxis = axisTicks(yMin, yMax, { positive: true })
  for (const val of priceAxis.ticks) {
    const y = scale(val, yMin, yMax, priceTop, priceBottom)
    svg.push(`<line x1="${left}" y1="${y.toFixed(1)}" x2="${plotRight}" y2="${y.toFixed(1)}" stroke="#e8ebf1" stroke-width="1"/>`)
    svg.push(`<text x="${left - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#7b8496">${val.toFixed(priceAxis.decimals)}</text>`)
  }
  // candles
  for (let i = 0; i < n; i++) {
    const d = data[i]
    const x = left + (i + 0.5) * slot
    const yO = scale(d.open, yMin, yMax, priceTop, priceBottom)
    const yC = scale(d.close, yMin, yMax, priceTop, priceBottom)
    const yH = scale(d.high, yMin, yMax, priceTop, priceBottom)
    const yL = scale(d.low, yMin, yMax, priceTop, priceBottom)
    const up = d.close >= d.open
    const color = up ? '#d9363e' : '#129a63'
    svg.push(`<line x1="${x.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${color}" stroke-width="1"/>`)
    const top = Math.min(yO, yC)
    const h = Math.max(1, Math.abs(yC - yO))
    svg.push(`<rect x="${(x - body / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${body.toFixed(1)}" height="${h.toFixed(1)}" fill="${up ? '#ffffff' : color}" stroke="${color}" stroke-width="1"/>`)
  }
  // Moving averages. The group clip is what keeps them inside the price panel;
  // the polyline elements themselves keep every finite point so the drawn x
  // positions still line up with the candles.
  const clipped = {}
  const maLines = []
  const legend = []
  let legendX = left
  for (const item of [{ key: 'ma20', label: 'MA20', color: '#e09f3e', values: ma20 }, { key: 'ma60', label: 'MA60', color: '#3b82f6', values: ma60 }]) {
    const finite = item.values.filter(Number.isFinite)
    if (!finite.length) { clipped[item.key] = 0; continue }
    maLines.push(`<polyline fill="none" stroke="${item.color}" stroke-width="1.6" points="${polyline(item.values, left + slot / 2, plotRight - slot / 2, priceTop, priceBottom, yMin, yMax)}"/>`)
    const outside = finite.filter(v => v > yMax || v < yMin).length
    clipped[item.key] = outside
    // A legend entry without a visible line reads as a rendering bug, so say
    // when the series left the panel.
    const text = outside === 0 ? item.label : outside === finite.length ? `${item.label}（超出面板）` : `${item.label}（部分超出面板）`
    legend.push(`<text x="${legendX.toFixed(1)}" y="${priceTop - 8}" font-size="11" fill="${item.color}">${text}</text>`)
    legendX += textWidth(text, 11) + 14
  }
  if (maLines.length) svg.push(`<g clip-path="url(#${PRICE_CLIP_ID})">${maLines.join('')}</g>`)
  if (legend.length) svg.push(legend.join(''))
  // volume
  svg.push(`<text x="${left}" y="${volumeTop - 6}" font-size="11" fill="#5f6b7d">成交量（股）</text>`)
  const volumeTicks = maxVol > 0 ? [0, maxVol / 2, maxVol] : []
  for (const value of volumeTicks) {
    const y = volumeBottom - (value / maxVol) * (volumeBottom - volumeTop)
    svg.push(`<line x1="${left}" y1="${y.toFixed(1)}" x2="${plotRight}" y2="${y.toFixed(1)}" stroke="#e8ebf1" stroke-width="1"/>`)
    svg.push(`<text x="${left - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="9" fill="#a3acba">${axisMoney(value)}</text>`)
  }
  for (let i = 0; i < n; i++) {
    const d = data[i]
    const x = left + (i + 0.5) * slot
    const h = (volumes[i] / maxVol) * (volumeBottom - volumeTop)
    const up = d.close >= d.open
    svg.push(`<rect x="${(x - body / 2).toFixed(1)}" y="${(volumeBottom - h).toFixed(1)}" width="${body.toFixed(1)}" height="${h.toFixed(1)}" fill="${up ? '#f3b3b7' : '#a7dfc9'}"/>`)
  }
  // macd
  const zero = (macdTop + macdBottom) / 2
  const macdTicks = [macdAbs, 0, -macdAbs]
  for (const value of macdTicks) {
    const y = zero - (value / macdAbs) * (macdBottom - macdTop) / 2
    svg.push(`<line x1="${left}" y1="${y.toFixed(1)}" x2="${plotRight}" y2="${y.toFixed(1)}" stroke="#e8ebf1" stroke-width="1"/>`)
    svg.push(`<text x="${left - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="9" fill="#a3acba">${axisNumber(value)}</text>`)
  }
  svg.push(`<text x="${left}" y="${macdTop - 6}" font-size="11" fill="#5f6b7d">MACD (12,26,9)</text>`)
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(macd.hist[i])) continue
    const x = left + (i + 0.5) * slot
    const y = zero - (macd.hist[i] / macdAbs) * (macdBottom - macdTop) / 2
    svg.push(`<line x1="${x.toFixed(1)}" y1="${zero.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${macd.hist[i] >= 0 ? '#d9363e' : '#129a63'}" stroke-width="${Math.max(1, body * 0.6).toFixed(1)}"/>`)
  }
  svg.push(`<g clip-path="url(#${MACD_CLIP_ID})"><polyline fill="none" stroke="#e09f3e" stroke-width="1.2" points="${polyline(macd.dif, left + slot / 2, plotRight - slot / 2, macdTop, macdBottom, -macdAbs, macdAbs)}"/><polyline fill="none" stroke="#3b82f6" stroke-width="1.2" points="${polyline(macd.dea, left + slot / 2, plotRight - slot / 2, macdTop, macdBottom, -macdAbs, macdAbs)}"/></g>`)
  // x labels: thinned by the available width, always including the first and
  // the latest bar. Evenly spaced labels plus a forced last one put the final
  // two 1.9px apart at count=500; the stride now guarantees the minimum gap.
  const labelWidth = textWidth('00-00', xLabelSize)
  const stride = Math.max(1, Math.ceil(X_LABEL_GAP_EM * labelWidth / slot - 1e-9))
  const labelIndices = []
  for (let i = 0; i < n; i += stride) labelIndices.push(i)
  const lastIndex = n - 1
  if (labelIndices.at(-1) !== lastIndex) {
    if (lastIndex - labelIndices.at(-1) < stride) labelIndices.pop()
    labelIndices.push(lastIndex)
  }
  for (const i of labelIndices) {
    const x = left + (i + 0.5) * slot
    svg.push(`<text x="${x.toFixed(1)}" y="${xLabelY}" text-anchor="middle" font-size="${xLabelSize}" fill="#7b8496">${esc(data[i].date.slice(5))}</text>`)
  }
  svg.push(`<text x="${left}" y="${footerY}" font-size="10" fill="#9aa3b2">最新 ${last.close.toFixed(2)}  20日收益 ${technical.returns.d20 === null ? '—' : (technical.returns.d20 > 0 ? '+' : '') + technical.returns.d20.toFixed(2) + '%'}</text>`)
  svg.push('</svg>')
  return {
    svg: svg.join('\n'),
    width,
    height,
    bars: n,
    lastDate: last.date,
    geometry: {
      min, max, pad, yMin, yMax,
      expandedUp: axis.expandedUp,
      expandedDown: axis.expandedDown,
      expansionLimit: axis.limit,
      priceStep: priceAxis.step,
      priceTicks: priceAxis.ticks,
      clipped,
      xLabelIndices: labelIndices,
      xLabelStride: stride,
      xLabelMinGap: X_LABEL_GAP_EM * labelWidth,
      macdAbs,
      maxVol,
    },
  }
}

export async function generateChart ({ code, market, period = 'day', count = 120, name = '', config, home, signal, open = false } = {}) {
  if (!['day', 'week', 'month'].includes(period)) {
    throw new BridgeError('INVALID_ARGS', `图表周期只支持 day/week/month，收到 ${period}。`)
  }
  const category = period === 'week' ? KLINE.WEEK : period === 'month' ? KLINE.MONTH : KLINE.DAY
  const displayCount = normalizeCount(count)
  const b = await bars({ code, market }, { config, home, count: Math.max(technicalWindow, displayCount), category, adjust: 'qfq', includeLocal: true, signal })
  if (!b.bars.length) throw new BridgeError('CHART_NO_DATA', `无法生成图表：${code} 无 K 线。`)
  const symbolName = name || (await stockNameMap().catch(() => new Map())).get(`${market}:${code}`) || ''
  const technical = computeTechnical(b.bars)
  const rendered = renderChart({
    code, market, period, name: symbolName, bars: b.bars, technical,
    source: b.source, adjust: b.adjust, count: displayCount,
  })
  ensureDir(DATA_DIRS.charts())
  const safe = `${String(code).replace(/[^0-9A-Za-z]/g, '')}-${period}-${shanghaiDateKey()}-${Date.now().toString(36)}.svg`
  const file = path.join(DATA_DIRS.charts(), safe)
  fs.writeFileSync(file, rendered.svg, 'utf8')
  if (open) {
    // Opening is intentionally explicit-only; the tool returns the path anyway.
    const { openExternal } = await import('../tdx/desktop.js')
    await openExternal(`file:///${file.replaceAll('\\', '/')}`).catch(() => {})
  }
  return {
    ok: true, code, market, symbol: symbolOf(code, market), period, path: file, width: rendered.width, height: rendered.height, bars: rendered.bars, lastDate: rendered.lastDate,
    source: b.source, warnings: b.warnings ?? [], technical: { ma: technical.ma, macd: technical.macd, rsi: technical.rsi, alignment: technical.alignment, trendScore: technical.trendScore },
    asOf: nowIso(),
  }
}
