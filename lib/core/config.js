import path from 'node:path'
import { dataHome, ensureDataDirs, readUserConfig, PACKAGE_JSON } from './paths.js'
import { nowIso } from './util.js'

function clampInt (value, min, max, fallback) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.max(min, Math.min(max, Math.round(numeric)))
}

export class Config {
  constructor (raw = {}) {
    this.raw = raw
    this.tdxHome = raw.tdxHome || ''
    this.serverHost = raw.serverHost || ''
    this.serverPort = clampInt(raw.serverPort, 1, 65535, 7709)
    this.preferredProvider = raw.preferredProvider || 'tdx'
    this.screenMaxCandidates = clampInt(raw.screenMaxCandidates, 50, 5000, 600)
    // Pool size, and half the screen worker count. Six connections made the
    // technical stage of `tdx_screen` connection-bound (600 candidates x two
    // round trips at ~50ms each); ten measured 5.3-6.1s against 8.8-9.4s.
    this.screenConcurrency = clampInt(raw.screenConcurrency, 1, 12, 10)
    this.logLevel = raw.logLevel || 'info'
    this.cacheDir = path.join(dataHome(), 'cache')
    this.stateDir = path.join(dataHome(), 'state')
    this.version = PACKAGE_JSON.version
    this.startedAt = nowIso()
    ensureDataDirs()
  }

  merged () {
    return { ...this.raw, ...readUserConfig() }
  }

  /**
   * Hot-reload from the user file. Every value goes through the same clamp as
   * the constructor: a hand-edited `"screenConcurrency": "abc"` used to become
   * NaN, turn the pool size into NaN and make every protocol call fail with
   * TDX_POOL_TIMEOUT.
   */
  refreshFromUserFile () {
    const merged = this.merged()
    if (merged.tdxHome !== undefined) this.tdxHome = String(merged.tdxHome ?? '')
    if (merged.serverHost !== undefined) this.serverHost = String(merged.serverHost ?? '')
    if (merged.serverPort !== undefined) this.serverPort = clampInt(merged.serverPort, 1, 65535, this.serverPort)
    if (merged.preferredProvider !== undefined) {
      this.preferredProvider = ['tdx', 'eastmoney', 'xueqiu'].includes(merged.preferredProvider) ? merged.preferredProvider : this.preferredProvider
    }
    if (merged.screenMaxCandidates !== undefined) {
      this.screenMaxCandidates = clampInt(merged.screenMaxCandidates, 50, 5000, this.screenMaxCandidates)
    }
    if (merged.screenConcurrency !== undefined) {
      this.screenConcurrency = clampInt(merged.screenConcurrency, 1, 12, this.screenConcurrency)
    }
    if (merged.logLevel !== undefined) this.logLevel = String(merged.logLevel || this.logLevel)
    return this
  }
}

export function createConfig (raw) {
  return new Config(raw).refreshFromUserFile()
}
