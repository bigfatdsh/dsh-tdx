#!/usr/bin/env node
/**
 * Geometry matrix for the tdx_chart renderer (lib/analysis/chart.js).
 *
 * Renders 6 symbols × 3 periods × 5 counts = 90 real charts through
 * `generateChart`, parses every SVG and checks the invariants the 0.16.0 audit
 * found broken (C1-C7) plus the ones that already held:
 *
 *   counts       candles = wicks = volume bars = n
 *   panels       candles/wicks inside the price panel, volume bars inside the
 *                volume panel, MACD bars inside the MACD panel
 *   maClip       every MA polyline sits in a <g clip-path> whose clipPath is
 *                exactly the price panel
 *   maText       the clipped (i.e. rendered) MA/DIF/DEA segments cross no text box
 *   xLabels      adjacent x labels are >= 1.3 label widths apart and never
 *                intersect; the latest bar is labelled
 *   yTicks       >= 3 price ticks (and >= 3 volume / MACD ticks), all inside
 *                their panel and consistent with one linear scale
 *   footer       >= 6px between the MACD panel and the footer text box
 *   title        the title carries the market prefix
 *   labels       no NaN / Infinity / scientific notation / negative coordinates
 *   macd         bar count = finite hist count; the last bar is the last candle
 *   indicators   MA/MACD/RSI/KDJ/BOLL/ATR vs independent implementations < 1e-9,
 *                ADX vs an independent Wilder implementation < 0.01pp
 *   source       K-line data did not come from Eastmoney
 *
 * K-line data comes from the native 7709 protocol or the local .day files
 * only: every eastmoney.com request is blocked while the matrix runs. The stock
 * name index is warmed once before the block (names are labels, not data); if
 * that fails the charts simply render without names.
 *
 * Usage:
 *   node scripts/chart-geometry.mjs [--json] [--out <file>] [--svg-dir <dir>]
 *        [--only <substr[,substr]>] [--periods day,week,month] [--counts 30,60,120,250,500]
 *
 * Exit code: 0 = every chart passes, 1 = at least one failed check or error.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = p => import(pathToFileURL(path.join(ROOT, p)).href)

const argv = process.argv.slice(2)
const has = name => argv.includes(name)
const option = (name, fallback = null) => {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback
}

if (!process.env.DSH_TDX_DATA) {
  process.env.DSH_TDX_DATA = path.join(os.tmpdir(), 'dsh-tdx-chart-geometry')
  console.error(`[chart-geometry] DSH_TDX_DATA 未设置，改用临时目录 ${process.env.DSH_TDX_DATA}`)
}

const { createConfig } = await load('lib/core/config.js')
const { locateTdx } = await load('lib/core/paths.js')
const { BridgeError } = await load('lib/core/errors.js')
const provider = await load('lib/tdx/provider.js')
const { KLINE } = await load('lib/tdx/protocol.js')
const { generateChart, priceAxisRange, CHART_LAYOUT } = await load('lib/analysis/chart.js')
const I = await load('lib/analysis/indicators.js')

// ── layout (single source of truth: the renderer) ────────────────────────────
const { width: W, height: H, left: LEFT, right: RIGHT, priceTop: PT, priceBottom: PB, volumeTop: VT, volumeBottom: VB, macdTop: MT, macdBottom: MB } = CHART_LAYOUT
const PLOT_R = W - RIGHT
const ZERO = (MT + MB) / 2
const PRICE_RECT = { x0: LEFT, x1: PLOT_R, y0: PT, y1: PB }
const MACD_RECT = { x0: LEFT, x1: PLOT_R, y0: MT, y1: MB }
const TOL = 0.6
/** Coordinates are written with one decimal, so a 0.05px bound needs float slack. */
const EPS = 1e-6
/** Stroke half-width plus coordinate rounding: how far a line's ink reaches past its path. */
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
/** Liang-Barsky: the part of segment p→q that is inside the rect, or null. */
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
  const res = { nan: /NaN|Infinity/.test(svg), candles: [], vols: [], polys: [], lines: [], texts: [], clips: {}, emptyPolys: 0, raw: svg }
  for (const m of svg.matchAll(/<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="(-?[\d.]+)" height="(-?[\d.]+)" fill="#([0-9a-f]{6})"(?: stroke="#([0-9a-f]{6})" stroke-width="(-?[\d.]+)")?\/>/g)) {
    const r = { x: +m[1], y: +m[2], w: +m[3], h: +m[4], fill: m[5], stroke: m[6] ?? null, sw: m[6] ? +m[7] : null }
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
    const txt = m[3].trim()
    const pts = txt ? txt.split(/\s+/).map(p => p.split(',').map(Number)) : []
    if (!pts.length) res.emptyPolys++
    res.polys.push({ stroke: m[1], width: +m[2], pts, raw: txt, clip: clipOf.get(m[0]) ?? null })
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

const fmt = (v, d = 2) => (Number.isFinite(v) ? +v.toFixed(d) : null)
const near = (a, b, eps = 0.01) => Math.abs(a - b) <= eps
const sameRect = (a, b) => a && near(a.x0, b.x0) && near(a.x1, b.x1) && near(a.y0, b.y0) && near(a.y1, b.y1)

// ── independent indicator implementations (0.16.0 audit reference) ───────────
const avg = a => a.reduce((s, v) => s + v, 0) / a.length
function iSMA (v, n) {
  const out = new Array(v.length).fill(null)
  for (let i = n - 1; i < v.length; i++) {
    let s = 0
    let ok = true
    for (let j = i - n + 1; j <= i; j++) { if (!Number.isFinite(v[j])) { ok = false; break } s += v[j] }
    if (ok) out[i] = s / n
  }
  return out
}
function iEMA (v, n) {
  const out = new Array(v.length).fill(null)
  const k = 2 / (n + 1)
  let prev = null
  const seed = []
  for (let i = 0; i < v.length; i++) {
    const x = v[i]
    if (!Number.isFinite(x)) { out[i] = prev; continue }
    if (prev === null) {
      seed.push(x)
      if (seed.length < n) continue
      prev = avg(seed)
      out[i] = prev
      continue
    }
    prev = k * x + (1 - k) * prev
    out[i] = prev
  }
  return out
}
function iMACD (c) {
  const f = iEMA(c, 12)
  const s = iEMA(c, 26)
  const dif = c.map((_, i) => (f[i] === null || s[i] === null ? null : f[i] - s[i]))
  const dea = iEMA(dif, 9)
  const hist = dif.map((d, i) => (d === null || dea[i] === null ? null : 2 * (d - dea[i])))
  return { dif, dea, hist }
}
function iRSI (c, n) {
  const out = new Array(c.length).fill(null)
  if (c.length <= n) return out
  let g = 0
  let l = 0
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d }
  let ag = g / n
  let al = l / n
  const val = (a, b) => (a + b === 0 ? 50 : 100 - 100 / (1 + a / b))
  out[n] = val(ag, al)
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1]
    ag = (ag * (n - 1) + (d > 0 ? d : 0)) / n
    al = (al * (n - 1) + (d < 0 ? -d : 0)) / n
    out[i] = val(ag, al)
  }
  return out
}
function iKDJ (h, l, c, n = 9, m1 = 3, m2 = 3) {
  const K = new Array(c.length).fill(null)
  const D = new Array(c.length).fill(null)
  const J = new Array(c.length).fill(null)
  let pk = 50
  let pd = 50
  for (let i = n - 1; i < c.length; i++) {
    let hh = -Infinity
    let ll = Infinity
    for (let j = i - n + 1; j <= i; j++) { hh = Math.max(hh, h[j]); ll = Math.min(ll, l[j]) }
    const rsv = hh === ll ? 50 : (c[i] - ll) / (hh - ll) * 100
    const k = ((m1 - 1) * pk + rsv) / m1
    const d = ((m2 - 1) * pd + k) / m2
    K[i] = k; D[i] = d; J[i] = 3 * k - 2 * d; pk = k; pd = d
  }
  return { k: K, d: D, j: J }
}
function iBOLL (c, n = 20, mult = 2) {
  const mid = iSMA(c, n)
  const up = []
  const lo = []
  for (let i = 0; i < c.length; i++) {
    if (mid[i] === null) { up.push(null); lo.push(null); continue }
    const w = c.slice(i - n + 1, i + 1)
    const m = avg(w)
    const sd = Math.sqrt(w.reduce((s, x) => s + (x - m) ** 2, 0) / n)
    up.push(mid[i] + mult * sd)
    lo.push(mid[i] - mult * sd)
  }
  return { mid, upper: up, lower: lo }
}
function iTR (h, l, c) {
  const out = []
  for (let i = 0; i < c.length; i++) out.push(i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])))
  return out
}
function iATR (h, l, c, n = 14) {
  const tr = iTR(h, l, c)
  const out = new Array(c.length).fill(null)
  if (c.length < n) return out
  let prev = avg(tr.slice(0, n))
  out[n - 1] = prev
  for (let i = n; i < c.length; i++) {
    prev = (prev * (n - 1) + tr[i]) / n
    out[i] = prev
  }
  return out
}
/** Wilder ADX: ±DM and TR on Wilder smoothing, ADX = Wilder RMA of DX. */
function iADX (h, l, c, n = 14) {
  const pdm = new Array(c.length).fill(0)
  const mdm = new Array(c.length).fill(0)
  for (let i = 1; i < c.length; i++) {
    const up = h[i] - h[i - 1]
    const dn = l[i - 1] - l[i]
    pdm[i] = up > dn && up > 0 ? up : 0
    mdm[i] = dn > up && dn > 0 ? dn : 0
  }
  const atrW = iATR(h, l, c, n)
  const pdi = new Array(c.length).fill(null)
  const mdi = new Array(c.length).fill(null)
  const dx = new Array(c.length).fill(null)
  let sp = 0
  let sm = 0
  for (let i = 1; i <= n && i < c.length; i++) { sp += pdm[i]; sm += mdm[i] }
  for (let i = n; i < c.length; i++) {
    if (i > n) { sp = sp - sp / n + pdm[i]; sm = sm - sm / n + mdm[i] }
    if (!atrW[i]) continue
    pdi[i] = 100 * sp / n / atrW[i]
    mdi[i] = 100 * sm / n / atrW[i]
    dx[i] = pdi[i] + mdi[i] === 0 ? 0 : Math.abs(pdi[i] - mdi[i]) / (pdi[i] + mdi[i]) * 100
  }
  const adx = new Array(c.length).fill(null)
  let prev = null
  for (let i = 0; i < c.length; i++) {
    if (dx[i] === null) continue
    if (prev === null) {
      const s = dx.slice(Math.max(0, i - n + 1), i + 1).filter(Number.isFinite)
      if (s.length === n) { prev = avg(s); adx[i] = prev }
    } else {
      prev = (prev * (n - 1) + dx[i]) / n
      adx[i] = prev
    }
  }
  return { adx, plusDI: pdi, minusDI: mdi }
}
function diff (mine, theirs) {
  let max = 0
  if (mine.length !== theirs.length) return Infinity
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i]
    const b = theirs[i]
    const fa = Number.isFinite(a)
    const fb = Number.isFinite(b)
    if (fa !== fb) return Infinity
    if (!fa) continue
    max = Math.max(max, Math.abs(a - b))
  }
  return max
}
function verifyIndicators (bars) {
  const closes = bars.map(b => b.close)
  const highs = bars.map(b => b.high)
  const lows = bars.map(b => b.low)
  const macd = iMACD(closes)
  const kd = iKDJ(highs, lows, closes)
  const bb = iBOLL(closes)
  const ad = iADX(highs, lows, closes)
  const others = {
    ma: Math.max(...[5, 10, 20, 60, 120, 250].map(p => diff(iSMA(closes, p), I.sma(closes, p)))),
    macd: Math.max(diff(macd.dif, I.macd(closes).dif), diff(macd.dea, I.macd(closes).dea), diff(macd.hist, I.macd(closes).hist)),
    rsi: Math.max(...[6, 14, 24].map(p => diff(iRSI(closes, p), I.rsi(closes, p)))),
    kdj: Math.max(diff(kd.k, I.kdj(highs, lows, closes).k), diff(kd.d, I.kdj(highs, lows, closes).d), diff(kd.j, I.kdj(highs, lows, closes).j)),
    boll: Math.max(diff(bb.mid, I.boll(closes).mid), diff(bb.upper, I.boll(closes).upper), diff(bb.lower, I.boll(closes).lower)),
    atr: diff(iATR(highs, lows, closes), I.atr(highs, lows, closes)),
  }
  const pluginAdx = I.adx(highs, lows, closes)
  const adx = {
    adx: diff(ad.adx, pluginAdx.adx),
    plusDI: diff(ad.plusDI, pluginAdx.plusDI),
    minusDI: diff(ad.minusDI, pluginAdx.minusDI),
  }
  // computeTechnical must expose the same values under the same field names.
  const t = I.computeTechnical(bars)
  const last = bars.length - 1
  const r4 = v => (Number.isFinite(v) ? Math.round((v + Number.EPSILON) * 1e4) / 1e4 : null)
  const same = (a, b) => (a === null && b === null) || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-9)
  const latest = same(t.adx?.adx, r4(ad.adx[last])) && same(t.adx?.plusDI, r4(ad.plusDI[last])) && same(t.adx?.minusDI, r4(ad.minusDI[last]))
    && same(t.atr?.value, r4(iATR(highs, lows, closes)[last])) && same(t.macd?.hist, r4(macd.hist[last]))
  return { others, adx, latest, adxLast: ad.adx[last] ?? null, adxPluginLast: pluginAdx.adx[last] ?? null }
}

// ── per-chart analysis ───────────────────────────────────────────────────────
function analyze ({ key, code, market, period, count, svg, n, barsAll, technical, tool }) {
  const f = parseSvg(svg)
  const offset = barsAll.length - n
  const slice = arr => arr.slice(offset)
  const data = barsAll.slice(offset)
  const slot = (W - LEFT - RIGHT) / n
  const expectX = i => LEFT + (i + 0.5) * slot
  const checks = {}
  const metrics = {}
  const check = (name, pass, detail = {}) => { checks[name] = { pass: Boolean(pass), ...detail } }

  const ma20e = slice(technical.series.ma20)
  const ma60e = slice(technical.series.ma60)
  const histE = slice(technical.series.macd.hist)
  const finiteIdx = arr => arr.map((v, i) => (Number.isFinite(v) ? i : -1)).filter(i => i >= 0)

  // ---- element classes ----
  const wicks = f.lines.filter(l => l.x1 === l.x2 && (l.stroke === 'd9363e' || l.stroke === '129a63') && l.width === 1 && Math.max(l.y1, l.y2) <= PB + 1)
  const hist = f.lines.filter(l => l.x1 === l.x2 && (l.stroke === 'd9363e' || l.stroke === '129a63') && Math.abs(l.y1 - ZERO) < 0.06)
  const grid = f.lines.filter(l => l.stroke === 'e8ebf1' && l.y1 === l.y2 && l.x1 === LEFT)
  const ma20 = f.polys.find(p => p.stroke === 'e09f3e' && p.width === 1.6)
  const ma60 = f.polys.find(p => p.stroke === '3b82f6' && p.width === 1.6)
  const dif = f.polys.find(p => p.stroke === 'e09f3e' && p.width === 1.2)
  const dea = f.polys.find(p => p.stroke === '3b82f6' && p.width === 1.2)

  // ---- counts ----
  check('counts', f.candles.length === n && wicks.length === n && f.vols.length === n, {
    n, candles: f.candles.length, wicks: wicks.length, volumeBars: f.vols.length,
  })

  // ---- panels ----
  const candleOut = f.candles.filter(r => r.y < PT - TOL || r.y + r.h > PB + TOL).length
  const wickOut = wicks.filter(l => Math.min(l.y1, l.y2) < PT - TOL || Math.max(l.y1, l.y2) > PB + TOL).length
  const volOut = f.vols.filter(r => r.y < VT - TOL || r.y + r.h > VB + TOL).length
  const histOut = hist.filter(l => Math.min(l.y1, l.y2) < MT - TOL || Math.max(l.y1, l.y2) > MB + TOL).length
  check('panels', candleOut + wickOut + volOut + histOut === 0, { candleOut, wickOut, volOut, histOut })
  metrics.panelViolations = candleOut + wickOut + volOut + histOut

  // ---- MACD ----
  const histIdx = finiteIdx(histE)
  let histXErr = 0
  for (let k = 0; k < Math.min(hist.length, histIdx.length); k++) histXErr = Math.max(histXErr, Math.abs(hist[k].x1 - expectX(histIdx[k])))
  const tailDelta = hist.length ? Math.abs(hist.at(-1).x1 - expectX(n - 1)) : 0
  check('macd', hist.length === histIdx.length && histXErr <= 0.05 + EPS && tailDelta <= 0.05 + EPS, {
    bars: hist.length, expected: histIdx.length, maxXErr: fmt(histXErr, 3), lastBarDelta: fmt(tailDelta, 3),
  })

  // ---- MA clip ----
  const maClipOk = poly => !poly || (poly.clip !== null && sameRect(f.clips[poly.clip], PRICE_RECT))
  const macdClipOk = poly => !poly || (poly.clip !== null && sameRect(f.clips[poly.clip], MACD_RECT))
  const maPointsOk = (!ma20 || ma20.pts.length === finiteIdx(ma20e).length) && (!ma60 || ma60.pts.length === finiteIdx(ma60e).length)
  check('maClip', maClipOk(ma20) && maClipOk(ma60) && macdClipOk(dif) && macdClipOk(dea) && maPointsOk, {
    ma20: ma20 ? { clip: ma20.clip, rect: f.clips[ma20.clip] ?? null, points: ma20.pts.length } : null,
    ma60: ma60 ? { clip: ma60.clip, rect: f.clips[ma60.clip] ?? null, points: ma60.pts.length } : null,
    macdClip: [dif?.clip ?? null, dea?.clip ?? null],
  })

  // ---- rendered polylines vs text boxes ----
  const boxes = f.texts.map(textBox)
  const inkBoxes = boxes.map(b => ({ ...b, x0: b.x0 - INK, x1: b.x1 + INK, y0: b.y0 - INK, y1: b.y1 + INK }))
  const overlaps = []
  let rawOutside = 0
  let unclippedOverlaps = 0
  for (const [name, poly, rect] of [['MA20', ma20, PRICE_RECT], ['MA60', ma60, PRICE_RECT], ['DIF', dif, MACD_RECT], ['DEA', dea, MACD_RECT]]) {
    if (!poly) continue
    if (name.startsWith('MA')) rawOutside += poly.pts.filter(p => p[1] < PT - TOL || p[1] > PB + TOL).length
    for (let i = 1; i < poly.pts.length; i++) {
      for (const b of inkBoxes) if (segBox(poly.pts[i - 1], poly.pts[i], b)) unclippedOverlaps++
      // Only a polyline that carries the panel clip is clipped by the renderer.
      const visible = poly.clip ? clipSegment(poly.pts[i - 1], poly.pts[i], rect) : [poly.pts[i - 1], poly.pts[i]]
      if (!visible) continue
      for (const b of inkBoxes) {
        if (segBox(visible[0], visible[1], b)) overlaps.push({ series: name, text: b.text, box: [fmt(b.x0, 1), fmt(b.y0, 1), fmt(b.x1, 1), fmt(b.y1, 1)] })
      }
    }
  }
  const unique = []
  const seen = new Set()
  for (const o of overlaps) {
    const k = `${o.series}|${o.text}`
    if (!seen.has(k)) { seen.add(k); unique.push(o) }
  }
  check('maText', unique.length === 0, { overlaps: unique.slice(0, 8), count: overlaps.length })
  metrics.textOverlaps = unique.length
  metrics.rawMaPointsOutside = rawOutside
  metrics.unclippedOverlaps = unclippedOverlaps

  // ---- x labels ----
  const xl = f.texts.filter(t => t.y === CHART_LAYOUT.xLabelY && t.anchor === 'middle' && t.size === CHART_LAYOUT.xLabelSize)
  const xboxes = xl.map(textBox)
  let minRatio = Infinity
  let xOverlaps = 0
  for (let i = 1; i < xboxes.length; i++) {
    const gap = xboxes[i].x - xboxes[i - 1].x
    const w = Math.max(xboxes[i].x1 - xboxes[i].x0, xboxes[i - 1].x1 - xboxes[i - 1].x0)
    minRatio = Math.min(minRatio, gap / w)
    if (boxIntersect(xboxes[i - 1], xboxes[i])) xOverlaps++
  }
  const lastLabel = xl.at(-1) ?? null
  const lastLabelOk = Boolean(lastLabel) && Math.abs(lastLabel.x - expectX(n - 1)) <= 0.05 + EPS && lastLabel.text === String(data[n - 1].date).slice(5)
  check('xLabels', xOverlaps === 0 && minRatio >= 1.3 && lastLabelOk, {
    labels: xl.length, overlaps: xOverlaps, minGapRatio: fmt(minRatio, 3), lastLabel: lastLabel?.text ?? null, lastLabelOk,
  })
  metrics.xLabelOverlaps = xOverlaps
  metrics.minXGapRatio = fmt(minRatio, 3)

  // ---- y ticks ----
  const tickLabels = f.texts.filter(t => t.x === LEFT - 6 && t.anchor === 'end' && (t.size === 10 || t.size === 9))
  const panelOf = y => (y >= PT - TOL && y <= PB + TOL ? 'price' : y >= VT - TOL && y <= VB + TOL ? 'volume' : y >= MT - TOL && y <= MB + TOL ? 'macd' : 'other')
  const ticks = tickLabels.map(t => {
    const yGrid = t.y - 4
    let nearest = Infinity
    for (const g of grid) nearest = Math.min(nearest, Math.abs(g.y1 - yGrid))
    return { text: t.text, value: Number(t.text), yGrid, size: t.size, panel: panelOf(yGrid), lineErr: nearest }
  })
  const priceTicks = ticks.filter(t => t.panel === 'price')
  const volumeTicks = ticks.filter(t => t.panel === 'volume')
  const macdTicks = ticks.filter(t => t.panel === 'macd')
  const strayTicks = ticks.filter(t => t.panel === 'other')
  // The expected scale comes from the renderer's own range rule; every drawn
  // grid line and wick must sit on it within the 0.1px coordinate rounding.
  const axis = priceAxisRange(data, [...ma20e, ...ma60e].filter(Number.isFinite))
  const yOf = v => PB - (v - axis.yMin) / (axis.yMax - axis.yMin) * (PB - PT)
  let tickErr = 0
  for (const t of priceTicks) {
    t.lineY = grid.reduce((best, g) => (Math.abs(g.y1 - t.yGrid) < Math.abs(best.y1 - t.yGrid) ? g : best)).y1
    tickErr = Math.max(tickErr, Math.abs(t.lineY - yOf(t.value)))
  }
  let candleErr = 0
  for (let i = 0; i < Math.min(n, wicks.length); i++) {
    candleErr = Math.max(candleErr, Math.abs(yOf(data[i].high) - wicks[i].y1), Math.abs(yOf(data[i].low) - wicks[i].y2))
  }
  const pricePositive = priceTicks.every(t => Number.isFinite(t.value) && t.value > 0)
  check('yTicks', priceTicks.length >= 3 && volumeTicks.length >= 3 && macdTicks.length >= 3 && strayTicks.length === 0
    && pricePositive && ticks.every(t => t.lineErr <= 0.11) && tickErr <= 0.05 + EPS && candleErr <= 0.05 + EPS, {
    price: priceTicks.length, volume: volumeTicks.length, macd: macdTicks.length, stray: strayTicks.length,
    labels: priceTicks.map(t => t.text), maxLineErr: fmt(Math.max(0, ...ticks.map(t => t.lineErr)), 3),
    maxTickErr: fmt(tickErr, 3), maxCandleErr: fmt(candleErr, 3),
  })
  metrics.yTicks = { price: priceTicks.length, volume: volumeTicks.length, macd: macdTicks.length }
  metrics.maxTickErr = fmt(tickErr, 3)
  metrics.maxCandleErr = fmt(candleErr, 3)
  // Axis expansion: the rule's own numbers, plus the range implied by the drawn ticks.
  const span = axis.span
  const expansion = Math.max(axis.expandedUp, axis.expandedDown)
  metrics.range = { min: fmt(axis.min, 3), max: fmt(axis.max, 3), yMin: fmt(axis.yMin, 3), yMax: fmt(axis.yMax, 3), expansionPct: span ? fmt(expansion / span * 100, 2) : null }
  // Ticks are rounded to 0.1px, so a scale fitted through two of them may be a quarter of a pixel off.
  const slack = 0.25 * (axis.yMax - axis.yMin) / (PB - PT)
  let impliedOk = false
  if (priceTicks.length >= 2) {
    const xs = priceTicks.map(t => t.value)
    const ys = priceTicks.map(t => t.lineY)
    const mx = avg(xs)
    const my = avg(ys)
    const denom = xs.reduce((s, x) => s + (x - mx) ** 2, 0)
    const b = denom ? xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / denom : 0
    if (b !== 0) {
      const a = my - b * mx
      impliedOk = Math.abs((PB - a) / b - axis.yMin) <= slack && Math.abs((PT - a) / b - axis.yMax) <= slack
    }
  }
  check('axisExpansion', axis.expandedUp <= axis.limit + EPS && axis.expandedDown <= axis.limit + EPS
    && Math.abs(axis.limit - span * 0.15) <= 1e-9 && axis.yMax >= axis.max && axis.yMin <= axis.min && impliedOk, {
    expansionPct: metrics.range.expansionPct, limitPct: 15, impliedByTicks: impliedOk,
  })

  // ---- footer clearance ----
  const footer = f.texts.find(t => t.fill === '9aa3b2' && t.size === 10)
  const footerBox = footer ? textBox(footer) : null
  const clearance = footerBox ? footerBox.y0 - MB : null
  const elementBoxes = [
    ...f.lines.map(l => ({ x0: Math.min(l.x1, l.x2), x1: Math.max(l.x1, l.x2), y0: Math.min(l.y1, l.y2), y1: Math.max(l.y1, l.y2) })),
    ...f.candles.map(r => ({ x0: r.x, x1: r.x + r.w, y0: r.y, y1: r.y + r.h })),
    ...f.vols.map(r => ({ x0: r.x, x1: r.x + r.w, y0: r.y, y1: r.y + r.h })),
  ]
  const inFooter = footerBox ? elementBoxes.filter(b => boxIntersect(b, footerBox)).length : 0
  check('footer', footerBox !== null && clearance >= 6 && inFooter === 0, {
    footerBox: footerBox ? [fmt(footerBox.x0, 1), fmt(footerBox.y0, 1), fmt(footerBox.x1, 1), fmt(footerBox.y1, 1)] : null,
    clearance: fmt(clearance, 2), elementsInFooter: inFooter,
  })
  metrics.footerClearance = fmt(clearance, 2)

  // ---- title ----
  const title = f.texts.find(t => t.size === 18)
  const expectedSymbol = `${market === 1 ? 'SH' : market === 2 ? 'BJ' : 'SZ'}${code}`
  check('title', Boolean(title) && title.text.startsWith(expectedSymbol), { title: title?.text ?? null, expectedSymbol })

  // ---- label sanity ----
  const scientific = /\d[eE][+-]?\d/.test(svg)
  const negativeCoord = /<text x="-/.test(svg)
  const emptyTexts = f.texts.filter(t => !t.text.trim()).length
  check('labels', !f.nan && !scientific && !negativeCoord && emptyTexts === 0 && f.texts.every(t => Number.isFinite(t.x) && Number.isFinite(t.y)), {
    nan: f.nan, scientific, negativeCoord, emptyTexts,
  })

  // ---- indicators ----
  const ind = verifyIndicators(barsAll)
  const otherMax = Math.max(...Object.values(ind.others))
  const adxMax = Math.max(ind.adx.adx, ind.adx.plusDI, ind.adx.minusDI)
  check('indicators', otherMax < 1e-9 && adxMax < 0.01 && ind.latest, {
    others: Object.fromEntries(Object.entries(ind.others).map(([k, v]) => [k, fmt(v, 12)])),
    adx: Object.fromEntries(Object.entries(ind.adx).map(([k, v]) => [k, fmt(v, 12)])),
    adxLast: fmt(ind.adxLast, 4), adxPluginLast: fmt(ind.adxPluginLast, 4), latestFieldsMatch: ind.latest,
  })
  metrics.adxMaxDiff = adxMax
  metrics.otherMaxDiff = otherMax

  // ---- data source ----
  check('source', !/eastmoney/i.test(String(tool.source)), { source: tool.source, warnings: tool.warnings })

  metrics.emptyPolys = f.emptyPolys
  metrics.svgBytes = svg.length
  return { key, code, market, period, count, n, source: tool.source, path: tool.path, barsAll: barsAll.length, checks, metrics }
}

// ── matrix ───────────────────────────────────────────────────────────────────
const SYMBOLS = [
  { code: '600519', market: 1, tag: '600519' },
  { code: '600000', market: 1, tag: '600000' },
  { code: '000001', market: 0, tag: '000001' },
  { code: '300750', market: 0, tag: '300750' },
  { code: '000001', market: 1, tag: 'SH000001' },
  { code: '000725', market: 0, tag: '000725' },
]
const PERIODS = [['day', KLINE.DAY], ['week', KLINE.WEEK], ['month', KLINE.MONTH]]
const COUNTS = [30, 60, 120, 250, 500]

const only = option('--only')
const symbols = only ? SYMBOLS.filter(s => only.split(',').some(o => s.tag.includes(o))) : SYMBOLS
const periods = option('--periods') ? PERIODS.filter(([p]) => option('--periods').split(',').includes(p)) : PERIODS
const counts = option('--counts') ? option('--counts').split(',').map(Number) : COUNTS
const svgDir = option('--svg-dir')
const outFile = option('--out', path.join(process.env.DSH_TDX_DATA, 'chart-geometry.json'))
if (svgDir) fs.mkdirSync(svgDir, { recursive: true })

// Eastmoney is blocked for the whole matrix; the name index is warmed first.
const realFetch = globalThis.fetch
const fetchLog = []
let blockEastmoney = false
globalThis.fetch = async function guardedFetch (input, init) {
  const url = String(input?.url ?? input ?? '')
  const blocked = blockEastmoney && /eastmoney\.com/i.test(url)
  fetchLog.push({ url, blocked })
  if (blocked) throw new BridgeError('CHART_GEOMETRY_EASTMONEY_BLOCKED', 'chart-geometry 已禁用东方财富取数（仅本地日线 / 原生协议）', { retryable: false })
  return realFetch(input, init)
}

const config = createConfig({})
const home = locateTdx({ config, probeProcess: false })
const names = await provider.stockNameMap().catch(() => new Map())
const nameFetched = fetchLog.some(e => !e.blocked)
blockEastmoney = true

const charts = []
const errors = []
const started = Date.now()
for (const s of symbols) {
  for (const [period, category] of periods) {
    for (const count of counts) {
      const key = `${s.tag}-${period}-${count}`
      try {
        const tool = await generateChart({ code: s.code, market: s.market, period, count, config, home })
        const svg = fs.readFileSync(tool.path, 'utf8')
        if (svgDir) fs.writeFileSync(path.join(svgDir, `${key}.svg`), svg, 'utf8')
        const blockedBefore = fetchLog.length
        const b = await provider.bars({ code: s.code, market: s.market }, { config, home, count: Math.max(260, count), category, adjust: 'qfq', includeLocal: true })
        const technical = I.computeTechnical(b.bars)
        const record = analyze({ key, code: s.code, market: s.market, period, count, svg, n: tool.bars, barsAll: b.bars, technical, tool })
        record.blockedEastmoneyRequests = fetchLog.slice(blockedBefore).filter(e => e.blocked).length
        record.ms = Date.now() - started
        charts.push(record)
        if (!has('--json') && !has('--quiet')) {
          const failed = Object.entries(record.checks).filter(([, c]) => !c.pass).map(([name]) => name)
          const m = record.metrics
          console.log(`${failed.length ? 'FAIL' : 'ok  '} ${key.padEnd(18)} n=${String(record.n).padStart(3)} src=${record.source} ticks=${m.yTicks.price}/${m.yTicks.volume}/${m.yTicks.macd} xl=${record.checks.xLabels.labels} gap=${m.minXGapRatio}x maOut=${m.rawMaPointsOutside} adxΔ=${m.adxMaxDiff}${failed.length ? ` FAILED: ${failed.join(',')}` : ''}`)
        }
      } catch (error) {
        errors.push({ key, code: s.code, market: s.market, period, count, error: `${error?.code ?? ''} ${error?.message ?? error}` })
        if (!has('--json') && !has('--quiet')) console.log(`ERR  ${key.padEnd(18)} ${error?.code ?? ''} ${error?.message ?? error}`)
      }
    }
  }
}
provider.disposePool()

// ── summary ──────────────────────────────────────────────────────────────────
const checkNames = [...new Set(charts.flatMap(c => Object.keys(c.checks)))]
const checkSummary = Object.fromEntries(checkNames.map(name => {
  const rows = charts.filter(c => c.checks[name])
  return [name, { pass: rows.filter(c => c.checks[name].pass).length, fail: rows.filter(c => !c.checks[name].pass).length }]
}))
const passed = charts.filter(c => Object.values(c.checks).every(v => v.pass)).length
const num = key => charts.map(c => c.metrics[key]).filter(Number.isFinite)
const summary = {
  charts: charts.length + errors.length,
  generated: charts.length,
  errors: errors.length,
  passed,
  failed: charts.length - passed,
  checks: checkSummary,
  totals: {
    panelViolations: num('panelViolations').reduce((a, b) => a + b, 0),
    textOverlaps: num('textOverlaps').reduce((a, b) => a + b, 0),
    xLabelOverlaps: num('xLabelOverlaps').reduce((a, b) => a + b, 0),
    rawMaPointsOutside: num('rawMaPointsOutside').reduce((a, b) => a + b, 0),
    unclippedOverlaps: num('unclippedOverlaps').reduce((a, b) => a + b, 0),
    minPriceTicks: Math.min(...charts.map(c => c.metrics.yTicks.price)),
    minVolumeTicks: Math.min(...charts.map(c => c.metrics.yTicks.volume)),
    minMacdTicks: Math.min(...charts.map(c => c.metrics.yTicks.macd)),
    minXGapRatio: Math.min(...num('minXGapRatio')),
    minFooterClearance: Math.min(...num('footerClearance')),
    maxTickErr: Math.max(...num('maxTickErr')),
    maxCandleErr: Math.max(...num('maxCandleErr')),
    maxAdxDiff: Math.max(...num('adxMaxDiff')),
    maxOtherIndicatorDiff: Math.max(...num('otherMaxDiff')),
    blockedEastmoneyRequests: fetchLog.filter(e => e.blocked).length,
  },
}
const report = {
  generatedAt: new Date().toISOString(),
  root: ROOT,
  dataHome: process.env.DSH_TDX_DATA,
  tdxHome: home,
  layout: CHART_LAYOUT,
  textMetrics: { ascentEm: ASCENT_EM, descentEm: DESCENT_EM, note: 'Chromium getBBox on Microsoft YaHei, rounded up' },
  matrix: { symbols: symbols.map(s => s.tag), periods: periods.map(p => p[0]), counts },
  nameIndex: { names: names.size, fetchedFromEastmoney: nameFetched },
  summary,
  errors,
  charts,
}
fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 1)}\n`, 'utf8')

if (has('--json')) {
  console.log(JSON.stringify(report))
} else {
  console.log(`\n${passed}/${summary.charts} 图通过（生成 ${summary.generated}，错误 ${errors.length}）`)
  for (const name of checkNames) console.log(`  ${checkSummary[name].fail ? 'FAIL' : 'ok  '} ${name.padEnd(14)} ${checkSummary[name].pass}/${checkSummary[name].pass + checkSummary[name].fail}`)
  const t = summary.totals
  console.log(`  越界元素 ${t.panelViolations}；压字 ${t.textOverlaps}（未裁剪时会是 ${t.unclippedOverlaps}）；x 标签重叠 ${t.xLabelOverlaps}（最小间距 ${t.minXGapRatio}× 标签宽）`)
  console.log(`  y 刻度最少：价格 ${t.minPriceTicks} / 成交量 ${t.minVolumeTicks} / MACD ${t.minMacdTicks}；刻度映射误差 ≤${t.maxTickErr}px，蜡烛 ≤${t.maxCandleErr}px`)
  console.log(`  页脚余量最小 ${t.minFooterClearance}px；被裁剪的 MA 原始点 ${t.rawMaPointsOutside}；ADX 最大偏差 ${t.maxAdxDiff}pp，其他指标 ${t.maxOtherIndicatorDiff}`)
  console.log(`  报告：${outFile}`)
}
process.exit(passed === summary.charts && errors.length === 0 ? 0 : 1)
