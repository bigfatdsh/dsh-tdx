import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const SHANGHAI_OFFSET_MINUTES = 8 * 60

export function sleep (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function nowIso () {
  return new Date().toISOString()
}

export function shanghaiNow () {
  return new Date(Date.now() + SHANGHAI_OFFSET_MINUTES * 60_000)
}

export function shanghaiDateKey (date = new Date()) {
  const d = new Date(date.getTime() + SHANGHAI_OFFSET_MINUTES * 60_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

export function compactDate (date = new Date()) {
  return shanghaiDateKey(date).replaceAll('-', '')
}

export function parseDateKey (value) {
  const s = String(value)
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  return null
}

export function hash (value) {
  const h = crypto.createHash('sha256')
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) h.update(value)
  else if (typeof value === 'string') h.update(value)
  else h.update(JSON.stringify(value))
  return h.digest('hex')
}

export function randomId (prefix = '') {
  return `${prefix}${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`
}

export function clamp (value, lo, hi) {
  return Math.min(hi, Math.max(lo, value))
}

export function round (value, digits = 2) {
  if (!Number.isFinite(value)) return null
  const p = 10 ** digits
  return Math.round((value + Number.EPSILON) * p) / p
}

/**
 * Strict numeric parse. `Number(null)` is 0 and `Number(true)` is 1, which made
 * missing values look like real zeros (dividend yield 0, debt ratio 0…) and
 * silently defeated multi-source fallbacks.
 */
export function num (value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    const parsed = Number(text)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function mean (values) {
  const xs = values.filter(Number.isFinite)
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

export function median (values) {
  const xs = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!xs.length) return null
  const mid = Math.floor(xs.length / 2)
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2
}

export function pctChange (from, to) {
  const a = num(from)
  const b = num(to)
  if (a === null || b === null || a === 0) return null
  return (b / a - 1) * 100
}

export function safeJsonParse (text, fallback = null) {
  try { return JSON.parse(text) } catch { return fallback }
}

export function ensureDir (dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function readJsonFile (file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

export function writeJsonFile (file, value, { mode = 0o600 } = {}) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode })
  fs.renameSync(tmp, file)
}

export function fileExists (file) {
  try { fs.accessSync(file); return true } catch { return false }
}

export function formatNumber (value, digits = 2) {
  const n = num(value)
  if (n === null) return '—'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function formatMoney (value, { signed = false } = {}) {
  const n = num(value)
  if (n === null) return '—'
  const sign = signed && n > 0 ? '+' : ''
  const abs = Math.abs(n)
  if (abs >= 1e12) return `${sign}${(n / 1e12).toFixed(2)}万亿`
  if (abs >= 1e8) return `${sign}${(n / 1e8).toFixed(2)}亿`
  if (abs >= 1e4) return `${sign}${(n / 1e4).toFixed(2)}万`
  return `${sign}${n.toFixed(2)}`
}

export function formatPct (value, digits = 2) {
  const n = num(value)
  if (n === null) return '—'
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`
}

export function truncate (text, max = 120) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}

export function uniqueBy (items, key) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const k = typeof key === 'function' ? key(item) : item[key]
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}

export function normalizeWhitespace (text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim()
}

export function escapeMarkdownCell (text) {
  return String(text ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ')
}

export function isoFromShanghaiTimestamp (seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return new Date(seconds * 1000).toISOString()
}
