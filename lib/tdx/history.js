/**
 * Windowed reader for the local TDX daily files (`vipdoc/{sh,sz,bj}/lday/*.day`).
 *
 * The bridge must be able to answer "what did this stock do between two dates"
 * for the *whole* 5,000-stock universe without a shell loop in the agent. A full
 * file is ~5,000 fixed-size records (32 bytes), so the goal is to read only the
 * slice that covers the requested window:
 *
 *   1. one 32-byte read for the first record and one for the last,
 *   2. a linear index estimate from the two boundary dates (dates are sorted),
 *   3. one bulk read of the estimated slice plus a safety margin,
 *   4. a correctness re-read (from the file start / to EOF) only when the
 *      estimate proved too tight — rare, and bounded to one extra read.
 *
 * That keeps a 16-month window around 40–80 KB per stock instead of ~160 KB,
 * which is what makes a full-market scan finish in seconds.
 */
import fs from 'node:fs/promises'
import { BridgeError } from '../core/errors.js'
import { localDailyFile, parseDailyBuffer } from './local.js'

const RECORD_BYTES = 32
const DAY_MS = 86_400_000

function dayOrdinal (ymd) {
  const y = Math.floor(ymd / 10_000)
  const m = Math.floor((ymd % 10_000) / 100)
  const d = ymd % 100
  return Date.UTC(y, m - 1, d) / DAY_MS
}

/** `YYYY-MM-DD` → `YYYYMMDD` number, or null when the input is not a date. */
export function dateKey (value) {
  if (value === null || value === undefined || value === '') return null
  const text = String(value).trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return null
  const key = Number(`${match[1]}${match[2]}${match[3]}`)
  return key >= 19900101 && key <= 21001231 ? key : null
}

function estimateIndex (firstKey, lastKey, targetKey, total) {
  if (!(lastKey > firstKey)) return 0
  const span = dayOrdinal(lastKey) - dayOrdinal(firstKey)
  if (!(span > 0)) return 0
  const ratio = Math.min(1, Math.max(0, (dayOrdinal(targetKey) - dayOrdinal(firstKey)) / span))
  return Math.round(ratio * (total - 1))
}

async function readExactly (handle, length, position) {
  const buffer = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return offset === length ? buffer : buffer.subarray(0, offset)
}

async function readSlice (handle, startIndex, endIndex) {
  const length = (endIndex - startIndex) * RECORD_BYTES
  if (length <= 0) return { bars: [], bytes: 0 }
  const buffer = await readExactly(handle, length, startIndex * RECORD_BYTES)
  return { bars: parseDailyBuffer(buffer), bytes: buffer.length }
}

/**
 * Read the daily bars of one stock inside `[from, to]` (ISO dates, inclusive).
 * Missing files are reported, not thrown: the scan is a best-effort universe
 * sweep and every gap becomes coverage information.
 */
export async function readDailyWindow (home, { market, code, from = null, to = null } = {}) {
  const file = localDailyFile(home, market, code)
  const fromKey = dateKey(from)
  const toKey = dateKey(to)
  let handle
  try {
    handle = await fs.open(file, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') return { file, exists: false, bars: [], total: 0, lastDate: null, bytes: 0 }
    throw new BridgeError('TDX_LOCAL_READ_FAILED', `读取本地日线失败：${file}`, { cause: error })
  }
  try {
    const stat = await handle.stat()
    const total = Math.floor(stat.size / RECORD_BYTES)
    if (!total) return { file, exists: true, bars: [], total: 0, lastDate: null, bytes: 0 }

    const head = await readExactly(handle, RECORD_BYTES, 0)
    const tail = await readExactly(handle, RECORD_BYTES, (total - 1) * RECORD_BYTES)
    const firstKey = head.readUInt32LE(0)
    const lastKey = tail.readUInt32LE(0)
    const keyToDate = key => {
      const text = String(key)
      if (!/^\d{8}$/.test(text)) return null
      const year = Number(text.slice(0, 4))
      const month = Number(text.slice(4, 6))
      const day = Number(text.slice(6, 8))
      if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null
      const date = new Date(Date.UTC(year, month - 1, day))
      if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
      return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`
    }
    // A corrupt tail record must not surface as `9999-99-99`.
    const lastDate = keyToDate(lastKey)

    const slack = Math.max(32, Math.ceil(total * 0.08))
    let startIndex = fromKey && firstKey < fromKey
      ? Math.max(0, estimateIndex(firstKey, lastKey, fromKey, total) - slack)
      : 0
    let endIndex = toKey && lastKey > toKey
      ? Math.min(total, estimateIndex(firstKey, lastKey, toKey, total) + slack)
      : total
    if (endIndex <= startIndex) endIndex = Math.min(total, startIndex + 1)

    let { bars, bytes } = await readSlice(handle, startIndex, endIndex)
    let reread = false

    // The estimate only fails on long suspensions / sparse old years; one wider
    // read is enough to become exact again.
    const missedStart = Boolean(fromKey) && startIndex > 0 && (!bars.length || bars[0].date > from)
    const missedEnd = Boolean(toKey) && endIndex < total && (!bars.length || bars[bars.length - 1].date < to)
    if (missedStart || missedEnd) {
      startIndex = missedStart ? 0 : startIndex
      endIndex = missedEnd ? total : endIndex
      ;({ bars, bytes } = await readSlice(handle, startIndex, endIndex))
      reread = true
    }

    return {
      file,
      exists: true,
      total,
      bytes,
      reread,
      lastDate: lastDate ?? (bars.length ? bars[bars.length - 1].date : null),
      bars: bars.filter(bar => (!from || bar.date >= from) && (!to || bar.date <= to)),
    }
  } finally {
    await handle.close().catch(() => {})
  }
}
