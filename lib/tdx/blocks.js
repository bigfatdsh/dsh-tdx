import fs from 'node:fs'
import path from 'node:path'
import { BridgeError } from '../core/errors.js'
import { decodeGbk, encodeGbk } from '../core/gbk.js'
import { cleanCode, marketOf, parseTdxBlockCode, tdxBlockCode } from '../core/codes.js'
import { ensureDir, hash, nowIso, randomId } from '../core/util.js'
import { DATA_DIRS, tdxProcessInfo, tdxPaths } from '../core/paths.js'
import { appendJournal } from '../core/state.js'

export const BLOCK_RECORD_SIZE = 120
export const BLOCK_NAME_SIZE = 50
export const BLOCK_FILE_SIZE = 20
export const MAX_BLOCK_CODES = 5000
export const MAX_BLOCKS = 200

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
  if (!s) throw new BridgeError('TDX_BLOCK_NOT_FOUND', '需要板块名称或文件名。')
  const exact = cfg.records.find(r => r.name === s || r.file.toLowerCase() === s.toLowerCase())
  if (exact) return exact
  const fuzzy = cfg.records.find(r => r.name.toLowerCase() === s.toLowerCase())
  if (fuzzy) return fuzzy
  throw new BridgeError('TDX_BLOCK_NOT_FOUND', `未找到板块：${s}`, {
    details: { available: cfg.records.map(r => r.name) },
  })
}

export function readBlock (home, selector) {
  const cfg = readBlockConfig(home)
  const rec = resolveBlock(cfg, selector)
  const file = safeBlkPath(cfg.blocknew, rec.file)
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    throw new BridgeError('TDX_BLOCK_FILE_MISSING', `板块文件不存在：${file}`, { cause: error })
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
    const market = marketOf(code)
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

async function buildRecord ({ name, file }) {
  const record = Buffer.alloc(BLOCK_RECORD_SIZE)
  const encoded = await encodeGbk(name)
  if (encoded.length > BLOCK_NAME_SIZE) {
    throw new BridgeError('INVALID_BLOCK_NAME', '板块名称的 GBK 编码超过 50 字节。')
  }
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

function backupFiles (paths, label) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const dir = path.join(DATA_DIRS.backups(), `${stamp}-${label}-${randomId()}`)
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
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ at: nowIso(), files: manifest }, null, 2))
  return { dir, files: manifest }
}

function writeAtomic (file, data) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${randomId('tmp')}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

function verifyFile (file, expectedHash) {
  return hash(fs.readFileSync(file)) === expectedHash
}

function assertNoExternalChange (file, stat) {
  try {
    const now = fs.statSync(file)
    if (now.size !== stat.size || Math.abs(now.mtimeMs - stat.mtimeMs) > 2) {
      throw new BridgeError('TDX_BLOCK_CONFLICT', '板块文件在读取后被通达信或其他程序修改，已中止写入。', {
        retryable: true,
        remediation: '重新运行 tdx_block action=list 获取最新状态后重试。',
      })
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error
    throw new BridgeError('TDX_BLOCK_CONFLICT', '无法确认板块文件的写入前状态。', { cause: error })
  }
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
  } else if (operation === 'add' || operation === 'remove' || operation === 'replace' || operation === 'delete' || operation === 'update') {
    if (!rec) throw new BridgeError('TDX_BLOCK_NOT_FOUND', '需要指定已存在的板块。')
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
    } else if (operation === 'update') {
      blockName = name ?? rec.name
      blockFile = sanitizeFile(file ?? rec.file, { fallbackSeed: blockName })
      if (cfg.records.some(r => r !== rec && (r.name.toLowerCase() === blockName.toLowerCase() || r.file.toUpperCase() === blockFile))) {
        throw new BridgeError('TDX_BLOCK_EXISTS', `板块名称或文件名已被占用：${blockName} / ${blockFile}`)
      }
      const newRecord = await buildRecord({ name: blockName, file: blockFile })
      finalBuffer = withRecordAt(cfg.buffer, rec.offset, newRecord)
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
    } else {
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
  return { operation, rec, finalBuffer, finalCodes, blkPath, oldBlkPath, blockName, blockFile, normalized, blkExisted }
}

function readBlockFileText (file) {
  try { return fs.readFileSync(file, 'utf8') } catch (error) {
    throw new BridgeError('TDX_BLOCK_FILE_MISSING', `板块文件不存在：${file}`, { cause: error })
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
      warnings: [],
    }
  }
  return await withLock(path.join(blockPaths(home).blocknew, 'blocknew.cfg.lock'), async () => {
    const cfg = readBlockConfig(home)
    const plan = await planMutation(home, cfg, options)
    const beforeCodes = plan.rec ? safeReadCodes(plan.rec, cfg) : []
    const changed = countChangedCodes(beforeCodes, plan.finalCodes)
    if (changed === 0 && plan.operation !== 'update' && plan.operation !== 'create') {
      return {
        ok: true, operation: plan.operation, changed: false,
        block: { name: plan.blockName, file: plan.blockFile, path: plan.blkPath },
        counts: { before: beforeCodes.length, after: plan.finalCodes?.length ?? 0 },
        warnings: ['目标板块内容已经一致，未写入文件。'],
      }
    }
    assertNoExternalChange(cfg.cfg, cfg.stat)
    const backup = backupFiles([cfg.cfg, plan.oldBlkPath, plan.blkPath].filter(Boolean), plan.operation)
    const proc = processWarnings()
    const journalBase = {
      operation: plan.operation, home, name: plan.blockName, file: plan.blockFile,
      before: beforeCodes.length, after: plan.finalCodes?.length ?? 0, backup: backup.dir,
    }
    appendJournal({ phase: 'begin', ...journalBase })
    const cfgHash = hash(plan.finalBuffer)
    let blkHash = null
    try {
      if (plan.finalCodes !== null && plan.blkPath) {
        const text = blkText(plan.finalCodes)
        blkHash = hash(text)
        writeAtomic(plan.blkPath, text)
        if (!verifyFile(plan.blkPath, blkHash)) throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', '板块 .blk 写入校验失败。')
      }
      if (plan.operation === 'delete' || (plan.oldBlkPath && plan.blkPath && plan.oldBlkPath !== plan.blkPath)) {
        try { fs.unlinkSync(plan.oldBlkPath) } catch { /* absent */ }
      }
      writeAtomic(cfg.cfg, plan.finalBuffer)
      if (!verifyFile(cfg.cfg, cfgHash)) throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', 'blocknew.cfg 写入校验失败。')
      const verifyCfg = readBlockConfig(home)
      if (plan.operation !== 'delete') {
        const written = verifyCfg.records.find(r => r.name === plan.blockName && r.file === plan.blockFile)
        if (!written) throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', '写入后无法从 blocknew.cfg 读回板块记录。')
        if (plan.finalCodes !== null) {
          const back = parseBlkText(fs.readFileSync(plan.blkPath, 'utf8')).codes
          if (back.join(',') !== plan.finalCodes.join(',')) {
            throw new BridgeError('TDX_BLOCK_VERIFY_FAILED', '写入后 .blk 代码列表与预期不一致。', {
              details: { expected: plan.finalCodes, actual: back },
            })
          }
        }
      }
    } catch (error) {
      try {
        for (const entry of backup.files) fs.copyFileSync(entry.backup, entry.source)
        // Only remove the .blk we created; a pre-existing file must survive both
        // the restore above and this cleanup.
        if (plan.operation === 'create' && plan.blkPath && !plan.blkExisted) {
          try { fs.unlinkSync(plan.blkPath) } catch { /* absent */ }
        }
      } catch (restoreError) {
        appendJournal({ phase: 'restore_failed', ...journalBase, error: String(restoreError) })
      }
      appendJournal({ phase: 'failed', ...journalBase, error: String(error) })
      if (error && typeof error === 'object') {
        error.details = { ...(error.details ?? {}), backup: backup.dir, operation: plan.operation, file: plan.blockFile }
      }
      throw error
    }
    appendJournal({ phase: 'committed', ...journalBase, cfgHash, blkHash })
    return {
      ok: true, operation: plan.operation, changed: true,
      block: { name: plan.blockName, file: plan.blockFile, path: plan.blkPath },
      counts: { before: beforeCodes.length, after: plan.finalCodes?.length ?? 0 },
      backup: backup.dir,
      verified: { cfgHash, blkHash, cfgPath: cfg.cfg, blkPath: plan.blkPath },
      ...(proc.running ? { clientReloadRequired: true, process: proc.process } : {}),
      warnings: proc.warnings,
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
  const record = await buildRecord({ name: safeName, file: safeFile })
  const result = await mutate(home, { operation: 'create', name: safeName, file: safeFile, codes, record, dryRun })
  // GBK cannot represent every character (emoji becomes "?"); warn instead of
  // silently writing a different name than the caller asked for.
  const encodedName = await encodeGbk(safeName)
  const roundTripName = decodeGbk(encodedName)
  if (roundTripName !== safeName) {
    result.warnings = [...(result.warnings ?? []), `板块名含 GBK 无法编码的字符，落盘为「${roundTripName}」。`]
  }
  return result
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
  const result = await mutate(home, { operation: 'update', target: block, name: safeName, file: safeFile, record, dryRun })
  const encodedName = await encodeGbk(safeName)
  const roundTripName = decodeGbk(encodedName)
  if (roundTripName !== safeName) {
    result.warnings = [...(result.warnings ?? []), `板块名含 GBK 无法编码的字符，落盘为「${roundTripName}」。`]
  }
  return result
}

export async function deleteBlock (home, { block, dryRun = false }) {
  return await mutate(home, { operation: 'delete', target: block, dryRun })
}

export const __internal = { buildRecord, findEmptySlot, sanitizeName, sanitizeFile, normalizeCodes, blkText }
