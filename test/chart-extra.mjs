#!/usr/bin/env node
/**
 * Regression tests for the chart geometry / indicator fixes (C1-C7).
 *
 * Self-contained on purpose: synthetic bars only, no quote source, no network,
 * no TDX installation. `renderChart` (pure) and the indicator module are loaded
 * from the checkout this file lives in; the SVG parser, the text metrics and
 * the reference indicators are duplicated here so the file stands alone.
 *
 *   C1  MA polylines are clipped to the price panel; the axis absorbs at most
 *       15% of the candle range for an MA
 *   C2  the rendered (clipped) polylines cross no text box
 *   C3  x labels never overlap (>= 1.3 label widths apart) and label the last bar
 *   C4  at least 3 y ticks on every panel
 *   C5  ADX matches an independent Wilder implementation (< 0.01pp); MA / MACD /
 *       RSI / KDJ / BOLL / ATR still match theirs (< 1e-9)
 *   C6  the title carries the market prefix
 *   C7  >= 6px between the MACD panel and the footer text box
 *
 * Exit code: 0 = all pass, 1 = at least one failure.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = p => import(pathToFileURL(path.join(ROOT, p)).href)
const { renderChart, priceAxisRange, CHART_LAYOUT } = await load('lib/analysis/chart.js')
const I = await load('lib/analysis/indicators.js')

const { width: W, height: H, left: LEFT, right: RIGHT, priceTop: PT, priceBottom: PB, volumeTop: VT, volumeBottom: VB, macdTop: MT, macdBottom: MB } = CHART_LAYOUT
const PLOT_R = W - RIGHT
const ZERO = (MT + MB) / 2
const PRICE_RECT = { x0: LEFT, x1: PLOT_R, y0: PT, y1: PB }
const MACD_RECT = { x0: LEFT, x1: PLOT_R, y0: MT, y1: MB }
const VOLUME_RECT = { x0: LEFT, x1: PLOT_R, y0: VT, y1: VB }
const EPS = 1e-6
const INK = 1

// ── text metrics (Chromium getBBox on Microsoft YaHei, rounded up) ───────────
const ASCENT_EM = 1.1
const DESCENT_EM = 0.3
const GLYPH_EM = { ' ': 0.3, '-': 0.37, '.': 0.34, ',': 0.34, ':': 0.3, '+': 0.59, '%': 0.9, '/': 0.35, '(': 0.33, ')': 0.33, '=': 0.55, '—': 1, '×': 1, '·': 0.35 }
function textWidth (text, size) {
  let width = 0
  for (const ch of String(text)) {
    if (ch.codePointAt(0) >= 0x2e80) width += 1.02
    else if (ch >= '0' && ch <= '9') width += 0.59
    else if (ch >= 'A' && ch <= 'Z') width += 0.87
    else if (ch >= 'a' && ch <= 'z') width += 0.55
    else width += GLYPH_EM[ch] ?? 0.5
  }
  return width * size
}
function textBox (t) {
  const w = textWidth(t.text, t.size)
  const x0 = t.anchor === 'end' ? t.x - w : t.anchor === 'middle' ? t.x - w / 2 : t.x
  return { x0, x1: x0 + w, y0: t.y - ASCENT_EM * t.size, y1: t.y + DESCENT_EM * t.size, text: t.text, x: t.x, y: t.y, size: t.size, fill: t.fill }
}
function boxIntersect (a, b, eps = 0) {
  return a.x0 < b.x1 - eps && a.x1 > b.x0 + eps && a.y0 < b.y1 - eps && a.y1 > b.y0 + eps
}
function segBox (p, q, box) {
  const steps = Math.max(2, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) * 2))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const x = p[0] + (q[0] - p[0]) * t
    const y = p[1] + (q[1] - p[1]) * t
    if (x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1) return true
  }
  return false
}
function clipSegment (p, q, rect) {
  let t0 = 0
  let t1 = 1
  const dx = q[0] - p[0]
  const dy = q[1] - p[1]
  for (const [edge, dist] of [[-dx, p[0] - rect.x0], [dx, rect.x1 - p[0]], [-dy, p[1] - rect.y0], [dy, rect.y1 - p[1]]]) {
    if (edge === 0) {
      if (dist < 0) return null
      continue
    }
    const r = dist / edge
    if (edge < 0) {
      if (r > t1) return null
      if (r > t0) t0 = r
    } else {
      if (r < t0) return null
      if (r < t1) t1 = r
    }
  }
  return [[p[0] + t0 * dx, p[1] + t0 * dy], [p[0] + t1 * dx, p[1] + t1 * dy]]
}

// ── SVG parsing ──────────────────────────────────────────────────────────────
function parseSvg (svg) {
  const res = { candles: [], vols: [], polys: [], lines: [], texts: [], clips: {}, raw: svg }
  for (const m of svg.matchAll(/<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="(-?[\d.]+)" height="(-?[\d.]+)" fill="#([0-9a-f]{6})"(?: stroke="#([0-9a-f]{6})" stroke-width="(-?[\d.]+)")?\/>/g)) {
    const r = { x: +m[1], y: +m[2], w: +m[3], h: +m[4], fill: m[5], stroke: m[6] ?? null }
    if (r.stroke) res.candles.push(r)
    else res.vols.push(r)
  }
  for (const m of svg.matchAll(/<clipPath id="([^"]+)"><rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="(-?[\d.]+)" height="(-?[\d.]+)"\/><\/clipPath>/g)) {
    res.clips[m[1]] = { x0: +m[2], y0: +m[3], x1: +m[2] + +m[4], y1: +m[3] + +m[5] }
  }
  const clipOf = new Map()
  for (const m of svg.matchAll(/<g clip-path="url\(#([^)]+)\)">([\s\S]*?)<\/g>/g)) {
    for (const inner of m[2].matchAll(/<polyline[^>]*\/>/g)) clipOf.set(inner[0], m[1])
  }
  for (const m of svg.matchAll(/<polyline fill="none" stroke="#([0-9a-f]{6})" stroke-width="([\d.]+)" points="([^"]*)"\/>/g)) {
    const pts = m[3].trim() ? m[3].trim().split(/\s+/).map(p => p.split(',').map(Number)) : []
    res.polys.push({ stroke: m[1], width: +m[2], pts, clip: clipOf.get(m[0]) ?? null })
  }
  for (const m of svg.matchAll(/<line x1="(-?[\d.]+)" y1="(-?[\d.]+)" x2="(-?[\d.]+)" y2="(-?[\d.]+)" stroke="#([0-9a-f]{6})"(?: stroke-width="([\d.]+)")?\/>/g)) {
    res.lines.push({ x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4], stroke: m[5], width: m[6] ? +m[6] : 1 })
  }
  for (const m of svg.matchAll(/<text x="(-?[\d.]+)" y="(-?[\d.]+)"([^>]*)>([^<]*)<\/text>/g)) {
    const attrs = m[3]
    res.texts.push({
      x: +m[1], y: +m[2],
      anchor: /text-anchor="end"/.test(attrs) ? 'end' : /text-anchor="middle"/.test(attrs) ? 'middle' : 'start',
      size: +(/font-size="([\d.]+)"/.exec(attrs)?.[1] ?? 10),
      fill: /fill="#([0-9a-f]{6})"/.exec(attrs)?.[1] ?? null,
      text: m[4],
    })
  }
  return res
}

// ── fixtures ─────────────────────────────────────────────────────────────────
function lcg (seed) {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}
/** OHLC bars from a close series; `wick` is the half-range as a fraction of price. */
function barsFrom (closes, { seed = 7, wick = 0.006, vol = 1.5e6, start = '2023-01-02', flat = false } = {}) {
  const rnd = lcg(seed)
  const t0 = Date.parse(start)
  return closes.map((close, i) => {
    const open = flat ? close : i === 0 ? close : closes[i - 1] + (rnd() - 0.5) * close * 0.004
    const high = flat ? close : Math.max(open, close) * (1 + rnd() * wick)
    const low = flat ? close : Math.min(open, close) * (1 - rnd() * wick)
    return {
      date: new Date(t0 + i * 86_400_000).toISOString().slice(0, 10),
      open: +open.toFixed(3), high: +high.toFixed(3), low: +low.toFixed(3), close: +close.toFixed(3),
      vol: Math.round(vol * (0.5 + rnd())),
    }
  })
}
const trend = (from, to, n, power = 1) => Array.from({ length: n }, (_, i) => from + (to - from) * (i / (n - 1)) ** power)
function randomWalk (n, { start = 50, drift = 0, step = 0.9, seed = 99 } = {}) {
  const rnd = lcg(seed)
  const out = []
  let price = start
  for (let i = 0; i < n; i++) {
    price = Math.max(1, price * (1 + drift + (rnd() - 0.5) * step * 0.1))
    out.push(+price.toFixed(3))
  }
  return out
}
function render (bars, { count = 120, code = '600519', market = 1, period = 'day', name = '测试股' } = {}) {
  const technical = I.computeTechnical(bars)
  const out = renderChart({ code, market, period, name, bars, technical, source: 'unit-test', adjust: 'qfq', count })
  return { ...out, parsed: parseSvg(out.svg), technical, data: bars.slice(-out.bars) }
}
const maPolys = f => f.polys.filter(p => p.width === 1.6)
const macdPolys = f => f.polys.filter(p => p.width === 1.2)
function visibleSegments (poly, rect) {
  const out = []
  for (let i = 1; i < poly.pts.length; i++) {
    // A polyline that is not inside a clip group is drawn in full.
    const seg = poly.clip ? clipSegment(poly.pts[i - 1], poly.pts[i], rect) : [poly.pts[i - 1], poly.pts[i]]
    if (seg) out.push(seg)
  }
  return out
}
function rawSegments (poly) {
  const out = []
  for (let i = 1; i < poly.pts.length; i++) out.push([poly.pts[i - 1], poly.pts[i]])
  return out
}
const inkBoxes = f => f.texts.map(t => {
  const b = textBox(t)
  return { ...b, x0: b.x0 - INK, x1: b.x1 + INK, y0: b.y0 - INK, y1: b.y1 + INK }
})

// Down-trend: the 30-bar window sits near the lows while MA60 still averages
// closes from a much higher level → the unclipped line starts above the canvas
// and crosses the header (the 000725-day-30 case).
const DOWN = barsFrom(trend(100, 40, 260, 1.5))
// Up-trend: the mirror image; the unclipped MA60 runs down into the volume panel
// (the 600519-month-60 case).
const UP = barsFrom(trend(40, 100, 260, 1.5))
// Sideways with a wide swing, and a 500-bar series for the dense x axis.
const WAVE = barsFrom(Array.from({ length: 300 }, (_, i) => 50 + 6 * Math.sin(i / 11) + 2 * Math.sin(i / 3.3)))
const LONG = barsFrom(randomWalk(520, { start: 30, drift: 0.0012, seed: 5 }))

// ── reference indicators ─────────────────────────────────────────────────────
const avg = a => a.reduce((s, v) => s + v, 0) / a.length
function refSMA (v, n) {
  const out = new Array(v.length).fill(null)
  for (let i = n - 1; i < v.length; i++) {
    let s = 0
    for (let j = i - n + 1; j <= i; j++) s += v[j]
    out[i] = s / n
  }
  return out
}
function refEMA (v, n) {
  const out = new Array(v.length).fill(null)
  const k = 2 / (n + 1)
  let prev = null
  const seed = []
  for (let i = 0; i < v.length; i++) {
    if (!Number.isFinite(v[i])) { out[i] = prev; continue }
    if (prev === null) {
      seed.push(v[i])
      if (seed.length < n) continue
      prev = avg(seed)
    } else {
      prev = k * v[i] + (1 - k) * prev
    }
    out[i] = prev
  }
  return out
}
function refMACD (c) {
  const f = refEMA(c, 12)
  const s = refEMA(c, 26)
  const dif = c.map((_, i) => (f[i] === null || s[i] === null ? null : f[i] - s[i]))
  const dea = refEMA(dif, 9)
  return { dif, dea, hist: dif.map((d, i) => (d === null || dea[i] === null ? null : 2 * (d - dea[i]))) }
}
function refRSI (c, n) {
  const out = new Array(c.length).fill(null)
  if (c.length <= n) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) gain += d; else loss -= d }
  let ag = gain / n
  let al = loss / n
  const value = () => (al === 0 ? (ag === 0 ? 50 : 100) : ag === 0 ? 0 : 100 - 100 / (1 + ag / al))
  out[n] = value()
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1]
    ag += ((d > 0 ? d : 0) - ag) / n
    al += ((d < 0 ? -d : 0) - al) / n
    out[i] = value()
  }
  return out
}
function refKDJ (h, l, c, n = 9, m1 = 3, m2 = 3) {
  const k = new Array(c.length).fill(null)
  const d = new Array(c.length).fill(null)
  const j = new Array(c.length).fill(null)
  let pk = 50
  let pd = 50
  for (let i = n - 1; i < c.length; i++) {
    let hh = -Infinity
    let ll = Infinity
    for (let q = i - n + 1; q <= i; q++) { hh = Math.max(hh, h[q]); ll = Math.min(ll, l[q]) }
    const rsv = hh === ll ? 50 : (c[i] - ll) / (hh - ll) * 100
    pk += (rsv - pk) / m1
    pd += (pk - pd) / m2
    k[i] = pk; d[i] = pd; j[i] = 3 * pk - 2 * pd
  }
  return { k, d, j }
}
function refBOLL (c, n = 20, mult = 2) {
  const mid = refSMA(c, n)
  const upper = []
  const lower = []
  for (let i = 0; i < c.length; i++) {
    if (mid[i] === null) { upper.push(null); lower.push(null); continue }
    const w = c.slice(i - n + 1, i + 1)
    const sd = Math.sqrt(w.reduce((s, x) => s + (x - mid[i]) ** 2, 0) / n)
    upper.push(mid[i] + mult * sd)
    lower.push(mid[i] - mult * sd)
  }
  return { mid, upper, lower }
}
function refATR (h, l, c, n = 14) {
  const tr = c.map((_, i) => (i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]))))
  const out = new Array(c.length).fill(null)
  if (c.length < n) return out
  let prev = avg(tr.slice(0, n))
  out[n - 1] = prev
  for (let i = n; i < c.length; i++) { prev += (tr[i] - prev) / n; out[i] = prev }
  return out
}
/**
 * Wilder ADX(14), mean-scale formulation: TR, +DM and -DM are Wilder RMAs
 * (`rma += (x - rma) / n`, seeded with the simple average of their first n
 * values), +DI = 100 × RMA(+DM) / RMA(TR), ADX = RMA(DX).
 */
function refADX (h, l, c, n = 14) {
  const tr = []
  const pdm = []
  const mdm = []
  for (let i = 0; i < c.length; i++) {
    tr.push(i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])))
    const up = i === 0 ? 0 : h[i] - h[i - 1]
    const down = i === 0 ? 0 : l[i - 1] - l[i]
    pdm.push(up > down && up > 0 ? up : 0)
    mdm.push(down > up && down > 0 ? down : 0)
  }
  // TR is seeded on bars 0..n-1 (the ATR), ±DM on bars 1..n (bar 0 has no move).
  const rma = (values, seedAt) => {
    const out = new Array(values.length).fill(null)
    if (values.length <= seedAt) return out
    let prev = avg(values.slice(seedAt - n + 1, seedAt + 1))
    out[seedAt] = prev
    for (let i = seedAt + 1; i < values.length; i++) { prev += (values[i] - prev) / n; out[i] = prev }
    return out
  }
  const atr = rma(tr, n - 1)
  const plus = rma(pdm, n)
  const minus = rma(mdm, n)
  const plusDI = new Array(c.length).fill(null)
  const minusDI = new Array(c.length).fill(null)
  const dx = new Array(c.length).fill(null)
  for (let i = n; i < c.length; i++) {
    if (!atr[i]) continue
    plusDI[i] = 100 * plus[i] / atr[i]
    minusDI[i] = 100 * minus[i] / atr[i]
    dx[i] = plusDI[i] + minusDI[i] === 0 ? 0 : Math.abs(plusDI[i] - minusDI[i]) / (plusDI[i] + minusDI[i]) * 100
  }
  const adx = new Array(c.length).fill(null)
  let prev = null
  for (let i = 0; i < c.length; i++) {
    if (dx[i] === null) continue
    if (prev === null) {
      const w = dx.slice(i - n + 1, i + 1)
      if (w.length === n && w.every(Number.isFinite)) { prev = avg(w); adx[i] = prev }
    } else {
      prev += (dx[i] - prev) / n
      adx[i] = prev
    }
  }
  return { adx, plusDI, minusDI }
}
/** The pre-fix formula: simple mean of raw ±DM over 14 bars over the Wilder ATR. */
function legacyADX (h, l, c, n = 14) {
  const pdm = new Array(c.length).fill(0)
  const mdm = new Array(c.length).fill(0)
  for (let i = 1; i < c.length; i++) {
    const up = h[i] - h[i - 1]
    const down = l[i - 1] - l[i]
    pdm[i] = up > down && up > 0 ? up : 0
    mdm[i] = down > up && down > 0 ? down : 0
  }
  const atr = refATR(h, l, c, n)
  const dx = new Array(c.length).fill(null)
  for (let i = n; i < c.length; i++) {
    if (!atr[i]) continue
    const p = avg(pdm.slice(i - n + 1, i + 1)) / atr[i] * 100
    const m = avg(mdm.slice(i - n + 1, i + 1)) / atr[i] * 100
    dx[i] = p + m === 0 ? 0 : Math.abs(p - m) / (p + m) * 100
  }
  const adx = new Array(c.length).fill(null)
  let prev = null
  for (let i = 0; i < c.length; i++) {
    if (dx[i] === null) continue
    if (prev === null) {
      const w = dx.slice(Math.max(0, i - n + 1), i + 1).filter(Number.isFinite)
      if (w.length === n) { prev = avg(w); adx[i] = prev }
    } else {
      prev += (dx[i] - prev) / n
      adx[i] = prev
    }
  }
  return adx
}
function maxDiff (a, b) {
  if (a.length !== b.length) return Infinity
  let max = 0
  for (let i = 0; i < a.length; i++) {
    const fa = Number.isFinite(a[i])
    const fb = Number.isFinite(b[i])
    if (fa !== fb) return Infinity
    if (fa) max = Math.max(max, Math.abs(a[i] - b[i]))
  }
  return max
}

// ── runner ───────────────────────────────────────────────────────────────────
const results = []
async function test (name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok   - ${name}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`FAIL - ${name}\n       ${String(error?.message ?? error).split('\n').join('\n       ')}`)
  }
}

// ── C1: clipping ─────────────────────────────────────────────────────────────
await test('C1: every MA polyline sits in a clip group whose clipPath is the price panel', () => {
  const cases = [
    ['down-30', DOWN, 30], ['down-60', DOWN, 60], ['down-120', DOWN, 120], ['down-250', DOWN, 250],
    ['up-30', UP, 30], ['up-60', UP, 60], ['wave-120', WAVE, 120], ['long-500', LONG, 500],
  ]
  for (const [label, bars, count] of cases) {
    const { parsed } = render(bars, { count })
    const mas = maPolys(parsed)
    assert.ok(mas.length >= 1, `${label}: expected an MA polyline`)
    for (const poly of mas) {
      assert.ok(poly.clip, `${label}: MA polyline #${poly.stroke} is not inside a clip group`)
      const rect = parsed.clips[poly.clip]
      assert.ok(rect, `${label}: clip-path #${poly.clip} is not defined`)
      for (const key of ['x0', 'x1', 'y0', 'y1']) assert.ok(Math.abs(rect[key] - PRICE_RECT[key]) <= 0.01, `${label}: clip rect ${key}=${rect[key]} is not the price panel`)
    }
    const macd = macdPolys(parsed)
    assert.equal(macd.length, 2, `${label}: DIF/DEA polylines missing`)
    for (const poly of macd) {
      assert.ok(poly.clip && parsed.clips[poly.clip], `${label}: MACD polyline is not clipped`)
      for (const key of ['x0', 'x1', 'y0', 'y1']) assert.ok(Math.abs(parsed.clips[poly.clip][key] - MACD_RECT[key]) <= 0.01, `${label}: MACD clip rect ${key} is not the MACD panel`)
    }
  }
})

await test('C1: unclipped MA points really do leave the panel (fixtures reproduce the defect)', () => {
  const down = render(DOWN, { count: 30 })
  const up = render(UP, { count: 30 })
  const above = maPolys(down.parsed).flatMap(p => p.pts).filter(p => p[1] < PT - 1)
  const below = maPolys(up.parsed).flatMap(p => p.pts).filter(p => p[1] > PB + 1)
  assert.ok(above.length > 0, 'down-trend fixture should push MA points above the price panel')
  assert.ok(below.length > 0, 'up-trend fixture should push MA points below the price panel')
  // ... and those points would have crossed the header / the volume panel.
  const header = down.parsed.texts.filter(t => t.y === 26).map(textBox)
  assert.ok(maPolys(down.parsed).some(p => rawSegments(p).some(seg => header.some(box => segBox(seg[0], seg[1], box)))), 'unclipped down-trend MA should cross the header row')
  assert.ok(maPolys(up.parsed).some(p => rawSegments(p).some(seg => segBox(seg[0], seg[1], VOLUME_RECT))), 'unclipped up-trend MA should enter the volume panel')
})

await test('C1: rendered MA segments stay inside the price panel and out of the other panels', () => {
  for (const [label, bars, count] of [['down-30', DOWN, 30], ['up-30', UP, 30], ['up-60', UP, 60], ['down-250', DOWN, 250]]) {
    const { parsed } = render(bars, { count })
    for (const poly of maPolys(parsed)) {
      for (const seg of visibleSegments(poly, PRICE_RECT)) {
        for (const p of seg) {
          assert.ok(p[0] >= LEFT - EPS && p[0] <= PLOT_R + EPS && p[1] >= PT - EPS && p[1] <= PB + EPS, `${label}: visible MA point (${p}) left the price panel`)
        }
        assert.ok(!segBox(seg[0], seg[1], VOLUME_RECT), `${label}: visible MA segment enters the volume panel`)
        assert.ok(!segBox(seg[0], seg[1], MACD_RECT), `${label}: visible MA segment enters the MACD panel`)
      }
    }
    for (const poly of macdPolys(parsed)) {
      for (const seg of visibleSegments(poly, MACD_RECT)) {
        for (const p of seg) assert.ok(p[1] >= MT - EPS && p[1] <= MB + EPS, `${label}: visible MACD point (${p}) left the MACD panel`)
      }
    }
  }
})

await test('C1: a far-away MA does not move the price axis; a near one is absorbed within 15%', () => {
  const far = render(DOWN, { count: 30 })
  const g = far.geometry
  const ma60 = far.technical.series.ma60.slice(DOWN.length - far.bars).filter(Number.isFinite)
  const outside = ma60.filter(v => v > g.max + g.pad)
  const farthest = Math.max(...outside)
  const overshoot = (farthest - (g.max + g.pad)) / (g.max - g.min)
  assert.ok(overshoot > 0.15, `fixture overshoot ${overshoot.toFixed(3)} should exceed the 15% cap`)
  assert.ok(g.yMax < farthest, 'a far-away MA60 point must stay outside the axis')
  assert.ok(g.clipped.ma60 > 0, 'the far-away MA60 is clipped, not drawn')
  assert.ok(g.expandedUp <= g.expansionLimit + EPS && g.expandedDown <= g.expansionLimit + EPS)
  // A gap-up window: 230 flat bars, then a jump of `depth × 29 × step` and a
  // slow rise. The MAs still carry the pre-gap level, slightly below the window.
  const gapUp = depth => {
    const step = 0.05
    const t0 = Date.parse('2023-01-02')
    return Array.from({ length: 260 }, (_, i) => {
      const close = i < 230 ? 10 : 10 + depth * 29 * step + (i - 230) * step
      return { date: new Date(t0 + i * 86_400_000).toISOString().slice(0, 10), open: close, high: +(close * 1.001).toFixed(3), low: +(close * 0.999).toFixed(3), close, vol: 1e6 + i }
    })
  }
  let found = null
  for (const depth of [0.1, 0.15, 0.2, 0.25]) {
    const candidate = render(gapUp(depth), { count: 30 })
    if (candidate.geometry.expandedDown > 0 && candidate.geometry.clipped.ma20 === 0 && candidate.geometry.clipped.ma60 === 0) { found = candidate; break }
  }
  assert.ok(found, 'no fixture produced a small MA overshoot')
  const near = found.geometry
  assert.ok(near.expandedDown > 0 && near.expandedDown <= near.expansionLimit + EPS, `expansion ${near.expandedDown} exceeds 15% of the range (${near.expansionLimit})`)
  assert.ok(Math.abs(near.expansionLimit - (near.max - near.min) * 0.15) <= 1e-9, 'the limit must be 15% of the candle range')
  // Candles are never squashed by more than the limit, on any fixture.
  for (const bars of [DOWN, UP, WAVE, LONG]) {
    for (const count of [30, 60, 120, 250, 500]) {
      const r = render(bars, { count })
      assert.ok(r.geometry.expandedUp <= r.geometry.expansionLimit + EPS && r.geometry.expandedDown <= r.geometry.expansionLimit + EPS, `expansion over the limit at count=${count}`)
      assert.ok(r.geometry.yMax >= r.geometry.max && r.geometry.yMin <= r.geometry.min, 'the axis must still contain every candle')
    }
  }
})

// ── C2: text ─────────────────────────────────────────────────────────────────
await test('C2: rendered polylines cross no text box (title, source, legend, ticks, labels, footer)', () => {
  const cases = [['down-30', DOWN, 30], ['down-60', DOWN, 60], ['up-30', UP, 30], ['up-60', UP, 60], ['up-120', UP, 120], ['wave-120', WAVE, 120], ['long-500', LONG, 500], ['long-250', LONG, 250]]
  for (const [label, bars, count] of cases) {
    const { parsed } = render(bars, { count })
    const boxes = inkBoxes(parsed)
    assert.ok(boxes.length >= 10, `${label}: expected header, ticks, labels and footer`)
    for (const [name, poly, rect] of [['MA', maPolys(parsed), PRICE_RECT], ['MACD', macdPolys(parsed), MACD_RECT]].flatMap(([n, list, r]) => list.map(p => [n, p, r]))) {
      for (const seg of visibleSegments(poly, rect)) {
        for (const box of boxes) assert.ok(!segBox(seg[0], seg[1], box), `${label}: ${name} line crosses "${box.text}" at (${seg[0].map(v => v.toFixed(1))})`)
      }
    }
    // Header, legend and footer must not collide with each other either.
    // (Text vs text uses the plain glyph boxes; the ink margin is for lines.)
    const plain = parsed.texts.map(textBox)
    const title = plain.find(b => b.size === 18)
    const source = plain.find(b => b.size === 11 && b.fill === '7b8496')
    const footer = plain.find(b => b.size === 10 && b.fill === '9aa3b2')
    assert.ok(!boxIntersect(title, source), `${label}: title overlaps the source row`)
    assert.ok(!boxIntersect(title, footer) && !boxIntersect(source, footer), `${label}: header overlaps the footer`)
    for (let i = 0; i < plain.length; i++) {
      for (let j = i + 1; j < plain.length; j++) {
        assert.ok(!boxIntersect(plain[i], plain[j]), `${label}: text "${plain[i].text}" overlaps "${plain[j].text}"`)
      }
    }
  }
})

// ── C3: x labels ─────────────────────────────────────────────────────────────
await test('C3: x labels are >= 1.3 label widths apart, never intersect, and label the last bar', () => {
  for (const bars of [DOWN, UP, WAVE, LONG]) {
    for (const count of [30, 60, 120, 250, 500]) {
      const { parsed, data, geometry } = render(bars, { count })
      const n = data.length
      const slot = (W - LEFT - RIGHT) / n
      const labels = parsed.texts.filter(t => t.y === CHART_LAYOUT.xLabelY && t.anchor === 'middle' && t.size === CHART_LAYOUT.xLabelSize)
      assert.ok(labels.length >= 2, `count=${count}: expected at least two x labels`)
      assert.equal(labels.length, geometry.xLabelIndices.length)
      const boxes = labels.map(textBox)
      for (let i = 1; i < boxes.length; i++) {
        const gap = boxes[i].x - boxes[i - 1].x
        const width = Math.max(boxes[i].x1 - boxes[i].x0, boxes[i - 1].x1 - boxes[i - 1].x0)
        assert.ok(!boxIntersect(boxes[i - 1], boxes[i]), `count=${count}: labels "${boxes[i - 1].text}" and "${boxes[i].text}" intersect`)
        assert.ok(gap >= 1.3 * width - EPS, `count=${count}: labels ${gap.toFixed(2)}px apart, need >= ${(1.3 * width).toFixed(2)}px`)
        assert.ok(boxes[i].x0 >= boxes[i - 1].x1 + 0.3 * width - EPS, `count=${count}: clear gap between adjacent labels is too small`)
      }
      const last = labels.at(-1)
      assert.equal(last.text, String(data[n - 1].date).slice(5), `count=${count}: the last label is not the latest bar`)
      assert.ok(Math.abs(last.x - (LEFT + (n - 0.5) * slot)) <= 0.05 + EPS, `count=${count}: the last label is not centred on the last bar`)
      assert.equal(geometry.xLabelIndices.at(-1), n - 1)
      assert.equal(geometry.xLabelIndices[0], 0, 'the first bar is labelled too')
      assert.ok(boxes.every(b => b.x0 >= 0 && b.x1 <= W), 'x labels must stay on the canvas')
      assert.ok(geometry.xLabelStride * slot >= geometry.xLabelMinGap - EPS, 'stride does not honour the minimum gap')
    }
  }
  // The 0.16.0 layout (stride floor(n/6) plus a forced last label) put the last
  // two labels 1.9px apart at count=500; that must be impossible now.
  const dense = render(LONG, { count: 500 })
  const labels = dense.parsed.texts.filter(t => t.y === CHART_LAYOUT.xLabelY && t.anchor === 'middle')
  const gap = labels.at(-1).x - labels.at(-2).x
  assert.ok(gap >= 30, `last two labels are only ${gap.toFixed(1)}px apart`)
})

await test('C3: a short series (fewer bars than requested) still labels its last bar', () => {
  const short = barsFrom(trend(10, 12, 12))
  const { parsed, data } = render(short, { count: 30 })
  const labels = parsed.texts.filter(t => t.y === CHART_LAYOUT.xLabelY && t.anchor === 'middle')
  assert.equal(data.length, 12)
  assert.equal(labels.at(-1).text, String(data[11].date).slice(5))
  for (let i = 1; i < labels.length; i++) assert.ok(labels[i].x - labels[i - 1].x >= 1.3 * textWidth(labels[i].text, 10) - EPS)
})

// ── C4: y ticks ──────────────────────────────────────────────────────────────
await test('C4: every panel has at least 3 y ticks, all positive on the price axis', () => {
  const series = [
    ['normal', trend(100, 112, 200)],
    ['narrow', trend(10.1, 10.7, 200)],
    ['tiny', trend(1.23, 1.25, 200)],
    ['penny', trend(0.5, 0.52, 200)],
    ['index', trend(3455, 4175, 200)],
    ['flat', Array.from({ length: 200 }, () => 7.77)],
    ['gap', Array.from({ length: 200 }, (_, i) => (i < 100 ? 20 : 31))],
    ['random', randomWalk(320, { seed: 11 })],
  ]
  for (const [label, closes] of series) {
    for (const count of [30, 120, 500]) {
      const { parsed, geometry } = render(barsFrom(closes, { wick: label === 'flat' ? 0 : 0.004 }), { count })
      const grid = parsed.lines.filter(l => l.stroke === 'e8ebf1' && l.y1 === l.y2 && l.x1 === LEFT).map(l => l.y1)
      const ticks = parsed.texts.filter(t => t.x === LEFT - 6 && t.anchor === 'end').map(t => ({ ...t, yGrid: t.y - 4 }))
      const panel = (y, lo, hi) => y >= lo - 0.6 && y <= hi + 0.6
      const price = ticks.filter(t => panel(t.yGrid, PT, PB))
      const volume = ticks.filter(t => panel(t.yGrid, VT, VB))
      const macd = ticks.filter(t => panel(t.yGrid, MT, MB))
      assert.equal(ticks.length, price.length + volume.length + macd.length, `${label}/${count}: a tick sits outside every panel`)
      assert.ok(price.length >= 3, `${label}/${count}: only ${price.length} price ticks`)
      assert.ok(volume.length >= 3, `${label}/${count}: only ${volume.length} volume ticks`)
      assert.ok(macd.length >= 3, `${label}/${count}: only ${macd.length} MACD ticks`)
      assert.equal(price.length, geometry.priceTicks.length)
      const values = price.map(t => Number(t.text))
      assert.ok(values.every(v => Number.isFinite(v) && v > 0), `${label}/${count}: price ticks must be finite and positive (${price.map(t => t.text).join(',')})`)
      assert.ok(price.every(t => !/\d[eE][+-]?\d/.test(t.text)), `${label}/${count}: scientific notation in a tick label`)
      for (const t of ticks) assert.ok(grid.some(y => Math.abs(y - t.yGrid) <= 0.11), `${label}/${count}: tick ${t.text} has no grid line`)
      // Tick labels must not collide with each other (document order runs bottom-up).
      const boxes = price.map(textBox)
      for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i].y1 <= boxes[i - 1].y0, `${label}/${count}: tick labels "${boxes[i - 1].text}" and "${boxes[i].text}" overlap`)
      // Ticks bracket the data and stay inside the panel.
      assert.ok(values[0] <= geometry.max + 1e-9 && values.at(-1) >= geometry.min - 1e-9, `${label}/${count}: ticks do not cover the data range`)
    }
  }
})

await test('C4: grid lines and wicks sit on the price scale within 0.05px', () => {
  for (const bars of [DOWN, UP, WAVE, LONG]) {
    for (const count of [30, 250]) {
      const { parsed, data, technical, geometry } = render(bars, { count })
      const n = data.length
      const offset = bars.length - n
      const axis = priceAxisRange(data, [...technical.series.ma20.slice(offset), ...technical.series.ma60.slice(offset)].filter(Number.isFinite))
      assert.equal(geometry.yMin, axis.yMin)
      assert.equal(geometry.yMax, axis.yMax)
      const yOf = v => PB - (v - axis.yMin) / (axis.yMax - axis.yMin) * (PB - PT)
      const grid = parsed.lines.filter(l => l.stroke === 'e8ebf1' && l.y1 === l.y2 && l.x1 === LEFT).map(l => l.y1)
      const ticks = parsed.texts.filter(t => t.x === LEFT - 6 && t.anchor === 'end' && t.size === 10)
      assert.ok(ticks.length >= 3)
      for (const t of ticks) {
        const lineY = grid.reduce((best, y) => (Math.abs(y - (t.y - 4)) < Math.abs(best - (t.y - 4)) ? y : best))
        assert.ok(Math.abs(lineY - yOf(Number(t.text))) <= 0.05 + EPS, `count=${count}: grid line for tick ${t.text} is off the price scale`)
        assert.ok(Math.abs(lineY - (t.y - 4)) <= 0.11, `count=${count}: label ${t.text} is not on its grid line`)
      }
      // ... and every wick to its high/low, every body to its open/close.
      const wicks = parsed.lines.filter(l => l.x1 === l.x2 && (l.stroke === 'd9363e' || l.stroke === '129a63') && l.width === 1 && Math.max(l.y1, l.y2) <= PB + 1)
      assert.equal(wicks.length, n)
      for (let i = 0; i < n; i++) {
        assert.ok(Math.abs(yOf(data[i].high) - wicks[i].y1) <= 0.05 + EPS, `count=${count}: wick ${i} high is off the scale`)
        assert.ok(Math.abs(yOf(data[i].low) - wicks[i].y2) <= 0.05 + EPS, `count=${count}: wick ${i} low is off the scale`)
        const body = parsed.candles[i]
        const yOpen = yOf(data[i].open)
        const yClose = yOf(data[i].close)
        assert.ok(Math.abs(Math.min(yOpen, yClose) - body.y) <= 0.05 + EPS, `count=${count}: candle ${i} body top is off the scale`)
      }
    }
  }
})

// ── C5: indicators ───────────────────────────────────────────────────────────
await test('C5: ADX matches an independent Wilder implementation point by point (< 0.01pp)', () => {
  const fixtures = [
    ['random', barsFrom(randomWalk(400, { seed: 3 }))],
    ['random-drift', barsFrom(randomWalk(400, { seed: 8, drift: 0.002 }))],
    ['down', DOWN],
    ['up', UP],
    ['wave', WAVE],
    ['long', LONG],
    ['14 bars', barsFrom(trend(10, 11, 14))],
    ['15 bars', barsFrom(trend(10, 11, 15))],
    ['28 bars', barsFrom(trend(10, 12, 28))],
    ['29 bars', barsFrom(trend(10, 12, 29))],
  ]
  let worst = 0
  for (const [label, bars] of fixtures) {
    const h = bars.map(b => b.high)
    const l = bars.map(b => b.low)
    const c = bars.map(b => b.close)
    const ref = refADX(h, l, c)
    const got = I.adx(h, l, c)
    const diffs = [maxDiff(ref.adx, got.adx), maxDiff(ref.plusDI, got.plusDI), maxDiff(ref.minusDI, got.minusDI)]
    worst = Math.max(worst, ...diffs)
    for (const d of diffs) assert.ok(d < 0.01, `${label}: ADX/±DI differs from the Wilder reference by ${d}pp`)
    assert.ok(diffs.every(d => d < 1e-6), `${label}: expected float-level agreement, got ${Math.max(...diffs)}`)
    // The pre-fix formula (simple-mean ±DM over Wilder ATR) must NOT agree:
    // otherwise this fixture cannot tell the two implementations apart.
    if (bars.length >= 200) {
      const legacy = maxDiff(ref.adx, legacyADX(h, l, c))
      assert.ok(legacy > 0.5, `${label}: the legacy mixed formula is within ${legacy}pp of Wilder, fixture is not discriminating`)
    }
    // First defined ADX needs `period` DX values, i.e. 2 * period - 1 bars.
    const first = got.adx.findIndex(Number.isFinite)
    assert.equal(first, bars.length >= 28 ? 27 : -1, `${label}: unexpected first ADX index ${first}`)
  }
  console.log(`       max |ADX - Wilder reference| = ${worst.toExponential(3)}pp`)
})

await test('C5: ADX is null (never NaN/Infinity) for short or flat series', () => {
  const flatBars = barsFrom(Array.from({ length: 60 }, () => 5), { flat: true })
  for (const bars of [barsFrom(trend(10, 11, 13)), flatBars, barsFrom(trend(10, 11, 14))]) {
    const out = I.adx(bars.map(b => b.high), bars.map(b => b.low), bars.map(b => b.close))
    for (const series of [out.adx, out.plusDI, out.minusDI]) {
      assert.equal(series.length, bars.length)
      assert.ok(series.every(v => v === null || Number.isFinite(v)), 'ADX output must be null or finite')
    }
    assert.ok(out.adx.every(v => v === null), 'no ADX without 2 × period - 1 bars or with a zero ATR')
  }
  const flat = I.computeTechnical(flatBars)
  assert.equal(flat.adx.adx, null)
  assert.equal(flat.adx.plusDI, null)
  assert.ok(JSON.parse(JSON.stringify(flat)) !== null, 'computeTechnical must stay lossless JSON')
})

await test('C5: computeTechnical keeps its field names and latest values', () => {
  const bars = barsFrom(randomWalk(300, { seed: 21 }))
  const t = I.computeTechnical(bars)
  assert.deepEqual(Object.keys(t.adx).sort(), ['adx', 'minusDI', 'plusDI'])
  const expectedKeys = ['adx', 'alignment', 'asOf', 'atr', 'bars', 'boll', 'kdj', 'lastClose', 'lastDate', 'ma', 'macd', 'maxDrawdown', 'maxDrawdownComplete', 'maxDrawdownWindow', 'mfi', 'momentumScore', 'obvSlope', 'ok', 'range', 'relativeStrength', 'returns', 'rsi', 'series', 'trendScore', 'volume', 'volatility', 'volatilityWindow'].sort()
  assert.deepEqual(Object.keys(t).sort(), expectedKeys)
  const h = bars.map(b => b.high)
  const l = bars.map(b => b.low)
  const c = bars.map(b => b.close)
  const ref = refADX(h, l, c)
  const last = bars.length - 1
  const r4 = v => Math.round((v + Number.EPSILON) * 1e4) / 1e4
  assert.ok(Math.abs(t.adx.adx - r4(ref.adx[last])) <= 1e-9)
  assert.ok(Math.abs(t.adx.plusDI - r4(ref.plusDI[last])) <= 1e-9)
  assert.ok(Math.abs(t.adx.minusDI - r4(ref.minusDI[last])) <= 1e-9)
})

await test('C5: MA / MACD / RSI / KDJ / BOLL / ATR still match their references (< 1e-9)', () => {
  let worst = 0
  for (const bars of [DOWN, UP, WAVE, LONG, barsFrom(randomWalk(400, { seed: 3 }))]) {
    const h = bars.map(b => b.high)
    const l = bars.map(b => b.low)
    const c = bars.map(b => b.close)
    const macd = refMACD(c)
    const gotMacd = I.macd(c)
    const kd = refKDJ(h, l, c)
    const gotKd = I.kdj(h, l, c)
    const bb = refBOLL(c)
    const gotBb = I.boll(c)
    const diffs = [
      ...[5, 10, 20, 60, 120, 250].map(p => maxDiff(refSMA(c, p), I.sma(c, p))),
      maxDiff(macd.dif, gotMacd.dif), maxDiff(macd.dea, gotMacd.dea), maxDiff(macd.hist, gotMacd.hist),
      ...[6, 14, 24].map(p => maxDiff(refRSI(c, p), I.rsi(c, p))),
      maxDiff(kd.k, gotKd.k), maxDiff(kd.d, gotKd.d), maxDiff(kd.j, gotKd.j),
      maxDiff(bb.mid, gotBb.mid), maxDiff(bb.upper, gotBb.upper), maxDiff(bb.lower, gotBb.lower),
      maxDiff(refATR(h, l, c), I.atr(h, l, c)),
    ]
    worst = Math.max(worst, ...diffs)
    for (const d of diffs) assert.ok(d < 1e-9, `indicator differs from its reference by ${d}`)
  }
  console.log(`       max |indicator - reference| = ${worst.toExponential(3)}`)
})

// ── C6: title ────────────────────────────────────────────────────────────────
await test('C6: the chart title carries the market prefix', () => {
  const cases = [
    ['000001', 1, 'SH000001'], ['000001', 0, 'SZ000001'], ['920001', 2, 'BJ920001'], ['600519', 1, 'SH600519'],
    ['600519', null, 'SH600519'], ['300750', null, 'SZ300750'],
  ]
  for (const [code, market, expected] of cases) {
    const { parsed } = render(WAVE, { code, market, name: '测试股' })
    const title = parsed.texts.find(t => t.size === 18)
    assert.ok(title.text.startsWith(expected), `title "${title.text}" should start with ${expected}`)
    assert.ok(title.text.includes('测试股') && title.text.endsWith('日线'), `title "${title.text}" lost the name or the period`)
    assert.ok(!/(^|\s)000001\s/.test(title.text.replace(expected, '')), 'bare code left in the title')
  }
  const week = render(WAVE, { code: '000001', market: 1, period: 'week' }).parsed.texts.find(t => t.size === 18)
  assert.ok(week.text.startsWith('SH000001') && week.text.endsWith('周线'))
})

// ── C7: footer ───────────────────────────────────────────────────────────────
await test('C7: at least 6px between the MACD panel and the footer text box', () => {
  assert.ok(CHART_LAYOUT.footerY - 1.1 * 10 - MB >= 6, 'footer glyph box must clear the MACD panel by 6px')
  assert.ok(CHART_LAYOUT.footerY - 1.0 * 10 - MB >= 6, 'even a 1.0em ascent model must clear by 6px')
  for (const [label, bars, count] of [['down-30', DOWN, 30], ['up-30', UP, 30], ['wave-120', WAVE, 120], ['long-500', LONG, 500]]) {
    const { parsed } = render(bars, { count })
    const footer = parsed.texts.find(t => t.fill === '9aa3b2' && t.size === 10)
    const box = textBox(footer)
    assert.ok(box.y0 - MB >= 6, `${label}: footer box top ${box.y0.toFixed(1)} is ${(box.y0 - MB).toFixed(1)}px below the MACD panel`)
    assert.ok(box.y1 <= H, `${label}: footer runs off the canvas`)
    const elements = [
      ...parsed.lines.map(l => ({ x0: Math.min(l.x1, l.x2), x1: Math.max(l.x1, l.x2), y0: Math.min(l.y1, l.y2), y1: Math.max(l.y1, l.y2) })),
      ...parsed.candles.map(r => ({ x0: r.x, x1: r.x + r.w, y0: r.y, y1: r.y + r.h })),
      ...parsed.vols.map(r => ({ x0: r.x, x1: r.x + r.w, y0: r.y, y1: r.y + r.h })),
    ]
    for (const el of elements) assert.ok(!boxIntersect(el, box), `${label}: a chart element enters the footer text box`)
    for (const poly of parsed.polys) {
      for (const seg of visibleSegments(poly, poly.width === 1.6 ? PRICE_RECT : MACD_RECT)) {
        assert.ok(Math.max(seg[0][1], seg[1][1]) <= box.y0 - 6, `${label}: a polyline comes within 6px of the footer`)
      }
    }
    // The x labels sit below the footer, fully on the canvas.
    const xLabels = parsed.texts.filter(t => t.y === CHART_LAYOUT.xLabelY).map(textBox)
    for (const b of xLabels) {
      assert.ok(b.y0 >= box.y1, `${label}: x label "${b.text}" overlaps the footer`)
      assert.ok(b.y1 <= H, `${label}: x label "${b.text}" runs off the canvas`)
    }
  }
})

// ── general ──────────────────────────────────────────────────────────────────
await test('structure: candle / wick / volume counts, panel bounds, MACD alignment, clean labels', () => {
  for (const [label, bars, count] of [['down-30', DOWN, 30], ['up-60', UP, 60], ['wave-120', WAVE, 120], ['long-250', LONG, 250], ['long-500', LONG, 500]]) {
    const { parsed, data, svg } = render(bars, { count })
    const n = data.length
    const slot = (W - LEFT - RIGHT) / n
    const wicks = parsed.lines.filter(l => l.x1 === l.x2 && (l.stroke === 'd9363e' || l.stroke === '129a63') && l.width === 1 && Math.max(l.y1, l.y2) <= PB + 1)
    const hist = parsed.lines.filter(l => l.x1 === l.x2 && (l.stroke === 'd9363e' || l.stroke === '129a63') && Math.abs(l.y1 - ZERO) < 0.06)
    assert.equal(parsed.candles.length, n, `${label}: candle count`)
    assert.equal(wicks.length, n, `${label}: wick count`)
    assert.equal(parsed.vols.length, n, `${label}: volume bar count`)
    const histExpected = I.computeTechnical(bars).series.macd.hist.slice(bars.length - n).filter(Number.isFinite).length
    assert.equal(hist.length, histExpected, `${label}: MACD bar count`)
    assert.ok(Math.abs(hist.at(-1).x1 - (LEFT + (n - 0.5) * slot)) <= 0.05 + EPS, `${label}: last MACD bar is not on the last candle`)
    for (const r of parsed.candles) assert.ok(r.y >= PT - 0.6 && r.y + r.h <= PB + 0.6, `${label}: candle outside the price panel`)
    for (const l of wicks) assert.ok(Math.min(l.y1, l.y2) >= PT - 0.6 && Math.max(l.y1, l.y2) <= PB + 0.6, `${label}: wick outside the price panel`)
    for (const r of parsed.vols) assert.ok(r.y >= VT - 0.6 && r.y + r.h <= VB + 0.6, `${label}: volume bar outside the volume panel`)
    for (const l of hist) assert.ok(Math.min(l.y1, l.y2) >= MT - 0.6 && Math.max(l.y1, l.y2) <= MB + 0.6, `${label}: MACD bar outside the MACD panel`)
    assert.ok(svg.startsWith('<svg ') && svg.trimEnd().endsWith('</svg>'), `${label}: malformed SVG`)
    assert.ok(!/NaN|Infinity|undefined|null/.test(svg), `${label}: non-finite or placeholder text in the SVG`)
    assert.ok(!/\d[eE][+-]?\d/.test(svg), `${label}: scientific notation in the SVG`)
    assert.ok(!/<text x="-/.test(svg), `${label}: negative text coordinate`)
    for (const poly of parsed.polys) assert.ok(poly.pts.every(p => p.every(Number.isFinite)), `${label}: non-finite polyline point`)
  }
})

await test('contract: renderChart rejects empty input with a typed BridgeError and clamps the count', () => {
  assert.throws(() => renderChart({ code: '600519', market: 1, bars: [], technical: I.computeTechnical(WAVE) }), error => error.name === 'BridgeError' && error.code === 'CHART_NO_DATA')
  assert.equal(render(WAVE, { count: 5 }).bars, 30, 'count below 30 is raised to 30')
  assert.equal(render(WAVE, { count: 5000 }).bars, 300, 'count above 500 is capped at the available bars')
  assert.equal(render(WAVE, { count: Number.NaN }).bars, 120, 'a non-numeric count falls back to 120')
  assert.equal(render(WAVE, { count: 120.9 }).bars, 120, 'a fractional count is floored')
})

const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} chart-extra tests passed`)
process.exit(failed ? 1 : 0)
