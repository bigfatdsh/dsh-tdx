import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from '../core/errors.js'
import { decodeGbk, encodeGbk } from '../core/gbk.js'
import { cleanCode, isBoardIndex, isIndex, marketOf, parseTdxBlockCode, tdxBlockCode } from '../core/codes.js'
import { ensureDir, hash, nowIso, randomId } from '../core/util.js'
import { DATA_DIRS, tdxProcessInfo, tdxPaths } from '../core/paths.js'
import { appendJournal } from '../core/state.js'
import { tryRuntime } from '../runtime.js'

export const BLOCK_RECORD_SIZE = 120
export const BLOCK_NAME_SIZE = 50
export const BLOCK_FILE_SIZE = 20
export const MAX_BLOCK_CODES = 5000
export const MAX_BLOCKS = 200

/** Shared remediation for "the cfg record exists but its .blk file does not". */
const MISSING_BLK_HINT = '板块记录存在但 .blk 文件缺失；用 tdx_block action=list 查看「文件存在」列，必要时在通达信客户端重建该板块。'

function blockPaths (home) {
  const p = tdxPaths(home)
  return { ...p, cfg: path.join(p.blocknew, 'blocknew.cfg') }
}

// TDX itself accepts `%`, `~`, `.`, `@`, `#`, `&`, `$`, `!` and `+` in block
// file names (real examples: `60%.blk` with 138 codes, `XH30~.blk` with 537).
// A narrower whitelist made those blocks look "missing" in tdx_block list.
const BLOCK_FILE_CHARS = /^[A-Za-z0-9_()\-%~.@#&$!+]{1,20}$/

export function safeBlkPath (blocknew, file) {
  const s = String(file ?? '')
  if (!BLOCK_FILE_CHARS.test(s) || s === '.' || s === '..' || s.includes('..')) {
    throw new BridgeError('TDX_BLOCKCFG_INVALID', `板块文件名非法：${JSON.stringify(s)}`)
  }
  const root = path.resolve(blocknew)
  const target = path.resolve(root, `${s}.blk`)
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new BridgeError('TDX_BLOCKCFG_INVALID', '板块文件路径越界，已拒绝。')
  }
  return target
}

function cleanCString (buffer) {
  const i = buffer.indexOf(0)
  return decodeGbk(i >= 0 ? buffer.subarray(0, i) : buffer).trim()
}

function cleanAscii (buffer) {
  const i = buffer.indexOf(0)
  return buffer.subarray(0, i >= 0 ? i : buffer.length).toString('ascii').trim()
}

export function parseBlockConfig (buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new BridgeError('TDX_BLOCKCFG_INVALID', 'blocknew.cfg 为空。')
  }
  if (buffer.length % BLOCK_RECORD_SIZE !== 0) {
    throw new BridgeError('TDX_BLOCKCFG_INVALID', `blocknew.cfg 长度 ${buffer.length} 不是 ${BLOCK_RECORD_SIZE} 的整数倍。`, {
      remediation: '通达信版本可能改变板块配置格式；请先备份并运行 tdx_doctor。',
    })
  }
  const records = []
  const count = buffer.length / BLOCK_RECORD_SIZE
  for (let i = 0; i < count; i++) {
    const off = i * BLOCK_RECORD_SIZE
    const name = cleanCString(buffer.subarray(off, off + BLOCK_NAME_SIZE))
    const file = cleanAscii(buffer.subarray(off + BLOCK_NAME_SIZE, off + BLOCK_NAME_SIZE + BLOCK_FILE_SIZE)).replace(/\.blk$/i, '')
    if (!name && !file) continue
    records.push({ index: i, name, file, offset: off, raw: Buffer.from(buffer.subarray(off, off + BLOCK_RECORD_SIZE)) })
  }
  return records
}

export function readBlockConfig (home) {
  const p = blockPaths(home)
  let buffer
  let stat
  try {
    buffer = fs.readFileSync(p.cfg)
    stat = fs.statSync(p.cfg)
  } catch (error) {
    throw new BridgeError('TDX_BLOCKCFG_MISSING', `未找到板块配置：${p.cfg}`, {
      cause: error,
      remediation: '确认通达信/T0002/blocknew 目录存在且有读取权限。',
    })
  }
  return { ...p, buffer, records: parseBlockConfig(buffer), stat }
}

export function parseBlkText (text) {
  const codes = []
  const invalid = []
  for (const line of String(text).split(/\r?\n/)) {
    const raw = line.trim()
    if (!raw) continue
    if (/^[0-2]\d{6}$/.test(raw)) {
      codes.push(raw)
    } else if (/^\d{6}$/.test(raw)) {
      const market = marketOf(raw)
      if (market === null) invalid.push(raw)
      else codes.push(tdxBlockCode(raw, market))
    } else {
      invalid.push(raw.slice(0, 20))
    }
  }
  return { codes: [...new Set(codes)], invalid }
}

export function listBlocks (home) {
  const cfg = readBlockConfig(home)
  const blocks = cfg.records.map(rec => {
    let file = null
    try { file = safeBlkPath(cfg.blocknew, rec.file) } catch { /* malformed filename is reported below */ }
    let exists = false
    let count = null
    let invalid = 0
    let lastModified = null
    try {
      const stat = fs.statSync(file)
      const parsed = parseBlkText(fs.readFileSync(file, 'utf8'))
      exists = true
      count = parsed.codes.length
      invalid = parsed.invalid.length
      lastModified = stat.mtime.toISOString()
    } catch { /* missing file is a real, reportable state */ }
    return { index: rec.index, name: rec.name, file: rec.file, exists, count, invalid, lastModified, path: file }
  })
  return {
    cfgPath: cfg.cfg,
    recordSize: BLOCK_RECORD_SIZE,
    slots: cfg.buffer.length / BLOCK_RECORD_SIZE,
    blocks,
    warnings: blocks.filter(b => !b.exists).map(b => `板块 ${b.name} 的 .blk 文件缺失：${b.path}`),
  }
}

function resolveBlock (cfg, selector) {
  const s = String(selector ?? '').trim()
  if (!s) throw new BridgeError('TDX_BLOCK_NOT_FOUND', '需要板块名称或文件名。', {
    remediation: '用 tdx_block action=list 查看现有板块，再传板块名称或文件名（file）。',
  })
  const exact = cfg.records.find(r => r.name === s || r.file.toLowerCase() === s.toLowerCase())
  if (exact) return exact
  const fuzzy = cfg.records.find(r => r.name.toLowerCase() === s.toLowerCase())
  if (fuzzy) return fuzzy
  throw new BridgeError('TDX_BLOCK_NOT_FOUND', `未找到板块：${s}`, {
    details: { available: cfg.records.map(r => r.name) },
    remediation: `现有板块：${cfg.records.map(r => r.name).join('、') || '（无）'}；用 tdx_block action=list 核对名称或文件名后重试。`,
  })
}

export function readBlock (home, selector) {
  const cfg = readBlockConfig(home)
  const rec = resolveBlock(cfg, selector)
  const file = safeBlkPath(cfg.blocknew, rec.file)
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    throw new BridgeError('TDX_BLOCK_FILE_MISSING', `板块文件不存在：${file}`, { cause: error, remediation: MISSING_BLK_HINT })
  }
  const parsed = parseBlkText(text)
  return { ...rec, filePath: file, codes: parsed.codes, invalid: parsed.invalid, text }
}

export function sanitizeName (name) {
  const s = String(name ?? '').trim().replace(/\s+/g, ' ')
  if (!s) throw new BridgeError('INVALID_BLOCK_NAME', '板块名称不能为空。')
  if (s.length > 20) throw new BridgeError('INVALID_BLOCK_NAME', '板块名称最多 20 个字符。')
  if (/[\u0000-\u001f<>:"/\\|?*]/.test(s)) {
    throw new BridgeError('INVALID_BLOCK_NAME', '板块名称包含 Windows 文件名禁用字符。')
  }
  return s
}

export function sanitizeFile (file, { fallbackSeed = '' } = {}) {
  let s = String(file ?? '').trim().replace(/\.blk$/i, '').toUpperCase()
  if (!s) s = `DSH${hash(fallbackSeed).slice(0, 8).toUpperCase()}`
  if (!BLOCK_FILE_CHARS.test(s) || s.includes('..')) {
    throw new BridgeError('INVALID_BLOCK_FILE', '板块文件名只允许字母、数字、下划线、括号、连字符、% ~ . @ # & $ ! +，最多 20 字符。')
  }
  return s
}

export function normalizeCodes (codes) {
  const list = Array.isArray(codes) ? codes : String(codes ?? '').split(/[\s,，;；]+/)
  const out = []
  const invalid = []
  for (const item of list) {
    const raw = String(item ?? '').trim()
    if (!raw) continue
    const parsed = parseTdxBlockCode(raw)
    if (parsed) { out.push(parsed.raw); continue }
    // Honour an explicit exchange prefix: `SH000001`, `SH.000001`, `1.000001`
    // and `600000.SH` all keep their exchange. Otherwise the Shanghai index
    // collapses to Ping An Bank.
    const prefixFirst = /^(SH|SZ|BJ)[.]?(\d{6})$/i.exec(raw)
    const numericFirst = /^([012])[.](\d{6})$/.exec(raw)
    const suffixLast = prefixFirst || numericFirst ? null : /^(\d{6})\.(SH|SZ|BJ)$/i.exec(raw)
    if (prefixFirst || numericFirst || suffixLast) {
      const tag = prefixFirst ? prefixFirst[1].toUpperCase() : numericFirst ? Number(numericFirst[1]) : suffixLast[2].toUpperCase()
      const market = typeof tag === 'number' ? tag : { SH: 1, SZ: 0, BJ: 2 }[tag]
      const code = prefixFirst ? prefixFirst[2] : numericFirst ? numericFirst[2] : suffixLast[1]
      out.push(tdxBlockCode(code, market))
      continue
    }
    const code = cleanCode(raw)
    if (!code) { invalid.push(raw); continue }
    // TDX board/industry indices (880/881/999xxx) are stored in the Shanghai
    // data directory (sh880001.day, sh999999.day). marketOf() reads a leading
    // 8 as Beijing, which would put a non-existent Beijing stock in the block.
    const market = isBoardIndex(code) ? 1 : marketOf(code)
    if (market === null) { invalid.push(raw); continue }
    out.push(tdxBlockCode(code, market))
  }
  if (invalid.length) {
    throw new BridgeError('INVALID_CODE', `无法识别 ${invalid.length} 个证券代码：${invalid.slice(0, 10).join(', ')}`, {
      details: { invalid },
    })
  }
  const deduped = [...new Set(out)]
  if (deduped.length > MAX_BLOCK_CODES) {
    throw new BridgeError('TDX_BLOCK_TOO_LARGE', `单板块最多 ${MAX_BLOCK_CODES} 只证券。`)
  }
  return deduped
}

function blkText (codes) {
  return codes.length ? `${codes.join('\r\n')}\r\n` : ''
}

/**
 * Encode a block name and prove it reads back unchanged. blocknew.cfg stores
 * names as GBK, so a character the code page cannot represent lands as "?".
 * That used to surface as TDX_BLOCK_VERIFY_FAILED ("cannot read the record
 * back") after a write and a rollback; refuse up front with zero writes.
 */
async function encodeGbkName (name) {
  const encoded = await encodeGbk(name)
  if (decodeGbk(encoded) === name) return encoded
  const unsupported = []
  for (const ch of name) {
    if (ch === '?') continue
    const bytes = await encodeGbk(ch)
    // .NET replaces every unencodable UTF-16 unit with "?", so an emoji (a
    // surrogate pair) comes back as two 0x3F bytes, not one.
    if (bytes.length > 0 && bytes.every(byte => byte === 0x3f)) unsupported.push(ch)
  }
  const reason = unsupported.length
    ? `板块名含 GBK 无法表示的字符：${unsupported.join(' ')}`
    : '板块名含 GBK 编码后无法原样读回的字符'
  throw new BridgeError('INVALID_BLOCK_NAME', `${reason}，未写入任何文件。`, {
    remediation: '通达信板块名按 GBK 保存，只能使用中文、英文、数字和常见符号；请去掉 emoji、生僻字或特殊符号后重试。',
    details: { name, unsupported, encodedAs: decodeGbk(encoded) },
  })
}

async function buildRecord ({ name, file }) {
  const encoded = await encodeGbkName(name)
  if (encoded.length > BLOCK_NAME_SIZE) {
    throw new BridgeError('INVALID_BLOCK_NAME', '板块名称的 GBK 编码超过 50 字节。')
  }
  const record = Buffer.alloc(BLOCK_RECORD_SIZE)
  encoded.copy(record, 0)
  Buffer.from(file, 'ascii').copy(record, BLOCK_NAME_SIZE, 0, BLOCK_FILE_SIZE)
  return record
}

function findEmptySlot (buffer) {
  const count = buffer.length / BLOCK_RECORD_SIZE
  for (let i = 0; i < count; i++) {
    const off = i * BLOCK_RECORD_SIZE
    let empty = true
    for (let j = 0; j < BLOCK_NAME_SIZE + BLOCK_FILE_SIZE; j++) {
      if (buffer[off + j] !== 0) { empty = false; break }
    }
    if (empty) return i
  }
  return null
}

function withNewSlot (buffer, record) {
  const slot = findEmptySlot(buffer)
  if (slot !== null) {
    const out = Buffer.from(buffer)
    record.copy(out, slot * BLOCK_RECORD_SIZE)
    return out
  }
  return Buffer.concat([buffer, record])
}

function withRecordAt (buffer, offset, record) {
  const out = Buffer.from(buffer)
  record.copy(out, offset)
  return out
}

function withSlotRemoved (buffer, offset) {
  const records = []
  for (let off = 0; off < buffer.length; off += BLOCK_RECORD_SIZE) {
    if (off === offset) continue
    records.push(buffer.subarray(off, off + BLOCK_RECORD_SIZE))
  }
  return records.length ? Buffer.concat(records) : Buffer.alloc(0)
}

let processMutex = Promise.resolve()

async function withLock (lockFile, fn) {
  const run = async () => {
    ensureDir(path.dirname(lockFile))
    let fd
    const started = Date.now()
    while (fd === undefined) {
      try {
        fd = fs.openSync(lockFile, 'wx')
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }))
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        try {
          const stat = fs.statSync(lockFile)
          if (Date.now() - stat.mtimeMs > 30_000) { fs.unlinkSync(lockFile); continue }
        } catch { /* lock disappeared */ }
        if (Date.now() - started > 15_000) {
          throw new BridgeError('TDX_BLOCK_LOCK_TIMEOUT', '等待板块文件锁超时。', { retryable: true })
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    try {
      return await fn()
    } finally {
      try { fs.closeSync(fd) } catch { /* ignore */ }
      try { fs.unlinkSync(lockFile) } catch { /* ignore */ }
    }
  }
  const next = processMutex.then(run, run)
  processMutex = next.catch(() => {})
  return next
}

function backupFiles (paths, label, blockFile) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  // The block stem is part of the directory name so retention can group
  // backups per block without opening every manifest.
  const dir = path.join(DATA_DIRS.backups(), `${stamp}-${label}__${blockFile}__${randomId()}`)
  try {
    ensureDir(dir)
    const manifest = []
    for (const file of paths) {
      try {
        const stat = fs.statSync(file)
        if (!stat.isFile()) continue
        const target = path.join(dir, path.basename(file))
        fs.copyFileSync(file, target)
        manifest.push({ source: file, backup: target, size: stat.size })
      } catch { /* missing file is fine for create */ }
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ at: nowIso(), operation: label, block: { file: blockFile }, files: manifest }, null, 2))
    return { dir, files: manifest }
  } catch (error) {
    // A half-written backup must not survive as a restore point.
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    throw error
  }
}

/** `20261211071523-create__ZXG__m1abc…` — the shape this module creates. */
const BACKUP_DIR_V2 = /^\d{14}-[a-z]+__(.+)__[a-z0-9]+$/i
/** Pre-0.17 backups: `20261211071523-create-m1abc…`. */
const BACKUP_DIR_V1 = /^\d{14}-.+-[a-z0-9]+$/i
/** The plugin's own temp files: `<name>.<pid>.<id>.tmp`. */
const STALE_TMP = /\.\d+\.[a-z0-9]+\.tmp$/i

export const DEFAULT_BACKUP_RETENTION = Object.freeze({ keep: 50, days: 30 })

function clampInt (value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/**
 * Retention policy: per block, keep the newest `keep` backups that are also
 * younger than `days` (the stricter of the two wins). Configurable through the
 * plugin config (`backupKeep`, `backupKeepDays`) or the environment
 * (`DSH_TDX_BACKUP_KEEP`, `DSH_TDX_BACKUP_KEEP_DAYS`).
 */
function retentionPolicy () {
  let raw = {}
  try { raw = tryRuntime()?.config?.merged?.() ?? {} } catch { raw = {} }
  const pick = (...values) => values.find(value => value !== undefined && value !== null && value !== '')
  return {
    keep: clampInt(pick(process.env.DSH_TDX_BACKUP_KEEP, raw.backupKeep, raw.backupRetentionCount), 1, 1000, DEFAULT_BACKUP_RETENTION.keep),
    days: clampInt(pick(process.env.DSH_TDX_BACKUP_KEEP_DAYS, raw.backupKeepDays, raw.backupRetentionDays), 1, 3650, DEFAULT_BACKUP_RETENTION.days),
  }
}

/**
 * Which block a backup belongs to, or `null` when the directory is not one of
 * ours. The current name shape carries the block stem, so it needs no read;
 * pre-0.17 names are grouped through their manifest, which also proves the
 * directory was written by this module.
 */
function backupGroup (name, dir) {
  const v2 = BACKUP_DIR_V2.exec(name)
  if (v2) return v2[1].toUpperCase()
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files)) return null
    if (manifest.block?.file) return String(manifest.block.file).toUpperCase()
    const blk = manifest.files.map(entry => path.basename(String(entry.source ?? ''))).find(base => /\.blk$/i.test(base))
    if (blk) return blk.replace(/\.blk$/i, '').toUpperCase()
  } catch { return null }
  return ''
}

function backupTime (name, dir) {
  try { return fs.statSync(dir).mtimeMs } catch { return 0 }
}

/**
 * Delete backups that fall outside the retention policy: per block, the newest
 * `keep` that are also younger than `days`. The backup of the operation that
 * just ran (`keepDir`) is protected and counted, so a block ends up with at
 * most `keep` backups. Only directories this module created are considered:
 * the current name shape, or a legacy name with a manifest this module wrote.
 */
function pruneBackups (keepDir) {
  const root = DATA_DIRS.backups()
  const { keep, days } = retentionPolicy()
  const cutoff = Date.now() - days * 86_400_000
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return { removed: 0, kept: 0, keep, days } }
  const groups = new Map()
  const keepResolved = keepDir ? path.resolve(keepDir) : null
  for (const entry of entries) {
    if (!entry.isDirectory() || !(BACKUP_DIR_V2.test(entry.name) || BACKUP_DIR_V1.test(entry.name))) continue
    const dir = path.join(root, entry.name)
    const group = backupGroup(entry.name, dir)
    if (group === null) continue
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push({ dir, name: entry.name, at: backupTime(entry.name, dir), protected: keepResolved !== null && path.resolve(dir) === keepResolved })
  }
  let removed = 0
  let kept = 0
  for (const list of groups.values()) {
    list.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name))
    for (const [index, item] of list.entries()) {
      if (item.protected || (index < keep && item.at >= cutoff)) { kept += 1; continue }
      try { fs.rmSync(item.dir, { recursive: true, force: true }); removed += 1 } catch { /* keep counting the rest */ }
    }
  }
  return { removed, kept, keep, days }
}

/**
 * Remove temp files left by an interrupted write. Called under the block lock,
 * where no other bridge process is mid-write, so anything matching is stale.
 */
function sweepStaleTmp (dir) {
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 0 }
  let removed = 0
  for (const name of names) {
    if (!STALE_TMP.test(name)) continue
    try { fs.unlinkSync(path.join(dir, name)); removed += 1 } catch { /* in use or already gone */ }
  }
  return removed
}

/**
 * Atomic replace. `recheck` runs immediately before the rename: an external
 * write that landed while the temp file was being written must not be
 * overwritten, so a failed check aborts with the temp file removed and nothing
 * renamed.
 */
function writeAtomic (file, data, recheck = null) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${randomId()}.tmp`
  try {
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (recheck) recheck()
    fs.renameSync(tmp, file)
  } catch (error) {
    // The temp file is never the source of truth; a failed write must not
    // leave it behind for the next sweep (or for TDX) to trip over.
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean */ }
    throw error
  }
}

function verifyFile (file, expectedHash) {
  return hash(fs.readFileSync(file)) === expectedHash
}

/**
 * `stat === null` means the file did not exist when the plan was made and must
 * still not exist (a `create` must never clobber a .blk that appeared since).
 */
function assertNoExternalChange (file, stat) {
  const label = path.basename(file)
  try {
    const now = fs.statSync(file)
    if (!stat) {
      throw new BridgeError('TDX_BLOCK_CONFLICT', `板块文件在读取后被其他程序新建：${label}，已中止写入。`, {
        retryable: true,
        remediation: '重新运行 tdx_block action=list 获取最新状态后重试。',
      })
    }
    if (now.size !== stat.size || Math.abs(now.mtimeMs - stat.mtimeMs) > 2) {
      throw new BridgeError('TDX_BLOCK_CONFLICT', `板块文件在读取后被通达信或其他程序修改：${label}，已中止写入。`, {
        retryable: true,
        remediation: '重新运行 tdx_block action=list 获取最新状态后重试。',
      })
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error
    if (!stat && error?.code === 'ENOENT') return
    throw new BridgeError('TDX_BLOCK_CONFLICT', `无法确认板块文件的写入前状态：${label}。`, { cause: error })
  }
}

function statOf (file) {
  try { return fs.statSync(file) } catch { return null }
}

function processWarnings () {
  const proc = tdxProcessInfo()
  if (!proc.running) return { running: false, warnings: [] }
  return {
    running: true,
    process: proc,
    warnings: [
      '通达信正在运行：文件已安全写入并校验，但客户端可能在退出时用内存数据覆盖板块文件。',
      '建议关闭并重新打开通达信后核对板块；若客户端显示旧内容，请勿在客户端内再次保存旧板块。',
    ],
    clientReloadRequired: true,
  }
}

async function planMutation (home, cfg, options) {
  const { operation, target, codes = [], record, name, file } = options
  const normalized = normalizeCodes(codes)
  // `replace` with no codes silently wiped the whole block. Mutations that
  // change membership require an explicit non-empty list; clearing is `delete`.
  if (['add', 'remove', 'replace'].includes(operation) && !normalized.length) {
    throw new BridgeError('INVALID_ARGS', `${operation} 需要非空 codes；清空板块请用 delete，或用 replace 明确给出新列表。`, {
      remediation: '示例：tdx_block {action:"replace", block:"板块名", codes:["600000","000001"]}',
    })
  }
  let rec = null
  if (target !== undefined && target !== null) rec = resolveBlock(cfg, target)
  let finalBuffer = Buffer.from(cfg.buffer)
  let finalCodes = null
  let blkPath = null
  let oldBlkPath = null
  let blkExisted = false
  let blockName = rec?.name ?? name
  let blockFile = rec?.file ?? null
  // Files whose state the write depends on: `watched` must be unchanged since
  // they were read, `absent` must still not exist when the write happens.
  const watched = []
  const absent = []

  if (operation === 'create') {
    if (!name) throw new BridgeError('INVALID_BLOCK_NAME', '创建板块需要名称。')
    if (cfg.records.some(r => r.name.toLowerCase() === name.toLowerCase())) {
      throw new BridgeError('TDX_BLOCK_EXISTS', `板块已存在：${name}`)
    }
    blockFile = sanitizeFile(file, { fallbackSeed: name })
    if (cfg.records.some(r => r.file.toUpperCase() === blockFile)) {
      throw new BridgeError('TDX_BLOCK_EXISTS', `板块文件名已存在：${blockFile}`)
    }
    if (cfg.buffer.length / BLOCK_RECORD_SIZE >= MAX_BLOCKS) {
      throw new BridgeError('TDX_BLOCK_LIMIT', `板块数量已达上限 ${MAX_BLOCKS}。`)
    }
    finalBuffer = withNewSlot(cfg.buffer, record)
    finalCodes = normalized
    blockName = name
    blkPath = safeBlkPath(cfg.blocknew, blockFile)
    blkExisted = fs.existsSync(blkPath)
    // Never clobber a .blk that already exists on disk but is not described by
    // blocknew.cfg (e.g. the user's own zxg.blk). It was overwritten and then
    // deleted by the rollback path.
    if (blkExisted) {
      throw new BridgeError('TDX_BLOCK_FILE_EXISTS', `板块文件已存在：${path.basename(blkPath)}`, {
        remediation: '换一个 file 名，或先在通达信中处理该板块文件；插件不会覆盖已有的 .blk。',
        details: { file: blockFile, path: blkPath },
      })
    }
    absent.push(blkPath)
  } else if (operation === 'add' || operation === 'remove' || operation === 'replace' || operation === 'delete' || operation === 'update') {
    if (!rec) throw new BridgeError('TDX_BLOCK_NOT_FOUND', '需要指定已存在的板块。', {
      remediation: `现有板块：${cfg.records.map(r => r.name).join('、') || '（无）'}；用 tdx_block action=list 核对后再操作。`,
    })
    blockFile = rec.file
    blockName = rec.name
    blkPath = safeBlkPath(cfg.blocknew, blockFile)
    oldBlkPath = blkPath
    if (operation === 'delete') {
      if (cfg.records.length <= 1) {
        throw new BridgeError('TDX_BLOCK_LAST', '不能删除最后一个板块；通达信需要至少保留一个板块记录。')
      }
      finalBuffer = withSlotRemoved(cfg.buffer, rec.offset)
      finalCodes = null
      blkPath = null
      watched.push({ file: oldBlkPath, stat: statOf(oldBlkPath) })
    } else if (operation === 'update') {
      blockName = name ?? rec.name
      blockFile = sanitizeFile(file ?? rec.file, { fallbackSeed: blockName })
      if (cfg.records.some(r => r !== rec && (r.name.toLowerCase() === blockName.toLowerCase() || r.file.toUpperCase() === blockFile))) {
        throw new BridgeError('TDX_BLOCK_EXISTS', `板块名称或文件名已被占用：${blockName} / ${blockFile}`)
      }
      const newRecord = await buildRecord({ name: blockName, file: blockFile })
      finalBuffer = withRecordAt(cfg.buffer, rec.offset, newRecord)
      watched.push({ file: blkPath, stat: statOf(blkPath) })
      const oldText = readBlockFileText(blkPath)
      finalCodes = parseBlkText(oldText).codes
      blkPath = safeBlkPath(cfg.blocknew, blockFile)
      // Renaming/bootstraping onto an existing .blk (e.g. the user's own
      // zxg.blk) must not overwrite it — `create` already refuses, so `update`
      // must behave the same way.
      if (blkPath !== oldBlkPath && fs.existsSync(blkPath)) {
        throw new BridgeError('TDX_BLOCK_FILE_EXISTS', `目标板块文件已存在：${path.basename(blkPath)}`, {
          remediation: '换一个 file 名后再 rename/update；插件不会覆盖未被 blocknew.cfg 登记的 .blk。',
          details: { file: blockFile, path: blkPath },
        })
      }
      if (blkPath !== oldBlkPath) absent.push(blkPath)
    } else {
      watched.push({ file: blkPath, stat: statOf(blkPath) })
      const existingCodes = parseBlkText(readBlockFileText(blkPath)).codes
      if (operation === 'add') finalCodes = [...new Set([...existingCodes, ...normalized])]
      if (operation === 'replace') finalCodes = normalized
      if (operation === 'remove') {
        const removeSet = new Set(normalized)
        finalCodes = existingCodes.filter(c => !removeSet.has(c))
      }
      if (finalCodes.length > MAX_BLOCK_CODES) {
        throw new BridgeError('TDX_BLOCK_TOO_LARGE', `单板块最多 ${MAX_BLOCK_CODES} 只证券。`)
      }
    }
  } else {
    throw new BridgeError('INVALID_ARGS', `未知板块操作：${operation}`)
  }
  return { operation, rec, finalBuffer, finalCodes, blkPath, oldBlkPath, blockName, blockFile, normalized, blkExisted, watched, absent }
}

function readBlockFileText (file) {
  try { return fs.readFileSync(file, 'utf8') } catch (error) {
    throw new BridgeError('TDX_BLOCK_FILE_MISSING', `板块文件不存在：${file}`, { cause: error, remediation: MISSING_BLK_HINT })
  }
}

function countChangedCodes (before, after) {
  if (before === null || after === null) return before === after ? 0 : null
  const a = new Set(before ?? [])
  const b = new Set(after ?? [])
  let changed = 0
  for (const x of a) if (!b.has(x)) changed += 1
  for (const x of b) if (!a.has(x)) changed += 1
  return changed
}

function indexCodesOf (codes) {
  if (!Array.isArray(codes)) return []
  return codes.filter(raw => {
    const parsed = parseTdxBlockCode(raw)
    return parsed ? isIndex(parsed.code, parsed.market) || isBoardIndex(parsed.code) : false
  })
}

/**
 * Indices in a block are written the way TDX itself stores them (market digit
 * + six digits, e.g. the client's own zxg.blk holds 1999999 for the Shanghai
 * composite), but they are outside the plugin's A-share stock scope: say so
 * instead of leaving the user to discover it in the client.
 */
function indexWarnings (codes, dryRun) {
  const indexes = indexCodesOf(codes)
  if (!indexes.length) return []
  const preview = indexes.slice(0, 5).map(raw => {
    const parsed = parseTdxBlockCode(raw)
    return `${parsed.market === 1 ? 'SH' : parsed.market === 2 ? 'BJ' : 'SZ'}${parsed.code}`
  }).join('、')
  return [`板块含 ${indexes.length} 个指数代码（${preview}${indexes.length > 5 ? ' 等' : ''}）：${dryRun ? '预演结果将' : '已'}按通达信原生 7 位格式写入${dryRun ? '' : '并逐条回读校验'}；本插件只适配 A 股股票，请在通达信客户端的板块列表中确认显示。`]
}

function tmpWarning (count) {
  return `已清理 ${count} 个残留临时文件（上次写入被中断所致）。`
}

function journalWarning () {
  return '板块写入日志（journal）未能落盘：插件数据目录不可写；本次写入仍会完成并校验。'
}

async function mutate (home, options) {
  if (options.dryRun) {
    const cfg = readBlockConfig(home)
    const plan = await planMutation(home, cfg, options)
    const beforeCodes = plan.rec ? safeReadCodes(plan.rec, cfg) : []
    return {
      ok: true,
      operation: plan.operation,
      dryRun: true,
      block: { name: plan.blockName, file: plan.blockFile, path: plan.blkPath },
      counts: { before: beforeCodes.length, after: plan.finalCodes?.length ?? 0 },
      changedCodes: countChangedCodes(beforeCodes, plan.finalCodes),
      codes: plan.finalCodes,
      warnings: indexWarnings(plan.finalCodes, true),
    }
  }
  return await withLock(path.join(blockPaths(home).blocknew, 'blocknew.cfg.lock'), async () => {
    // Under the lock no other bridge process is mid-write, so any temp file
    // left by an interrupted write is stale and safe to remove.
    const sweptTmp = sweepStaleTmp(blockPaths(home).blocknew)
    const cfg = readBlockConfig(home)
    const plan = await planMutation(home, cfg, options)
    const beforeCodes = plan.rec ? safeReadCodes(plan.rec, cfg) : []
    const changed = countChangedCodes(beforeCodes, plan.finalCodes)
    if (changed === 0 && plan.operation !== 'update' && plan.operation !== 'create') {
      return {
        ok: true, operation: plan.operation, changed: false,
        block: { name: plan.blockName, file: plan.blockFile, path: plan.blkPath },
        counts: { before: beforeCodes.length, after: plan.finalCodes?.length ?? 0 },
        warnings: ['目标板块内容已经一致，未写入文件。', ...(sweptTmp ? [tmpWarning(sweptTmp)] : [])],
      }
    }
    // Everything the plan was built from must still be what was read. Only the
    // cfg was checked before, so a concurrent .blk edit used to be overwritten.
    assertNoExternalChange(cfg.cfg, cfg.stat)
    for (const item of plan.watched) assertNoExternalChange(item.file, item.stat)
    for (const file of plan.absent) assertNoExternalChange(file, null)
    let backup
    try {
      backup = backupFiles([cfg.cfg, plan.oldBlkPath, plan.blkPath].filter(Boolean), plan.operation, plan.blockFile)
    } catch (error) {
      throw new BridgeError('TDX_BLOCK_BACKUP_FAILED', '无法创建板块备份，已中止写入（未改动任何板块文件）。', {
        cause: error,
        remediation: '检查插件数据目录（%USERPROFILE%\\.dsh\\tdx-bridge\\backups 或 DSH_TDX_DATA）的写权限和磁盘空间后重试。',
      })
    }
    const proc = processWarnings()
    const warnings = [...proc.warnings, ...indexWarnings(plan.finalCodes, false)]
    if (sweptTmp) warnings.push(tmpWarning(sweptTmp))
    const journalBase = {
      operation: plan.operation, home, name: plan.blockName, file: plan.blockFile,
      before: beforeCodes.length, after: plan.finalCodes?.length ?? 0, backup: backup.dir,
    }
    if (!appendJournal({ phase: 'begin', ...journalBase })) warnings.push(journalWarning())
    const cfgHash = hash(plan.finalBuffer)
    let blkHash = null
    // What this operation really replaced or removed. A rollback restores only
    // these, so a file nobody renamed over (e.g. a .blk another program just
    // appended to) keeps that external change.
    const written = new Map()
    const unlinked = new Set()
    const plannedStat = file => {
      if (file === cfg.cfg) return cfg.stat
      return plan.watched.find(item => item.file === file)?.stat ?? null
    }
    const lastMoment = file => () => assertNoExternalChange(file, plannedStat(file))
    try {
      if (plan.finalCodes !== null && plan.blkPath) {
        const text = blkText(plan.finalCodes)
        blkHash = hash(text)
        writeAtomic(plan.blkPath, text, lastMoment(plan.blkPath))
        written.set(plan.blkPath, plannedStat(plan.blkPath) !== null)
        if (!verifyFile(plan.blkPath, blkHash)) throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', '板块 .blk 写入校验失败。')
      }
      if (plan.operation === 'delete' || (plan.oldBlkPath && plan.blkPath && plan.oldBlkPath !== plan.blkPath)) {
        try { fs.unlinkSync(plan.oldBlkPath); unlinked.add(plan.oldBlkPath) } catch { /* absent */ }
      }
      writeAtomic(cfg.cfg, plan.finalBuffer, lastMoment(cfg.cfg))
      written.set(cfg.cfg, true)
      if (!verifyFile(cfg.cfg, cfgHash)) throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', 'blocknew.cfg 写入校验失败。')
      const verifyCfg = readBlockConfig(home)
      if (plan.operation !== 'delete') {
        const writtenRecord = verifyCfg.records.find(r => r.name === plan.blockName && r.file === plan.blockFile)
        if (!writtenRecord) {
          throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', '写入后无法从 blocknew.cfg 读回板块记录。', {
            details: { name: plan.blockName, file: plan.blockFile, readBack: verifyCfg.records.slice(0, 20).map(r => ({ name: r.name, file: r.file })) },
          })
        }
        if (plan.finalCodes !== null) {
          // Compare entry by entry: a block that comes back empty (or with a
          // single dropped code) must never be reported as written.
          const back = parseBlkText(fs.readFileSync(plan.blkPath, 'utf8')).codes
          const backSet = new Set(back)
          const missing = plan.finalCodes.filter(code => !backSet.has(code))
          if (missing.length) {
            throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', `写入后回读缺少 ${missing.length} 个代码：${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ' …' : ''}；已回滚。`, {
              remediation: '板块文件可能被通达信客户端或其他程序同时改写；关闭客户端后重新 list 并 dryRun 再试。',
              details: { missing: missing.slice(0, 200), missingCount: missing.length, expectedCount: plan.finalCodes.length, actualCount: back.length },
            })
          }
          if (back.join(',') !== plan.finalCodes.join(',')) {
            throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', '写入后 .blk 代码顺序或数量与预期不一致，已回滚。', {
              details: { expectedCount: plan.finalCodes.length, actualCount: back.length },
            })
          }
        }
      }
    } catch (error) {
      try {
        // Restore only what was actually replaced (from the backup) or removed;
        // a .blk this operation created is deleted again. Nothing else is
        // touched, so a concurrent external change survives the rollback.
        const restore = file => {
          const copy = backup.files.find(entry => path.resolve(entry.source) === path.resolve(file))
          if (copy) fs.copyFileSync(copy.backup, file)
        }
        for (const [file, existedBefore] of written) {
          if (existedBefore) restore(file)
          else { try { fs.unlinkSync(file) } catch { /* absent */ } }
        }
        for (const file of unlinked) restore(file)
      } catch (restoreError) {
        appendJournal({ phase: 'restore_failed', ...journalBase, error: String(restoreError) })
      }
      appendJournal({ phase: 'failed', ...journalBase, error: String(error) })
      // A raw fs failure (locked file, permissions) must not reach the model as
      // an untyped English error; the rollback above already ran.
      const failure = error instanceof BridgeError
        ? error
        : new BridgeError('TDX_BLOCK_WRITE_FAILED', `板块文件写入失败，已回滚：${error?.message ?? error}`, {
          cause: error,
          remediation: '确认通达信客户端没有占用该文件、目录可写且磁盘空间充足后重试。',
        })
      failure.details = { ...(failure.details ?? {}), backup: backup.dir, operation: plan.operation, file: plan.blockFile }
      throw failure
    }
    if (!appendJournal({ phase: 'committed', ...journalBase, cfgHash, blkHash })) warnings.push(journalWarning())
    // Retention runs only after a committed write; the backup of this
    // operation and the one a rollback may still need are never pruned.
    let backupRetention = { removed: 0, kept: 0, ...retentionPolicy() }
    try { backupRetention = pruneBackups(backup.dir) } catch { warnings.push('旧备份清理失败（不影响本次写入）。') }
    return {
      ok: true, operation: plan.operation, changed: true,
      block: { name: plan.blockName, file: plan.blockFile, path: plan.blkPath },
      counts: { before: beforeCodes.length, after: plan.finalCodes?.length ?? 0 },
      backup: backup.dir,
      backupRetention,
      verified: { cfgHash, blkHash, cfgPath: cfg.cfg, blkPath: plan.blkPath },
      ...(proc.running ? { clientReloadRequired: true, process: proc.process } : {}),
      warnings,
    }
  })
}

function safeReadCodes (rec, cfg) {
  try { return parseBlkText(fs.readFileSync(safeBlkPath(cfg.blocknew, rec.file), 'utf8')).codes } catch { return [] }
}

export async function createBlock (home, { name, codes = [], file = null, dryRun = false }) {
  const safeName = sanitizeName(name)
  // An empty create produced a 0→0 "success" record; require membership.
  if (!normalizeCodes(codes).length) {
    throw new BridgeError('INVALID_ARGS', '创建板块需要至少一个代码；空板块请用 create 后再 add。', {
      remediation: '示例：tdx_block {action:"create", name:"自选", codes:["600000","000001"]}',
    })
  }
  const safeFile = sanitizeFile(file, { fallbackSeed: safeName })
  // buildRecord proves the name survives GBK before anything is planned or
  // written, so an emoji name is refused with zero writes instead of failing
  // the post-write read-back.
  const record = await buildRecord({ name: safeName, file: safeFile })
  return await mutate(home, { operation: 'create', name: safeName, file: safeFile, codes, record, dryRun })
}

export async function addToBlock (home, { block, codes, dryRun = false }) {
  return await mutate(home, { operation: 'add', target: block, codes, dryRun })
}

export async function removeFromBlock (home, { block, codes, dryRun = false }) {
  return await mutate(home, { operation: 'remove', target: block, codes, dryRun })
}

export async function replaceBlock (home, { block, codes, dryRun = false }) {
  return await mutate(home, { operation: 'replace', target: block, codes, dryRun })
}

export async function renameBlock (home, { block, name, file = null, dryRun = false }) {
  const cfg = readBlockConfig(home)
  const rec = resolveBlock(cfg, block)
  const safeName = sanitizeName(name ?? rec.name)
  const safeFile = sanitizeFile(file ?? rec.file, { fallbackSeed: safeName })
  const record = await buildRecord({ name: safeName, file: safeFile })
  return await mutate(home, { operation: 'update', target: block, name: safeName, file: safeFile, record, dryRun })
}

export async function deleteBlock (home, { block, dryRun = false }) {
  return await mutate(home, { operation: 'delete', target: block, dryRun })
}

export const __internal = {
  buildRecord, findEmptySlot, sanitizeName, sanitizeFile, normalizeCodes, blkText,
  encodeGbkName, pruneBackups, retentionPolicy, sweepStaleTmp, indexCodesOf,
}
