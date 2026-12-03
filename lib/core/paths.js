import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { BridgeError } from './errors.js'
import { ensureDir } from './util.js'

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'))
export const PLUGIN_VERSION = PACKAGE_JSON.version

export function dataHome () {
  return process.env.DSH_TDX_DATA
    || path.join(process.env.USERPROFILE || os.homedir(), '.dsh', 'tdx-bridge')
}

export const DATA_DIRS = {
  cache: () => path.join(dataHome(), 'cache'),
  state: () => path.join(dataHome(), 'state'),
  logs: () => path.join(dataHome(), 'logs'),
  backups: () => path.join(dataHome(), 'backups'),
  charts: () => path.join(dataHome(), 'charts'),
  screenshots: () => path.join(dataHome(), 'screenshots'),
  tmp: () => path.join(dataHome(), 'tmp'),
}

let dirsReady = false
export function ensureDataDirs () {
  if (dirsReady) return
  for (const dir of Object.values(DATA_DIRS)) ensureDir(dir())
  dirsReady = true
}

export function configFile () {
  return path.join(dataHome(), 'config.json')
}

export function readUserConfig () {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'))
  } catch {
    return {}
  }
}

const TDX_MARKERS = ['TdxW.exe', 'vipdoc', 'T0002']

export function isTdxHome (dir) {
  if (!dir || typeof dir !== 'string') return false
  const root = path.resolve(dir)
  return TDX_MARKERS.every(marker => fs.existsSync(path.join(root, marker)))
}

function runningTdxPath () {
  if (process.platform !== 'win32') return null
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p=Get-Process -Name TdxW -ErrorAction SilentlyContinue | Select-Object -First 1; if($p){$p.Path}',
    ], { encoding: 'utf8', timeout: 2500, windowsHide: true }).trim()
    return out && isTdxHome(path.dirname(out)) ? path.dirname(out) : null
  } catch {
    return null
  }
}

let locateCache = { at: 0, home: null }

/**
 * Locate the Windows TDX installation without asking the user. Every candidate
 * is verified by the presence of TdxW.exe, vipdoc and T0002.
 */
export function locateTdx ({ config = {}, refresh = false, probeProcess = true } = {}) {
  if (!refresh && locateCache.home && Date.now() - locateCache.at < 60_000) return locateCache.home
  const direct = [
    config.tdxHome,
    process.env.DSH_TDX_HOME,
    process.env.TDX_HOME,
    process.env.TDX_INSTALL_DIR,
  ].filter(Boolean)
  if (probeProcess) direct.unshift(runningTdxPath())
  const knownNames = ['new_tdx', 'tdx', 'tdxw', '通达信', 'zd_zsone', 'zd_alt', 'zd_hx', 'zd_think']
  for (const root of ['C:\\', 'D:\\', 'E:\\', 'F:\\']) {
    for (const name of knownNames) direct.push(path.join(root, name))
  }
  for (const candidate of direct) {
    if (!candidate) continue
    const resolved = path.resolve(candidate)
    if (isTdxHome(resolved)) {
      locateCache = { at: Date.now(), home: resolved }
      return resolved
    }
  }
  // Bounded one-level discovery for vendor-named folders such as zd_* or TDX*.
  for (const root of ['C:\\', 'D:\\', 'E:\\', 'F:\\']) {
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!/(tdx|通达信|zd_|tongda)/i.test(entry.name)) continue
      const candidate = path.join(root, entry.name)
      if (isTdxHome(candidate)) {
        locateCache = { at: Date.now(), home: candidate }
        return candidate
      }
    }
  }
  throw new BridgeError('TDX_NOT_FOUND', '未找到通达信安装目录（需包含 TdxW.exe、vipdoc、T0002）。', {
    remediation: '确认通达信已安装，或在 %USERPROFILE%\\.dsh\\tdx-bridge\\config.json 中设置 {"tdxHome":"D:\\\\new_tdx"}。',
  })
}

export function tdxPaths (home) {
  const root = path.resolve(home)
  return {
    root,
    exe: path.join(root, 'TdxW.exe'),
    vipdoc: path.join(root, 'vipdoc'),
    t0002: path.join(root, 'T0002'),
    blocknew: path.join(root, 'T0002', 'blocknew'),
    hqCache: path.join(root, 'T0002', 'hq_cache'),
    connectCfg: path.join(root, 'connect.cfg'),
  }
}

export function gbkText (buffer) {
  try { return new TextDecoder('gbk', { fatal: false }).decode(buffer) } catch { return buffer.toString('utf8') }
}

export function parseConnectCfg (file) {
  let text = ''
  try { text = gbkText(fs.readFileSync(file)) } catch { return [] }
  const lines = text.split(/\r?\n/)
  const hosts = new Map()
  for (const line of lines) {
    const m = line.match(/^(HostName|IPAddress|Port)(\d+)\s*=\s*(.+?)\s*$/)
    if (!m) continue
    const idx = m[2]
    const item = hosts.get(idx) || {}
    if (m[1] === 'HostName') item.name = m[3]
    if (m[1] === 'IPAddress') item.host = m[3]
    if (m[1] === 'Port') item.port = Number(m[3])
    hosts.set(idx, item)
  }
  return [...hosts.values()].filter(x => x.host && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(x.host) && Number.isFinite(x.port) && x.port > 0)
}

export function tdxProcessInfo () {
  if (process.platform !== 'win32') return { running: false }
  try {
    const raw = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p=Get-Process -Name TdxW -ErrorAction SilentlyContinue | Select-Object -First 1 Id,MainWindowTitle,MainWindowHandle,Path,StartTime; if($p){$p | ConvertTo-Json -Compress}',
    ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim()
    if (!raw) return { running: false }
    return { running: true, ...JSON.parse(raw) }
  } catch {
    return { running: false }
  }
}

export function readTextSafe (file, maxBytes = 4 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (stat.size > maxBytes) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}
