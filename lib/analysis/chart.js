import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from '../core/errors.js'
import { ensureDir, nowIso, round, shanghaiDateKey } from '../core/util.js'
import { DATA_DIRS } from '../core/paths.js'
import { bars, KLINE, stockNameMap } from '../tdx/provider.js'
import { computeTechnical } from './indicators.js'

function esc (text) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function money (v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)}亿`
  if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(2)}万`
  return n.toFixed(0)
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

/** Indicator window shared with tdx_kline's default so the two never disagree. */
const technicalWindow = 260

export async function generateChart ({ code, market, period = 'day', count = 120, name = '', config, home, signal, open = false } = {}) {
  if (!['day', 'week', 'month'].includes(period)) {
    throw new BridgeError('INVALID_ARGS', `图表周期只支持 day/week/month，收到 ${period}。`)
  }
  const category = period === 'week' ? KLINE.WEEK : period === 'month' ? KLINE.MONTH : KLINE.DAY
  const displayCount = Math.max(30, Math.min(500, count))
  // Indicators are computed on the fetched window (>= 260 bars) and the drawing
  // window is the *last* displayCount of them. Every series is sliced with the
  // same offset: indexing the 260-length series with a 0..119 drawing index was
  // what put MA20 across the full width and moved the MACD panel 7 months back.
  const b = await bars({ code, market }, { config, home, count: Math.max(technicalWindow, displayCount), category, adjust: 'qfq', includeLocal: true, signal })
  if (!b.bars.length) throw new BridgeError('CHART_NO_DATA', `无法生成图表：${code} 无 K 线。`)
  const symbolName = name || (await stockNameMap().catch(() => new Map())).get(`${market}:${code}`) || ''
  const technical = computeTechnical(b.bars)
  const data = b.bars.slice(-displayCount)
  const offset = b.bars.length - data.length
  const width = 1000
  const height = 640
  const left = 54
  const right = 24
  const priceTop = 52
  const priceBottom = 390
  const volumeTop = 420
  const volumeBottom = 500
  const macdTop = 530
  const macdBottom = 605
  const lows = data.map(d => d.low)
  const highs = data.map(d => d.high)
  const min = Math.min(...lows)
  const max = Math.max(...highs)
  const pad = (max - min) * 0.08 || 1
  const yMin = min - pad
  const yMax = max + pad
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
  const source = b.source
  const svg = []
  svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Microsoft YaHei, Segoe UI, sans-serif">`)
  svg.push('<rect width="100%" height="100%" fill="#ffffff"/>')
  svg.push(`<text x="${left}" y="26" font-size="18" font-weight="700" fill="#17233d">${esc(code)}  ${esc(symbolName)}  ${period === 'week' ? '周线' : period === 'month' ? '月线' : '日线'}</text>`)
  svg.push(`<text x="${width - right}" y="26" text-anchor="end" font-size="11" fill="#7b8496">来源 ${esc(source)} · 截止 ${esc(last.date)} · ${b.adjust === 'qfq' ? '前复权' : '未复权'}</text>`)
  // grid with "nice" price ticks
  const priceStep = niceStep((yMax - yMin) / 4)
  for (let val = Math.ceil(yMin / priceStep) * priceStep; val <= yMax + 1e-9; val += priceStep) {
    const y = scale(val, yMin, yMax, priceTop, priceBottom)
    svg.push(`<line x1="${left}" y1="${y.toFixed(1)}" x2="${width - right}" y2="${y.toFixed(1)}" stroke="#e8ebf1" stroke-width="1"/>`)
    const label = priceStep >= 1 ? val.toFixed(0) : val.toFixed(2)
    svg.push(`<text x="${left - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#7b8496">${label}</text>`)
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
  if (ma20.some(Number.isFinite)) svg.push(`<polyline fill="none" stroke="#e09f3e" stroke-width="1.6" points="${polyline(ma20, left + slot / 2, width - right - slot / 2, priceTop, priceBottom, yMin, yMax)}"/>`)
  if (ma60.some(Number.isFinite)) svg.push(`<polyline fill="none" stroke="#3b82f6" stroke-width="1.6" points="${polyline(ma60, left + slot / 2, width - right - slot / 2, priceTop, priceBottom, yMin, yMax)}"/>`)
  const legend = []
  if (ma20.some(Number.isFinite)) legend.push(`<text x="${left}" y="${priceTop - 8}" font-size="11" fill="#e09f3e">MA20</text>`)
  if (ma60.some(Number.isFinite)) legend.push(`<text x="${left + (legend.length ? 44 : 0)}" y="${priceTop - 8}" font-size="11" fill="#3b82f6">MA60</text>`)
  if (legend.length) svg.push(legend.join(''))
  // volume
  svg.push(`<text x="${left}" y="${volumeTop - 6}" font-size="11" fill="#5f6b7d">成交量（股）</text>`)
  for (let i = 0; i < n; i++) {
    const d = data[i]
    const x = left + (i + 0.5) * slot
    const h = (volumes[i] / maxVol) * (volumeBottom - volumeTop)
    const up = d.close >= d.open
    svg.push(`<rect x="${(x - body / 2).toFixed(1)}" y="${(volumeBottom - h).toFixed(1)}" width="${body.toFixed(1)}" height="${h.toFixed(1)}" fill="${up ? '#f3b3b7' : '#a7dfc9'}"/>`)
  }
  // macd
  svg.push(`<line x1="${left}" y1="${(macdTop + macdBottom) / 2}" x2="${width - right}" y2="${(macdTop + macdBottom) / 2}" stroke="#e8ebf1"/>`)
  svg.push(`<text x="${left}" y="${macdTop - 6}" font-size="11" fill="#5f6b7d">MACD (12,26,9)</text>`)
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(macd.hist[i])) continue
    const x = left + (i + 0.5) * slot
    const zero = (macdTop + macdBottom) / 2
    const y = zero - (macd.hist[i] / macdAbs) * (macdBottom - macdTop) / 2
    svg.push(`<line x1="${x.toFixed(1)}" y1="${zero.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${macd.hist[i] >= 0 ? '#d9363e' : '#129a63'}" stroke-width="${Math.max(1, body * 0.6).toFixed(1)}"/>`)
  }
  svg.push(`<polyline fill="none" stroke="#e09f3e" stroke-width="1.2" points="${polyline(macd.dif, left + slot / 2, width - right - slot / 2, macdTop, macdBottom, -macdAbs, macdAbs)}"/>`)
  svg.push(`<polyline fill="none" stroke="#3b82f6" stroke-width="1.2" points="${polyline(macd.dea, left + slot / 2, width - right - slot / 2, macdTop, macdBottom, -macdAbs, macdAbs)}"/>`)
  // x labels: evenly spaced, always including the latest bar
  const labelIndices = new Set()
  const stride = Math.max(1, Math.floor(n / 6))
  for (let i = 0; i < n; i += stride) labelIndices.add(i)
  labelIndices.add(n - 1)
  for (const i of [...labelIndices].sort((a, b) => a - b)) {
    const x = left + (i + 0.5) * slot
    svg.push(`<text x="${x.toFixed(1)}" y="${height - 10}" text-anchor="middle" font-size="10" fill="#7b8496">${esc(data[i].date.slice(5))}</text>`)
  }
  svg.push(`<text x="${left}" y="${height - 26}" font-size="10" fill="#9aa3b2">最新 ${last.close.toFixed(2)}  20日收益 ${technical.returns.d20 === null ? '—' : (technical.returns.d20 > 0 ? '+' : '') + technical.returns.d20.toFixed(2) + '%'}</text>`)
  svg.push('</svg>')
  ensureDir(DATA_DIRS.charts())
  const safe = `${String(code).replace(/[^0-9A-Za-z]/g, '')}-${period}-${shanghaiDateKey()}-${Date.now().toString(36)}.svg`
  const file = path.join(DATA_DIRS.charts(), safe)
  fs.writeFileSync(file, svg.join('\n'), 'utf8')
  if (open) {
    // Opening is intentionally explicit-only; the tool returns the path anyway.
    const { openExternal } = await import('../tdx/desktop.js')
    await openExternal(`file:///${file.replaceAll('\\', '/')}`).catch(() => {})
  }
  return {
    ok: true, code, market, period, path: file, width, height, bars: n, lastDate: last.date,
    source, warnings: b.warnings ?? [], technical: { ma: technical.ma, macd: technical.macd, rsi: technical.rsi, alignment: technical.alignment, trendScore: technical.trendScore },
    asOf: nowIso(),
  }
}
