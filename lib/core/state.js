import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from './errors.js'
import { hash, nowIso, randomId, readJsonFile, writeJsonFile, ensureDir } from './util.js'
import { DATA_DIRS, ensureDataDirs } from './paths.js'

/**
 * Small in-memory TTL cache with LRU eviction.
 *
 * A 500-entry FIFO cap made every per-code cache useless at screen scale: 600
 * candidates were written, the oldest 100 were dropped, and the next pass
 * re-inserted them one by one, so every read missed. Capacity is 2000 by
 * default and a hit now counts as a use.
 */
export class Cache {
  constructor (capacity = 2000) {
    this.capacity = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 2000
    this.map = new Map()
  }

  get (key, { allowStale = false } = {}) {
    const hit = this.map.get(key)
    if (!hit) return undefined
    const now = Date.now()
    if (!allowStale && hit.expiresAt < now) {
      this.map.delete(key)
      return undefined
    }
    // Map iterates in insertion order, so delete+set moves the hit to the end
    // and the first key is always the least recently used one.
    this.map.delete(key)
    hit.at = now
    this.map.set(key, hit)
    return hit.value
  }

  set (key, value, ttlMs) {
    if (!(ttlMs > 0)) return value
    const now = Date.now()
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, { value, expiresAt: now + ttlMs, at: now })
    if (this.map.size > this.capacity) this.evict(now)
    return value
  }

  /** Drop expired entries first, then the least recently used until it fits. */
  evict (now = Date.now()) {
    for (const [key, entry] of this.map) {
      if (entry.expiresAt < now) this.map.delete(key)
    }
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }

  delete (key) { this.map.delete(key) }
  clear () { this.map.clear() }
}

export const memoryCache = new Cache()

export function diskCachePath (name) {
  ensureDataDirs()
  return path.join(DATA_DIRS.cache(), `${name}.json`)
}

export function readDiskCache (name, maxAgeMs) {
  try {
    const data = readJsonFile(diskCachePath(name))
    if (!data || !data.at) return null
    if (maxAgeMs && Date.now() - Date.parse(data.at) > maxAgeMs) return null
    return data.value
  } catch {
    return null
  }
}

export function writeDiskCache (name, value) {
  try {
    // Cache persistence is best-effort; never let a disk failure hide live data.
    ensureDataDirs()
    writeJsonFile(diskCachePath(name), { at: nowIso(), value })
  } catch {
    // ignore
  }
  return value
}

/**
 * Evidence is the durable audit trail used by tdx_verify. Records are compact
 * enough to keep numeric claims, names, dates and hashes without dumping whole
 * market datasets into the session.
 */
export class EvidenceStore {
  constructor () {
    // No directory creation here: the store is constructed at module load, and
    // an unwritable data home must not stop the bundle from importing. The
    // write paths below create the directory on first use.
    this.file = path.join(DATA_DIRS.state(), 'evidence.jsonl')
    this.auditFile = path.join(DATA_DIRS.state(), 'audit.jsonl')
    this.memory = []
    this.loaded = false
  }

  load () {
    if (this.loaded) return
    this.loaded = true
    try {
      const text = fs.readFileSync(this.file, 'utf8')
      const lines = text.trim().split('\n').slice(-600)
      this.memory = lines.map(line => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(Boolean)
    } catch {
      this.memory = []
    }
  }

  record ({ tool, kind, codes = [], source, asOf, summary, payload, warnings = [] }) {
    this.load()
    const record = {
      id: `ev_${randomId()}`,
      at: nowIso(),
      tool,
      kind,
      codes: [...new Set(codes.map(String))],
      source,
      asOf: asOf ?? null,
      summary: summary ?? '',
      warnings,
      payload: payload ?? null,
      digest: hash({ kind, codes, source, asOf, payload }),
    }
    const serialized = JSON.stringify(record)
    if (serialized.length > 40_000) {
      record.payload = { truncated: true, digest: record.digest }
    }
    this.memory.push(record)
    if (this.memory.length > 600) this.memory.splice(0, this.memory.length - 600)
    try {
      ensureDataDirs()
      fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8')
    } catch { /* surfaced by verify's missing evidence */ }
    return record
  }

  audit (entry) {
    const line = JSON.stringify({ at: nowIso(), ...entry })
    try {
      ensureDataDirs()
      fs.appendFileSync(this.auditFile, `${line}\n`, 'utf8')
    } catch { /* never fail a tool on audit I/O */ }
  }

  list ({ codes = [], kinds = [], limit = 100 } = {}) {
    this.load()
    const codeSet = new Set(codes.map(String))
    const kindSet = new Set(kinds)
    return this.memory
      .filter(r => (!codeSet.size || r.codes.some(c => codeSet.has(c))) && (!kindSet.size || kindSet.has(r.kind)))
      .slice(-limit)
      .reverse()
  }

  latest ({ code, kinds = [] } = {}) {
    const rows = this.list({ codes: code ? [code] : [], kinds, limit: 20 })
    return rows[0] ?? null
  }

  byId (id) {
    this.load()
    return this.memory.find(r => r.id === id) ?? null
  }
}

export const evidence = new EvidenceStore()

export function writeState (name, value) {
  ensureDir(DATA_DIRS.state())
  writeJsonFile(path.join(DATA_DIRS.state(), `${name}.json`), value)
}

export function readState (name, fallback = null) {
  return readJsonFile(path.join(DATA_DIRS.state(), `${name}.json`), fallback)
}

/**
 * Append one journal line. The journal is an audit trail, not a precondition
 * for a safe write (the write itself is atomic and verified), so an unwritable
 * data home must not throw here; callers get `false` and can warn.
 */
export function appendJournal (entry) {
  try {
    ensureDataDirs()
    fs.appendFileSync(path.join(DATA_DIRS.state(), 'journal.jsonl'), `${JSON.stringify({ at: nowIso(), ...entry })}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

export function recentJournal (limit = 50) {
  try {
    const text = fs.readFileSync(path.join(DATA_DIRS.state(), 'journal.jsonl'), 'utf8')
    return text.trim().split('\n').slice(-limit).reverse().map(l => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch {
    return []
  }
}

export function assertWritableDir (dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK)
  } catch (error) {
    throw new BridgeError('TDX_PERMISSION_DENIED', `目录不可写：${dir}`, { cause: error, remediation: '以有写权限的账户运行 DSH，或检查目录 ACL。' })
  }
}
