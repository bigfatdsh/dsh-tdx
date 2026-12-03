import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from '../core/errors.js'
import { assetTypeOf, isIndex, isBoardIndex, marketLabel } from '../core/codes.js'
import { round } from '../core/util.js'
import { tdxPaths, DATA_DIRS, ensureDataDirs } from '../core/paths.js'

export function marketDir (market) {
  return market === 1 ? 'sh' : market === 2 ? 'bj' : 'sz'
}

export function localDailyFile (home, market, code) {
  const dir = marketDir(market)
  return path.join(tdxPaths(home).vipdoc, dir, 'lday', `${dir}${code}.day`)
}

export function parseDailyBuffer (buffer, { code = '', market = null } = {}) {
  const records = []
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return records
  const count = Math.floor(buffer.length / 32)
  for (let i = 0; i < count; i++) {
    const o = i * 32
    const dateRaw = buffer.readUInt32LE(o)
    const open = buffer.readUInt32LE(o + 4) / 100
    const high = buffer.readUInt32LE(o + 8) / 100
    const low = buffer.readUInt32LE(o + 12) / 100
    const close = buffer.readUInt32LE(o + 16) / 100
    const amount = buffer.readFloatLE(o + 20)
    const vol = buffer.readUInt32LE(o + 24)
    if (dateRaw < 19900101 || dateRaw > 21001231) continue
    if (![open, high, low, close].every(v => Number.isFinite(v) && v >= 0)) continue
    if (high > 0 && low > 0 && (high < low || close > high + 0.011 || close < low - 0.011)) continue
    const date = `${String(dateRaw).slice(0, 4)}-${String(dateRaw).slice(4, 6)}-${String(dateRaw).slice(6, 8)}`
    records.push({
      date, open: round(open, 3), high: round(high, 3), low: round(low, 3), close: round(close, 3),
      vol: Number.isFinite(vol) ? vol : 0,
      amount: Number.isFinite(amount) ? round(amount, 2) : 0,
      source: 'tdx-local-daily',
    })
  }
  return records
}

export function readLocalDaily (home, { market, code }) {
  const file = localDailyFile(home, market, code)
  let buffer
  try {
    buffer = fs.readFileSync(file)
  } catch (error) {
    if (error.code === 'ENOENT') return { file, exists: false, bars: [], lastDate: null }
    throw new BridgeError('TDX_LOCAL_READ_FAILED', `读取本地日线失败：${file}`, { cause: error })
  }
  const bars = parseDailyBuffer(buffer, { market, code })
  return { file, exists: true, size: buffer.length, bars, lastDate: bars.at(-1)?.date ?? null }
}

export function localMarketCoverage (home) {
  const root = tdxPaths(home)
  const out = {}
  for (const market of [0, 1, 2]) {
    const dirName = marketDir(market)
    const dir = path.join(root.vipdoc, dirName, 'lday')
    let files = []
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.day')) } catch { /* absent market */ }
    let lastDate = null
    const probe = market === 1 ? 'sh000001.day' : market === 0 ? 'sz399001.day' : 'bj899050.day'
    try {
      const probeFile = path.join(dir, probe)
      const stat = fs.statSync(probeFile)
      const fd = fs.openSync(probeFile, 'r')
      const last = Buffer.alloc(32)
      fs.readSync(fd, last, 0, 32, Math.max(0, stat.size - 32))
      fs.closeSync(fd)
      const d = last.readUInt32LE(0)
      if (d >= 19900101) lastDate = `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`
    } catch { /* no probe */ }
    out[market] = { dirName, files: files.length, lastDate, path: dir }
  }
  return out
}

export function scanLocalCatalog (home) {
  const root = tdxPaths(home)
  const rows = []
  for (const market of [0, 1, 2]) {
    const dirName = marketDir(market)
    const dir = path.join(root.vipdoc, dirName, 'lday')
    let files = []
    try { files = fs.readdirSync(dir) } catch { continue }
    for (const file of files) {
      if (!file.endsWith('.day')) continue
      const m = file.match(/(\d{6})\.day$/)
      if (!m) continue
      const code = m[1]
      const index = isIndex(code, market) || isBoardIndex(code)
      rows.push({
        code,
        market,
        assetType: assetTypeOf(code, market),
        isIndex: index,
        symbol: `${marketLabel(market)}${code}`,
        source: 'tdx-local',
      })
    }
  }
  return rows
}

const CATALOG_VERSION = 4

export function localCatalogCached (home, { maxAgeMs = 6 * 60 * 60 * 1000 } = {}) {
  ensureDataDirs()
  // The cache used to ignore `home`: an empty scan (no TDX home yet) was cached
  // and then returned for 6 hours even after the data directory was configured.
  const cacheKey = String(home ?? '').toLowerCase()
  const file = path.join(DATA_DIRS.cache(), 'local-catalog.json')
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (cached.version === CATALOG_VERSION && cached.home === cacheKey
      && Array.isArray(cached.value) && cached.value.length
      && cached.at && Date.now() - Date.parse(cached.at) < maxAgeMs) return cached.value
  } catch { /* rebuild */ }
  const rows = scanLocalCatalog(home)
  // An empty catalog is never cached: it usually means the TDX path was missing.
  if (rows.length) {
    try {
      fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), version: CATALOG_VERSION, home: cacheKey, value: rows }), 'utf8')
    } catch { /* cache is optional */ }
  }
  return rows
}

export function mergeBars (primary, secondary, { prefer = 'primary' } = {}) {
  const map = new Map()
  for (const bar of secondary ?? []) map.set(bar.date, bar)
  for (const bar of primary ?? []) map.set(bar.date, bar)
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export function lastDateOf (bars) {
  return bars?.length ? bars[bars.length - 1].date : null
}

export function dataAgeDays (lastDate, now = new Date()) {
  if (!lastDate) return null
  const d = new Date(`${lastDate}T00:00:00+08:00`)
  return Math.floor((now.getTime() - d.getTime()) / 86_400_000)
}

export function isLikelyFresh (lastDate, maxAgeDays = 5) {
  const age = dataAgeDays(lastDate)
  return age !== null && age >= 0 && age <= maxAgeDays
}
