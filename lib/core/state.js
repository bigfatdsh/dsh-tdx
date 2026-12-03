import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from './errors.js'
import { hash, nowIso, randomId, readJsonFile, writeJsonFile, ensureDir } from './util.js'
import { DATA_DIRS, ensureDataDirs } from './paths.js'

/** Small in-memory TTL cache; values are cloned only when `clone` is set. */
export class Cache {
  constructor () {
    this.map = new Map()
  }

  get (key, { allowStale = false } = {}) {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (!allowStale && hit.expiresAt < Date.now()) {
      this.map.delete(key)
      return undefined
    }
    return hit.value
  }

  set (key, value, ttlMs) {
    if (!(ttlMs > 0)) return value
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs, at: Date.now() })
    if (this.map.size > 500) {
      const oldest = [...this.map.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) this.map.delete(oldest[0])
    }
    return value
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
  const file = diskCachePath(name)
  const data = readJsonFile(file)
  if (!data || !data.at) return null
  if (maxAgeMs && Date.now() - Date.parse(data.at) > maxAgeMs) return null
  return data.value
}

export function writeDiskCache (name, value) {
  try {
    writeJsonFile(diskCachePath(name), { at: nowIso(), value })
  } catch {
    // Cache persistence is best-effort; never let a disk failure hide live data.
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
    ensureDataDirs()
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
    try { fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8') } catch { /* surfaced by verify's missing evidence */ }
    return record
  }

  audit (entry) {
    ensureDataDirs()
    const line = JSON.stringify({ at: nowIso(), ...entry })
    try { fs.appendFileSync(this.auditFile, `${line}\n`, 'utf8') } catch { /* never fail a tool on audit I/O */ }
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

export function appendJournal (entry) {
  ensureDataDirs()
  const file = path.join(DATA_DIRS.state(), 'journal.jsonl')
  try { fs.appendFileSync(file, `${JSON.stringify({ at: nowIso(), ...entry })}\n`, 'utf8') } catch { /* best effort */ }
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
