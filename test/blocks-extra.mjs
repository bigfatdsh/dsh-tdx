#!/usr/bin/env node
/**
 * Regression suite for block write safety, startup side effects and the LRU
 * cache (0.17.0).
 *
 * Self-contained by design: it builds a fake TDX home from a snapshot of a real
 * `T0002/blocknew` directory (or a synthetic seed when the snapshot is absent),
 * points the bridge at it through `config.tdxHome`, never touches a real TDX
 * installation, restores the fake directory byte-for-byte at the end and exits
 * 1 when any check fails.
 *
 * Run: node test/blocks-extra.mjs
 * Optional env:
 *   DSH_TDX_BLOCK_SNAPSHOT  source blocknew directory (default: the audit snapshot)
 *   DSH_TDX_TEST_DATA       data home for the run (default: a temp directory)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href)

const TMP = path.join(os.tmpdir(), `dsh-tdx-blocks-extra-${process.pid}`)
const DATA = process.env.DSH_TDX_TEST_DATA ?? path.join(TMP, 'data')
const FAKE = path.join(TMP, 'fake-tdx')
const SEED = path.join(TMP, 'seed')
const BLOCKNEW = path.join(FAKE, 'T0002', 'blocknew')
const SNAPSHOT = process.env.DSH_TDX_BLOCK_SNAPSHOT ?? 'D:/dsh/开发/_audit9/snap_blocknew'

process.env.DSH_TDX_DATA = DATA
process.env.TDX_HOME = FAKE

const blocks = await load('lib/tdx/blocks.js')
const paths = await load('lib/core/paths.js')
const stateMod = await load('lib/core/state.js')
const configMod = await load('lib/core/config.js')
const runtimeMod = await load('lib/runtime.js')
const jsonMod = await load('lib/core/json.js')
const { blockTool } = await load('lib/tools/block.js')
const { SKILL } = await load('lib/skill.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
// Captured before any test patches `fs.statSync`, so the state snapshots below
// never count as "a call the bridge made" in the conflict-injection cases.
const nativeStat = fs.statSync

// ── fake TDX home ────────────────────────────────────────────────────────────
function walk (dir, base = dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(abs, base))
    else out.push({ name: path.relative(base, abs).replaceAll('\\', '/'), abs })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function stateOf (dir) {
  const files = {}
  for (const f of walk(dir)) files[f.name] = { sha256: sha(f.abs), size: nativeStat(f.abs).size }
  return files
}

function deltaOf (before, after) {
  const added = Object.keys(after).filter(n => !(n in before))
  const removed = Object.keys(before).filter(n => !(n in after))
  const changed = Object.keys(before).filter(n => n in after && before[n].sha256 !== after[n].sha256)
  return { added, removed, changed }
}

function buildFakeHome () {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(BLOCKNEW, { recursive: true })
  fs.mkdirSync(path.join(FAKE, 'vipdoc'), { recursive: true })
  fs.writeFileSync(path.join(FAKE, 'TdxW.exe'), '')
  fs.mkdirSync(SEED, { recursive: true })
  const useSnapshot = fs.existsSync(SNAPSHOT) && fs.statSync(SNAPSHOT).isDirectory()
  if (useSnapshot) {
    for (const entry of fs.readdirSync(SNAPSHOT)) {
      const from = path.join(SNAPSHOT, entry)
      if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(BLOCKNEW, entry))
    }
  } else {
    // Synthetic seed: two ASCII-named blocks, so no GBK encoder is needed here.
    const cfg = Buffer.alloc(240)
    for (const [index, [name, file]] of [['SEED1', 'SEED1'], ['SEED2', 'SEED2']].entries()) {
      Buffer.from(name, 'ascii').copy(cfg, index * 120)
      Buffer.from(file, 'ascii').copy(cfg, index * 120 + 50)
      fs.writeFileSync(path.join(BLOCKNEW, `${file}.blk`), '1600519\r\n0000001\r\n')
    }
    fs.writeFileSync(path.join(BLOCKNEW, 'blocknew.cfg'), cfg)
  }
  for (const f of walk(BLOCKNEW)) fs.copyFileSync(f.abs, path.join(SEED, path.basename(f.abs)))
  return { source: useSnapshot ? 'snapshot' : 'synthetic', snapshot: useSnapshot ? SNAPSHOT : null }
}

function restoreFakeHome () {
  const removed = []
  for (const f of walk(BLOCKNEW)) { fs.rmSync(f.abs, { force: true }); removed.push(f.name) }
  for (const f of walk(SEED)) fs.copyFileSync(f.abs, path.join(BLOCKNEW, path.basename(f.abs)))
  return removed
}

// ── runtime ──────────────────────────────────────────────────────────────────
const BACKUP_KEEP = 3
let home = null

/**
 * The bridge resolves its TDX home through `locateTdx()`, which falls back to a
 * real installation when the configured one does not exist. A test that runs
 * that lookup too early therefore writes to the user's real blocknew directory.
 * Every write path below goes through this guard, which aborts the whole run.
 */
function assertFakeHome () {
  const current = runtimeMod.getRuntime().home
  const blocknew = paths.tdxPaths(current).blocknew
  if (path.resolve(current) !== path.resolve(FAKE) || path.resolve(blocknew) !== path.resolve(BLOCKNEW)) {
    throw new Error(`refusing to touch TDX data: home resolved to ${current}, expected ${FAKE}`)
  }
  return current
}

function setRuntime (raw = { tdxHome: FAKE, backupKeep: BACKUP_KEEP }) {
  const cfg = configMod.createConfig(raw)
  home = paths.locateTdx({ config: cfg, probeProcess: false })
  runtimeMod.setRuntime({ config: cfg, home, version: paths.PLUGIN_VERSION, packageName: paths.PACKAGE_JSON.name })
  assertFakeHome()
}

/** Guarded direct call into lib/tdx/blocks.js (the non-tool path). */
function direct (fn) {
  assertFakeHome()
  return fn()
}

const backupsDir = () => path.join(DATA, 'backups')
function backupNames () {
  try { return fs.readdirSync(backupsDir()).sort() } catch { return [] }
}
function journal () {
  try {
    return fs.readFileSync(path.join(DATA, 'state', 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
      .map(line => { try { return JSON.parse(line) } catch { return {} } })
  } catch { return [] }
}

// ── checks ───────────────────────────────────────────────────────────────────
const checks = []
function check (label, conds) {
  const pass = Object.values(conds).every(Boolean)
  checks.push({ label, pass, conds })
  console.log(`${pass ? 'ok  ' : 'FAIL'} - ${label}${pass ? '' : ` ${JSON.stringify(conds)}`}`)
  return pass
}

async function call (args, { label = args.action } = {}) {
  assertFakeHome()
  const started = Date.now()
  const before = stateOf(BLOCKNEW)
  const backupsBefore = backupNames()
  const journalBefore = journal().length
  let value
  try {
    value = await blockTool.execute(args, {})
  } catch (error) {
    value = { ok: false, thrown: true, error: { code: error?.code ?? 'THROWN', message: error?.message, remediation: error?.remediation ?? '' } }
  }
  assertFakeHome()
  const target = value?.block?.path
  if (target && !path.resolve(target).startsWith(`${path.resolve(BLOCKNEW)}${path.sep}`)) {
    throw new Error(`refusing to continue: the bridge wrote outside the fake home: ${target}`)
  }
  const after = stateOf(BLOCKNEW)
  const d = deltaOf(before, after)
  return {
    label, args, value, ms: Date.now() - started, before, after, delta: d,
    wrote: d.added.length + d.removed.length + d.changed.length > 0,
    addedBackups: backupNames().filter(n => !backupsBefore.includes(n)),
    newJournal: journal().slice(journalBefore),
  }
}

function backupProof (names, before) {
  return names.map(name => {
    const dir = path.join(backupsDir(), name)
    let manifest = null
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) } catch { /* missing */ }
    const copies = (manifest?.files ?? []).map(entry => {
      const base = path.basename(entry.source)
      const file = path.join(dir, base)
      return { base, matchesBefore: fs.existsSync(file) && before[base]?.sha256 === sha(file) }
    })
    return { name, copies }
  })
}

const tmpResidue = () => Object.keys(stateOf(BLOCKNEW)).filter(n => /\.tmp$/i.test(n))
const phases = run => run.newJournal.map(entry => entry.phase).join(',')

let fatal = null
const summary = {}
let seedState = {}
try {
  const seed = buildFakeHome()
  setRuntime()
  const initial = stateOf(BLOCKNEW)
  seedState = initial
  summary.seed = { source: seed.source, files: Object.keys(initial).length }
  console.log(`# fake TDX home: ${FAKE} (${seed.source}, ${Object.keys(initial).length} files)`)

  // ── 1. six-step lifecycle ──────────────────────────────────────────────────
  const N = 'ZZ_TMP_X9'
  const NEWNAME = 'ZZ_TMP审计九B'
  const L = {}
  L.dryCreate = await call({ action: 'create', name: N, codes: ['600519'], dryRun: true }, { label: 'dryRun-create' })
  check('dryRun create: ok and zero write', {
    ok: L.dryCreate.value.ok === true, dryRun: L.dryCreate.value.dryRun === true,
    noWrite: !L.dryCreate.wrote, noBackup: L.dryCreate.addedBackups.length === 0, noJournal: L.dryCreate.newJournal.length === 0,
  })
  L.create = await call({ action: 'create', name: N, codes: ['600519'] }, { label: 'create' })
  check('create: written, verified, journalled, backed up', {
    ok: L.create.value.ok === true, wrote: L.create.wrote, oneBlk: L.create.delta.added.length === 1,
    oneBackup: L.create.addedBackups.length === 1, journal: phases(L.create) === 'begin,committed',
    counts: L.create.value.counts?.before === 0 && L.create.value.counts?.after === 1,
    cfgHash: L.create.value.verified?.cfgHash === L.create.after['blocknew.cfg']?.sha256,
    blkHash: L.create.value.verified?.blkHash === sha(L.create.value.block.path),
    backupMatchesBefore: backupProof(L.create.addedBackups, L.create.before).every(b => b.copies.length > 0 && b.copies.every(c => c.matchesBefore)),
  })
  L.show = await call({ action: 'show', block: N }, { label: 'show' })
  check('show: one code, zero write', {
    ok: L.show.value.ok === true, codes: JSON.stringify(L.show.value.codes) === JSON.stringify(['1600519']), noWrite: !L.show.wrote,
  })
  L.list = await call({ action: 'list' }, { label: 'list' })
  check('list: new block visible', { ok: L.list.value.ok === true, hasBlock: L.list.value.blocks?.some(b => b.name === N), noWrite: !L.list.wrote })
  const EXISTING = L.list.value.blocks.find(b => b.exists && b.name !== N)?.name ?? L.list.value.blocks[0]?.name

  L.dryAdd = await call({ action: 'add', block: N, codes: ['000001', '300750', '920001'], dryRun: true }, { label: 'dryRun-add' })
  check('dryRun add: 1→4 and zero write', {
    ok: L.dryAdd.value.ok === true, counts: L.dryAdd.value.counts?.before === 1 && L.dryAdd.value.counts?.after === 4,
    noWrite: !L.dryAdd.wrote, noBackup: L.dryAdd.addedBackups.length === 0, noJournal: L.dryAdd.newJournal.length === 0,
  })
  L.add = await call({ action: 'add', block: N, codes: ['000001', '300750', '920001'] }, { label: 'add' })
  check('add: 1→4, verified', {
    ok: L.add.value.ok === true, wrote: L.add.wrote, counts: L.add.value.counts?.before === 1 && L.add.value.counts?.after === 4,
    journal: phases(L.add) === 'begin,committed', blkHash: L.add.value.verified?.blkHash === sha(L.add.value.block.path),
    codes: JSON.stringify(L.add.value.verified && (await call({ action: 'show', block: N })).value.codes) === JSON.stringify(['1600519', '0000001', '0300750', '2920001']),
  })
  L.dryRemove = await call({ action: 'remove', block: N, codes: ['000001'], dryRun: true }, { label: 'dryRun-remove' })
  check('dryRun remove: 4→3 and zero write', { ok: L.dryRemove.value.ok === true, after: L.dryRemove.value.counts?.after === 3, noWrite: !L.dryRemove.wrote })
  L.remove = await call({ action: 'remove', block: N, codes: ['000001'] }, { label: 'remove' })
  check('remove: 4→3, verified', {
    ok: L.remove.value.ok === true, wrote: L.remove.wrote, counts: L.remove.value.counts?.before === 4 && L.remove.value.counts?.after === 3,
    blkHash: L.remove.value.verified?.blkHash === sha(L.remove.value.block.path),
  })
  L.dryReplace = await call({ action: 'replace', block: N, codes: ['601398', '601288'], dryRun: true }, { label: 'dryRun-replace' })
  check('dryRun replace: 3→2 and zero write', { ok: L.dryReplace.value.ok === true, after: L.dryReplace.value.counts?.after === 2, noWrite: !L.dryReplace.wrote })
  L.replace = await call({ action: 'replace', block: N, codes: ['601398', '601288'] }, { label: 'replace' })
  check('replace: 3→2, verified', {
    ok: L.replace.value.ok === true, wrote: L.replace.wrote, counts: L.replace.value.counts?.before === 3 && L.replace.value.counts?.after === 2,
    blkHash: L.replace.value.verified?.blkHash === sha(L.replace.value.block.path),
  })
  L.dryRename = await call({ action: 'rename', block: N, name: NEWNAME, dryRun: true }, { label: 'dryRun-rename' })
  check('dryRun rename: zero write', { ok: L.dryRename.value.ok === true, noWrite: !L.dryRename.wrote, noBackup: L.dryRename.addedBackups.length === 0 })
  L.rename = await call({ action: 'rename', block: N, name: NEWNAME }, { label: 'rename' })
  const renamed = direct(() => blocks.readBlockConfig(home)).records.find(r => r.name === NEWNAME)
  check('rename: GBK name reads back from cfg', {
    ok: L.rename.value.ok === true, wrote: L.rename.wrote, cfgChanged: L.rename.delta.changed.includes('blocknew.cfg'),
    gbkRoundTrip: Boolean(renamed), name: L.rename.value.block?.name === NEWNAME,
    cfgHash: L.rename.value.verified?.cfgHash === L.rename.after['blocknew.cfg']?.sha256,
  })
  L.showNew = await call({ action: 'show', block: NEWNAME }, { label: 'show-renamed' })
  check('show renamed: two codes', { ok: L.showNew.value.ok === true, count: L.showNew.value.count === 2 })
  L.dryDelete = await call({ action: 'delete', block: NEWNAME, dryRun: true }, { label: 'dryRun-delete' })
  check('dryRun delete: zero write', { ok: L.dryDelete.value.ok === true, noWrite: !L.dryDelete.wrote, noBackup: L.dryDelete.addedBackups.length === 0 })
  L.delete = await call({ action: 'delete', block: NEWNAME }, { label: 'delete' })
  check('delete: cfg rewritten, .blk removed', {
    ok: L.delete.value.ok === true, wrote: L.delete.wrote, cfgChanged: L.delete.delta.changed.includes('blocknew.cfg'),
    removedBlk: L.delete.delta.removed.length === 1 && /\.blk$/i.test(L.delete.delta.removed[0]),
    journal: phases(L.delete) === 'begin,committed',
  })
  const afterLife = stateOf(BLOCKNEW)
  const lifeDelta = deltaOf(initial, afterLife)
  check('lifecycle: directory back to the snapshot byte-for-byte', {
    identical: lifeDelta.added.length === 0 && lifeDelta.removed.length === 0 && lifeDelta.changed.length === 0,
    files: Object.keys(afterLife).length === Object.keys(initial).length,
  })
  summary.lifecycle = { steps: Object.keys(L).length, filesAfter: Object.keys(afterLife).length }

  // ── 2. negative cases (zero write for every one) ───────────────────────────
  async function negCase (label, args, expectedCode) {
    const r = await call(args, { label })
    check(`negative ${label}: ${expectedCode}, zero write`, {
      code: r.value.error?.code === expectedCode, ok: r.value.ok === false,
      noWrite: !r.wrote, noBackup: r.addedBackups.length === 0, noJournal: r.newJournal.length === 0,
    })
    return r
  }
  const missing = 'ZZ_TMP_NO_SUCH9'
  await negCase('show-missing', { action: 'show', block: missing }, 'TDX_BLOCK_NOT_FOUND')
  await negCase('add-missing', { action: 'add', block: missing, codes: ['600519'] }, 'TDX_BLOCK_NOT_FOUND')
  await negCase('remove-missing', { action: 'remove', block: missing, codes: ['600519'] }, 'TDX_BLOCK_NOT_FOUND')
  await negCase('replace-missing', { action: 'replace', block: missing, codes: ['600519'] }, 'TDX_BLOCK_NOT_FOUND')
  await negCase('rename-missing', { action: 'rename', block: missing, name: 'ZZ_TMP_X' }, 'TDX_BLOCK_NOT_FOUND')
  await negCase('delete-missing', { action: 'delete', block: missing }, 'TDX_BLOCK_NOT_FOUND')
  await negCase('create-duplicate-name', { action: 'create', name: EXISTING, codes: ['600519'] }, 'TDX_BLOCK_EXISTS')
  await negCase('create-duplicate-file', { action: 'create', name: 'ZZ_TMP_DUP9', file: 'zxg', codes: ['600519'] }, 'TDX_BLOCK_FILE_EXISTS')
  await negCase('create-file-traversal', { action: 'create', name: 'ZZ_TMP_T9', file: '..\\..\\x', codes: ['600519'] }, 'INVALID_BLOCK_FILE')
  await negCase('create-file-slash', { action: 'create', name: 'ZZ_TMP_T9', file: 'A/B', codes: ['600519'] }, 'INVALID_BLOCK_FILE')
  await negCase('create-file-drive', { action: 'create', name: 'ZZ_TMP_T9', file: 'C:\\x', codes: ['600519'] }, 'INVALID_BLOCK_FILE')
  await negCase('create-file-too-long', { action: 'create', name: 'ZZ_TMP_T9', file: 'A'.repeat(21), codes: ['600519'] }, 'INVALID_BLOCK_FILE')
  await negCase('rename-file-traversal', { action: 'rename', block: EXISTING, name: 'ZZ_TMP_T9', file: '..\\..\\x' }, 'INVALID_BLOCK_FILE')
  await negCase('create-code-abc', { action: 'create', name: 'ZZ_TMP_T9', codes: ['abc'] }, 'INVALID_CODE')
  await negCase('create-code-5digit', { action: 'create', name: 'ZZ_TMP_T9', codes: ['60000'] }, 'INVALID_CODE')
  await negCase('create-code-mixed', { action: 'create', name: 'ZZ_TMP_T9', codes: ['600519', 'abc'] }, 'INVALID_CODE')
  await negCase('create-empty-codes', { action: 'create', name: 'ZZ_TMP_T9', codes: [] }, 'INVALID_ARGS')
  await negCase('add-empty-codes', { action: 'add', block: EXISTING, codes: [] }, 'INVALID_ARGS')
  await negCase('remove-empty-codes', { action: 'remove', block: EXISTING, codes: [] }, 'INVALID_ARGS')
  await negCase('replace-empty-codes', { action: 'replace', block: EXISTING, codes: [] }, 'INVALID_ARGS')
  await negCase('create-name-21cjk', { action: 'create', name: '测'.repeat(21), codes: ['600519'] }, 'INVALID_BLOCK_NAME')
  await negCase('create-name-slash', { action: 'create', name: 'ZZ/TMP', codes: ['600519'] }, 'INVALID_BLOCK_NAME')
  await negCase('create-no-name', { action: 'create', codes: ['600519'] }, 'INVALID_ARGS')
  await negCase('unknown-action', { action: 'nuke' }, 'INVALID_ARGS')
  await negCase('block-path-selector', { action: 'show', block: '..\\..\\x' }, 'TDX_BLOCK_NOT_FOUND')
  const big = []
  for (const base of [600000, 601000, 603000, 605000, 688000]) for (let i = 0; i < 1000; i++) big.push(String(base + i))
  big.push('000001')
  await negCase('create-5001-codes', { action: 'create', name: 'ZZ_TMP_BIG9', codes: big }, 'TDX_BLOCK_TOO_LARGE')
  check('limit 5000 is accepted by normalizeCodes', { at5000: direct(() => blocks.__internal.normalizeCodes(big.slice(0, 5000))).length === 5000 })

  // ── 3. GBK-unrepresentable names: refused before anything is written ───────
  const emojiName = 'ZZ_TMP😀X9'
  const gbkCreate = await negCase('gbk-emoji-create', { action: 'create', name: emojiName, codes: ['600519'] }, 'INVALID_BLOCK_NAME')
  check('GBK precheck: message names the cause and the remediation', {
    message: /GBK 无法表示的字符/.test(gbkCreate.value.error?.message ?? ''),
    unsupported: Array.isArray(gbkCreate.value.error?.details?.unsupported) && gbkCreate.value.error.details.unsupported.includes('😀'),
    remediation: /中文、英文、数字/.test(gbkCreate.value.error?.remediation ?? ''),
  })
  const gbkDry = await negCase('gbk-emoji-dryRun', { action: 'create', name: emojiName, codes: ['600519'], dryRun: true }, 'INVALID_BLOCK_NAME')
  check('GBK precheck: dry-run refuses too', { ok: gbkDry.value.ok === false })
  await negCase('gbk-emoji-rename', { action: 'rename', block: EXISTING, name: emojiName }, 'INVALID_BLOCK_NAME')
  let gbkInternal = null
  try { await direct(() => blocks.__internal.encodeGbkName(emojiName)) } catch (error) { gbkInternal = error }
  check('encodeGbkName rejects an emoji and accepts a GBK name', {
    rejects: gbkInternal?.code === 'INVALID_BLOCK_NAME',
    unsupported: gbkInternal?.details?.unsupported?.includes('😀') === true,
    accepts: (await direct(() => blocks.__internal.encodeGbkName('测试九'))).length === 6,
  })

  // ── 4. conflicts: cfg and .blk are both checked ─────────────────────────────
  const M = 'ZZ_TMP_C9'
  const createdM = await call({ action: 'create', name: M, codes: ['600519'] }, { label: 'create-M' })
  const mFile = createdM.value.block.file
  const mPath = createdM.value.block.path
  const mText = fs.readFileSync(mPath, 'utf8')
  const cfgPath = path.join(BLOCKNEW, 'blocknew.cfg')
  const realStatSync = fs.statSync
  async function conflictCase (label, target, mutateStat, { concurrentEdit = false } = {}) {
    let calls = 0
    fs.statSync = function (p, ...rest) {
      const st = realStatSync.call(fs, p, ...rest)
      if (String(p).toLowerCase() === target.toLowerCase()) {
        calls += 1
        // The plan's stat is the first call on a file, the pre-write check the
        // second: a concurrent change is simulated right at that check.
        if (calls === 2) return mutateStat(st)
      }
      return st
    }
    const r = await call({ action: 'add', block: M, codes: ['601988'] }, { label })
    fs.statSync = realStatSync
    // With a real concurrent edit the only byte change allowed on disk is that
    // edit itself; everything else (added/removed files) must stay untouched.
    const untouched = r.delta.added.length === 0 && r.delta.removed.length === 0
      && r.delta.changed.every(name => concurrentEdit && name === path.basename(target))
    check(`conflict ${label}: TDX_BLOCK_CONFLICT, zero write`, {
      code: r.value.error?.code === 'TDX_BLOCK_CONFLICT', ok: r.value.ok === false,
      noWrite: untouched, noBackup: r.addedBackups.length === 0, noJournal: r.newJournal.length === 0, statCalls: calls === 2,
      named: new RegExp(path.basename(target).replace('.', '\\.')).test(r.value.error?.message ?? ''),
    })
    return r
  }
  const bump = st => { const c = Object.create(Object.getPrototypeOf(st)); Object.assign(c, st); c.mtimeMs = st.mtimeMs + 5000; c.mtime = new Date(c.mtimeMs); return c }
  const grow = st => { const c = Object.create(Object.getPrototypeOf(st)); Object.assign(c, st); c.size = st.size + 1; return c }
  await conflictCase('cfg-mtime', cfgPath, bump)
  await conflictCase('cfg-size', cfgPath, grow)
  await conflictCase('blk-mtime', mPath, bump)
  await conflictCase('blk-size', mPath, grow)
  // A real concurrent edit of the .blk (a code appended by "another program"):
  // the bridge must abort and leave that edit alone.
  const concurrent = await conflictCase('blk-real-append', mPath, () => {
    fs.appendFileSync(mPath, '1600036\r\n')
    return realStatSync(mPath)
  }, { concurrentEdit: true })
  check('conflict blk-real-append: the concurrent edit survives, nothing of ours is written', {
    kept: fs.readFileSync(mPath, 'utf8').includes('1600036'),
    onlyThatChange: concurrent.delta.changed.length === 1 && concurrent.delta.changed[0] === path.basename(mPath),
  })
  fs.writeFileSync(mPath, mText)
  // The external write lands after the pre-write check, while the temp file is
  // being written: the last-moment check before the rename must abort, and the
  // rollback must not overwrite the external line.
  const realOpenSync = fs.openSync
  let injected = 0
  fs.openSync = function (p, ...rest) {
    const name = String(p)
    if (injected === 0 && name.toLowerCase().startsWith(mPath.toLowerCase()) && /\.tmp$/i.test(name)) {
      injected += 1
      fs.appendFileSync(mPath, '1600999\r\n')
    }
    return realOpenSync.call(fs, p, ...rest)
  }
  const lastMoment = await call({ action: 'add', block: M, codes: ['600036'] }, { label: 'blk-last-moment' })
  fs.openSync = realOpenSync
  const afterLastMoment = fs.readFileSync(mPath, 'utf8')
  check('conflict blk-last-moment: aborts before the rename, the external line survives, nothing of ours is written', {
    code: lastMoment.value.error?.code === 'TDX_BLOCK_CONFLICT',
    ok: lastMoment.value.ok === false,
    injected: injected === 1,
    externalKept: afterLastMoment === `${mText}1600999\r\n`,
    cfgUntouched: lastMoment.after['blocknew.cfg']?.sha256 === lastMoment.before['blocknew.cfg']?.sha256,
    onlyBlkChanged: lastMoment.delta.added.length === 0 && lastMoment.delta.removed.length === 0
      && lastMoment.delta.changed.length === 1 && lastMoment.delta.changed[0] === path.basename(mPath),
    journal: phases(lastMoment) === 'begin,failed',
    noTmp: tmpResidue().length === 0,
  })
  fs.writeFileSync(mPath, mText)

  // ── 5. temp files: cleaned on failure, swept before every write ────────────
  const createdT = await call({ action: 'create', name: 'ZZ_TMP_TMP9', codes: ['600519'] }, { label: 'create-T' })
  const tPath = createdT.value.block.path
  const realRenameSync = fs.renameSync
  fs.renameSync = function (from, to) {
    if (String(to).toLowerCase() === tPath.toLowerCase()) throw Object.assign(new Error('EPERM: injected rename failure'), { code: 'EPERM' })
    return realRenameSync.call(fs, from, to)
  }
  const failedWrite = await call({ action: 'add', block: 'ZZ_TMP_TMP9', codes: ['600036'] }, { label: 'write-failure' })
  fs.renameSync = realRenameSync
  check('writeAtomic failure: typed error, rollback, no .tmp left', {
    code: failedWrite.value.error?.code === 'TDX_BLOCK_WRITE_FAILED',
    noTmp: tmpResidue().length === 0,
    blkRestored: failedWrite.after[path.basename(tPath)]?.sha256 === failedWrite.before[path.basename(tPath)]?.sha256,
    cfgRestored: failedWrite.after['blocknew.cfg']?.sha256 === failedWrite.before['blocknew.cfg']?.sha256,
    journal: phases(failedWrite) === 'begin,failed',
  })
  const stale = path.join(BLOCKNEW, `${path.basename(tPath)}.99999.deadbeef.tmp`)
  fs.writeFileSync(stale, '1600000\r\n')
  const swept = await call({ action: 'add', block: 'ZZ_TMP_TMP9', codes: ['600036'] }, { label: 'sweep-stale' })
  check('stale .tmp is swept before the next write and reported', {
    ok: swept.value.ok === true, gone: !fs.existsSync(stale), noTmp: tmpResidue().length === 0,
    warned: (swept.value.warnings ?? []).some(w => /残留临时文件/.test(w)),
  })
  await call({ action: 'delete', block: 'ZZ_TMP_TMP9' }, { label: 'delete-T' })

  // ── 6. backup retention ────────────────────────────────────────────────────
  const keepDir = path.join(backupsDir(), 'manual-notes')
  fs.mkdirSync(keepDir, { recursive: true })
  fs.writeFileSync(path.join(keepDir, 'readme.txt'), 'not a bridge backup')
  const foreign = path.join(backupsDir(), '20200101000000-legacy-nomanifest')
  fs.mkdirSync(foreign, { recursive: true })
  const retention = []
  for (const code of ['600036', '601398', '601288', '600000']) {
    const r = await call({ action: 'add', block: M, codes: [code] }, { label: `retention-add-${code}` })
    retention.push({ code, removed: r.value.backupRetention?.removed, kept: r.value.backupRetention?.kept, keep: r.value.backupRetention?.keep, days: r.value.backupRetention?.days, backup: r.value.backup, ok: r.value.ok })
  }
  const mBackups = backupNames().filter(n => n.includes(`__${mFile}__`))
  console.log(`# retention: ${JSON.stringify({ mFile, mBackups: mBackups.length, retention: retention.map(r => [r.code, r.removed, r.kept]) })}`)
  check('retention: per block, newest N survive and the count is reported', {
    ok: retention.every(r => r.ok === true),
    atMostKeep: mBackups.length === BACKUP_KEEP,
    newestKept: retention.slice(-BACKUP_KEEP).every(r => fs.existsSync(r.backup)),
    reported: retention.at(-1).removed === 1 && retention.at(-1).keep === BACKUP_KEEP && retention.at(-1).days === 30,
    defaults: blocks.DEFAULT_BACKUP_RETENTION.keep === 50 && blocks.DEFAULT_BACKUP_RETENTION.days === 30,
  })
  // Age rule: backups older than the window go even when inside the count.
  const oldNames = [`20251001000000-add__${mFile}__old0000001`, `20251002000000-add__${mFile}__old0000002`]
  for (const name of oldNames) {
    const dir = path.join(backupsDir(), name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ at: '2025-10-01T00:00:00.000Z', operation: 'add', block: { file: mFile }, files: [] }))
    const old = new Date(Date.now() - 45 * 86_400_000)
    fs.utimesSync(dir, old, old)
  }
  const aged = await call({ action: 'add', block: M, codes: ['600016'] }, { label: 'retention-age' })
  check('retention: 30-day window removes old backups of the same block', {
    ok: aged.value.ok === true,
    oldGone: oldNames.every(n => !fs.existsSync(path.join(backupsDir(), n))),
    currentKept: fs.existsSync(aged.value.backup),
    reported: aged.value.backupRetention?.removed >= oldNames.length,
  })
  check('retention: foreign directories are never touched', {
    manual: fs.existsSync(path.join(keepDir, 'readme.txt')),
    legacy: fs.existsSync(foreign),
  })
  summary.retention = { keep: BACKUP_KEEP, removedLast: aged.value.backupRetention?.removed, keptLast: aged.value.backupRetention?.kept }

  // ── 7. index codes: native 7-char format, per-code read-back ───────────────
  const normalizedIndex = direct(() => blocks.__internal.normalizeCodes(['SH000001', '999999', '399001', '600519', '880001']))
  check('index codes normalize to the TDX native form', {
    codes: JSON.stringify(normalizedIndex) === JSON.stringify(['1000001', '1999999', '0399001', '1600519', '1880001']),
    detected: direct(() => blocks.__internal.indexCodesOf(normalizedIndex)).length === 4,
  })
  const idxCreate = await call({ action: 'create', name: 'ZZ_TMP_IDX9', codes: ['SH000001', '999999', '399001', '600519', '880001'] }, { label: 'create-index' })
  const idxShow = await call({ action: 'show', block: 'ZZ_TMP_IDX9' }, { label: 'show-index' })
  check('index block: written, read back entry by entry, warned about', {
    ok: idxCreate.value.ok === true,
    allPresent: normalizedIndex.every(code => idxShow.value.codes?.includes(code)),
    count: idxShow.value.count === 5,
    warned: (idxCreate.value.warnings ?? []).some(w => /指数代码/.test(w) && /逐条回读/.test(w)),
  })
  // The client (or anything else) empties the .blk right after our write: the
  // read-back must notice, roll back and name the missing codes.
  const idxPath = idxCreate.value.block.path
  const realReadFileSync = fs.readFileSync
  let wroteBlk = false
  let readsAfterWrite = 0
  fs.renameSync = function (from, to) {
    const result = realRenameSync.call(fs, from, to)
    if (String(to).toLowerCase() === idxPath.toLowerCase()) { wroteBlk = true; readsAfterWrite = 0 }
    return result
  }
  fs.readFileSync = function (p, ...rest) {
    if (wroteBlk && String(p).toLowerCase() === idxPath.toLowerCase()) {
      readsAfterWrite += 1
      // First read after the write is the hash check; the second is the
      // per-code read-back.
      if (readsAfterWrite === 2) { fs.writeFileSync(idxPath, ''); return '' }
    }
    return realReadFileSync.call(fs, p, ...rest)
  }
  const dropped = await call({ action: 'replace', block: 'ZZ_TMP_IDX9', codes: ['SH000001', '999999', '600519'] }, { label: 'readback-missing' })
  fs.readFileSync = realReadFileSync
  fs.renameSync = realRenameSync
  const missingCodes = dropped.value.error?.details?.missing ?? []
  check('read-back miss: rolled back and the missing codes are listed', {
    code: dropped.value.error?.code === 'TDX_BLOCK_VERIFY_FAILED',
    message: /回读缺少 3 个代码/.test(dropped.value.error?.message ?? ''),
    listed: JSON.stringify(missingCodes) === JSON.stringify(['1000001', '1999999', '1600519']),
    blkRestored: dropped.after[path.basename(idxPath)]?.sha256 === dropped.before[path.basename(idxPath)]?.sha256,
    cfgRestored: dropped.after['blocknew.cfg']?.sha256 === dropped.before['blocknew.cfg']?.sha256,
    journal: phases(dropped) === 'begin,failed',
    noTmp: tmpResidue().length === 0,
  })
  await call({ action: 'delete', block: 'ZZ_TMP_IDX9' }, { label: 'delete-index' })

  // ── 8. lock discipline ─────────────────────────────────────────────────────
  const lockPath = path.join(BLOCKNEW, 'blocknew.cfg.lock')
  fs.writeFileSync(lockPath, JSON.stringify({ test: true }))
  const dryLocked = await call({ action: 'add', block: M, codes: ['600519'], dryRun: true }, { label: 'dryRun-with-lock' })
  const dryLockStillThere = fs.existsSync(lockPath)
  fs.rmSync(lockPath, { force: true })
  check('dry-run ignores the lock', { ok: dryLocked.value.ok === true, noWrite: !dryLocked.wrote, lockUntouched: dryLockStillThere })
  fs.writeFileSync(lockPath, JSON.stringify({ test: true, stale: true }))
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lockPath, old, old)
  const reclaimed = await call({ action: 'add', block: M, codes: ['600519'] }, { label: 'stale-lock' })
  check('stale lock is reclaimed', { ok: reclaimed.value.ok === true, lockGone: !fs.existsSync(lockPath) })
  fs.writeFileSync(lockPath, JSON.stringify({ test: true, fresh: true }))
  const lockedStart = Date.now()
  const locked = await call({ action: 'add', block: M, codes: ['600519'] }, { label: 'fresh-lock' })
  const waited = Date.now() - lockedStart
  const lockStill = fs.existsSync(lockPath)
  fs.rmSync(lockPath, { force: true })
  check('fresh lock: timeout, zero write', {
    code: locked.value.error?.code === 'TDX_BLOCK_LOCK_TIMEOUT', noWrite: !locked.wrote,
    noBackup: locked.addedBackups.length === 0, waited: waited >= 14_000, lockStillPresent: lockStill,
  })

  // ── 9. lossless JSON on every result ───────────────────────────────────────
  check('tool results are lossless JSON', { strict: [L.create, L.dryAdd, idxCreate, locked, gbkCreate].every(r => jsonMod.isStrictJson(r.value)) })

  // ── 10. importing the bundle has no side effects ───────────────────────────
  function child (dataHome, body) {
    const code = [
      `process.env.DSH_TDX_DATA = ${JSON.stringify(dataHome)}`,
      `process.env.TDX_HOME = ${JSON.stringify(FAKE)}`,
      `const indexUrl = ${JSON.stringify(pathToFileURL(path.join(ROOT, 'index.js')).href)}`,
      `const stateUrl = ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/state.js')).href)}`,
      `const toolsUrl = ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/tools/index.js')).href)}`,
      'const index = await import(indexUrl)',
      'const state = await import(stateUrl)',
      'const tools = await import(toolsUrl)',
      body,
    ].join('\n')
    try {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, DSH_TDX_DATA: dataHome }, timeout: 60_000 })
      return JSON.parse(out.trim().split('\n').pop())
    } catch (error) {
      return { ok: false, error: String(error?.stderr || error?.message || error) }
    }
  }
  const missingHome = path.join(TMP, 'no-such-home')
  const impMissing = child(missingHome, 'console.log(JSON.stringify({ ok: true, apply: typeof index.apply, tools: tools.tools.length, exists: (await import("node:fs")).existsSync(process.env.DSH_TDX_DATA) }))')
  check('import with a missing data home: no throw, nothing created', { ok: impMissing.ok === true, apply: impMissing.apply === 'function', tools: impMissing.tools === 13, exists: impMissing.exists === false })
  const fileHome = path.join(TMP, 'home-is-a-file')
  fs.writeFileSync(fileHome, 'not a directory')
  const fileSize = fs.statSync(fileHome).size
  const impFile = child(fileHome, 'console.log(JSON.stringify({ ok: true, size: (await import("node:fs")).statSync(process.env.DSH_TDX_DATA).size }))')
  check('import with an unusable data home (a file): no throw, file untouched', { ok: impFile.ok === true, size: impFile.size === fileSize })
  // A genuinely read-only directory (explicit deny ACE for the current user).
  const roHome = path.join(TMP, 'read-only-home')
  fs.mkdirSync(roHome, { recursive: true })
  let icaclsOk = false
  try {
    execFileSync('icacls', [roHome, '/deny', `${process.env.USERNAME}:(OI)(CI)(W)`, '/Q'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    icaclsOk = true
  } catch { icaclsOk = false }
  if (icaclsOk) {
    const impRo = child(roHome, [
      'const fs = await import("node:fs")',
      'let auditThrew = false; let journal = null; let cache = null; let read = null',
      'try { state.evidence.audit({ tool: "t", ok: true }); journal = state.appendJournal({ phase: "probe" }); cache = state.writeDiskCache("probe", { a: 1 }); read = state.readDiskCache("probe") } catch (error) { auditThrew = String(error?.message ?? error) }',
      'console.log(JSON.stringify({ ok: true, auditThrew, journal, cache, read }))',
    ].join('\n'))
    // The deny ACE also blocks directory listing, so look only after lifting it.
    try { execFileSync('icacls', [roHome, '/remove:d', process.env.USERNAME, '/Q'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }) } catch { /* best effort */ }
    const entries = fs.readdirSync(roHome).sort()
    check('import with a read-only data home: no throw, no directories, best-effort writes', {
      ok: impRo.ok === true, noDirs: entries.length === 0, auditThrew: impRo.auditThrew === false,
      journal: impRo.journal === false, cache: impRo.cache?.a === 1, read: impRo.read === null,
    })
  } else {
    console.log('skip - read-only data home (icacls unavailable)')
  }
  try { execFileSync('icacls', [roHome, '/remove:d', process.env.USERNAME, '/Q'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }) } catch { /* best effort */ }
  summary.import = { missingHome: impMissing.exists === false, readOnlyChecked: icaclsOk }

  // ── 11. activation: skill failure warns, missing ctx.effect is tolerated ───
  const indexMod = await load('index.js')
  const policyMod = await load('policy.js')
  const captured = []
  const realWarn = console.warn
  console.warn = (...args) => captured.push(args.join(' '))
  let applyThrew = null
  try {
    direct(() => indexMod.apply({
      tools: { register: tool => { captured.push(`registered:${tool.name}`); return () => {} } },
      get: name => (name === 'skills' ? { register: () => { throw new Error('boom: skills service down') } } : undefined),
      effect: fn => { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    }, { tdxHome: FAKE }))
  } catch (error) { applyThrew = error } finally { console.warn = realWarn }
  check('skill registration failure: warning recorded, all tools registered', {
    noThrow: applyThrew === null,
    tools: captured.filter(x => x.startsWith('registered:')).length === 13,
    warned: captured.some(x => /注册失败/.test(x)),
    cause: captured.some(x => /boom: skills service down/.test(x)),
  })
  let noEffectThrew = null
  const registeredNoEffect = []
  console.warn = (...args) => captured.push(args.join(' '))
  try {
    direct(() => indexMod.apply({
      tools: { register: tool => { registeredNoEffect.push(tool.name); return 'not-a-function' } },
      get: () => undefined,
      on: (event, handler) => { if (event === 'dispose') handler() },
    }, { tdxHome: FAKE }))
  } catch (error) { noEffectThrew = error } finally { console.warn = realWarn }
  check('apply without ctx.effect: tools mount, teardown tolerates a non-function disposer', {
    noThrow: noEffectThrew === null, tools: registeredNoEffect.length === 13,
    missingSkillsWarned: captured.some(x => /未找到 skills 服务/.test(x)),
  })
  let restricted = null
  let policyThrew = null
  try { policyMod.apply({ tools: { get: () => true, restrict: opts => { restricted = opts; return () => {} } } }) } catch (error) { policyThrew = error }
  check('policy without ctx.effect: restriction applied immediately', { noThrow: policyThrew === null, allowed: restricted?.allow?.length === 13 })
  restricted = null
  try { policyMod.apply({ tools: { get: () => true, restrict: opts => { restricted = opts } }, effect: fn => fn() }) } catch (error) { policyThrew = error }
  check('policy with ctx.effect: restriction registered through the effect', { noThrow: policyThrew === null, allowed: restricted?.allow?.length === 13 })
  let missingThrew = null
  try { policyMod.apply({ tools: { get: () => undefined, restrict: () => {} } }) } catch (error) { missingThrew = error }
  check('policy with missing tools still fails loudly', { threw: missingThrew instanceof Error })
  setRuntime()

  // ── 12. LRU cache ──────────────────────────────────────────────────────────
  const { Cache } = stateMod
  const cache = new Cache()
  for (let i = 0; i < 600; i++) cache.set(`k${i}`, i, 60_000)
  let hits = 0
  for (let i = 0; i < 600; i++) if (cache.get(`k${i}`) === i) hits += 1
  check('cache: 600 keys written, 600 read back', { hits: hits === 600, size: cache.map.size === 600, capacity: cache.capacity === 2000 })
  const lru = new Cache(3)
  lru.set('a', 1, 60_000); lru.set('b', 2, 60_000); lru.set('c', 3, 60_000)
  lru.get('a')
  lru.set('d', 4, 60_000)
  check('cache: eviction drops the least recently used, not the oldest inserted', {
    a: lru.get('a') === 1, b: lru.get('b') === undefined, c: lru.get('c') === 3, d: lru.get('d') === 4,
  })
  const expiring = new Cache(2)
  expiring.set('old', 1, 1)
  await sleep(10)
  expiring.set('x', 1, 60_000)
  expiring.set('y', 2, 60_000)
  const api = new Cache(4)
  api.set('stale', 7, 1)
  await sleep(10)
  check('cache: expired entries go first; ttl and allowStale semantics unchanged', {
    old: expiring.get('old') === undefined, x: expiring.get('x') === 1, y: expiring.get('y') === 2,
    nonPositiveTtl: api.set('z', 9, 0) === 9 && api.get('z') === undefined,
    allowStale: api.get('stale', { allowStale: true }) === 7 && api.get('stale') === undefined,
    deleteClear: (() => { api.set('k', 1, 1000); api.delete('k'); const gone = api.get('k') === undefined; api.clear(); return gone && api.map.size === 0 })(),
  })

  // ── 13. UI bridge: no client required for open/clipboard, remediation shown ─
  if (process.platform === 'win32') {
    const { uiTool } = await load('lib/tools/ui.js')
    const desktop = await load('lib/tdx/desktop.js')
    const running = desktop.processStatus().running
    const renderText = (args, value) => {
      const rendered = uiTool.output.render(args, value)
      return Array.isArray(rendered) ? rendered.map(x => x?.text ?? '').join('\n') : String(rendered)
    }
    const ps1 = fs.readFileSync(path.join(ROOT, 'scripts', 'tdx-ui.ps1'), 'utf8')
    check('helper: open/clipboard run before the process gate; keys check the foreground first', {
      clipboardFirst: ps1.indexOf("if ($Action -eq 'clipboard')") > 0 && ps1.indexOf("if ($Action -eq 'clipboard')") < ps1.indexOf('$proc = Get-TdxProcess'),
      openFirst: ps1.indexOf("if ($Action -eq 'open')") > 0 && ps1.indexOf("if ($Action -eq 'open')") < ps1.indexOf('$proc = Get-TdxProcess'),
      keysVerified: /Test-Foreground \$hWnd\)\) \{ Fail-NotForeground/.test(ps1) && ps1.indexOf('Test-Foreground $hWnd)) { Fail-NotForeground') > 0 && ps1.lastIndexOf('Test-Foreground $hWnd)) { Fail-NotForeground') < ps1.indexOf('SendKeys($Keys)'),
      focusVerified: /Focus-Tdx \$hWnd \$proc\.Id\s*\n\s*# `focus` only means something[\s\S]*?Test-Foreground/.test(ps1),
    })
    const probeRun = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'tdx-ui.ps1'), '-Action', 'open', '-Url', 'ftp://example.invalid/x'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    const probe = JSON.parse(String(probeRun.stdout ?? '').trim())
    check('helper: open is not gated by a running client (reaches URL validation)', { ok: probe.ok === false, reason: probe.error === 'Only http(s) URLs are accepted by this helper' })
    const clipboard = await uiTool.execute({ action: 'clipboard' }, {})
    check('tdx_ui clipboard works without a running client', { ok: clipboard.ok === true, action: clipboard.action === 'get', lossless: jsonMod.isStrictJson(clipboard) })
    const js = await uiTool.execute({ action: 'open', url: 'javascript:alert(1)' }, {})
    const file = await uiTool.execute({ action: 'open', url: 'file:///C:/Windows/win.ini' }, {})
    const noUrl = await uiTool.execute({ action: 'open' }, {})
    check('tdx_ui open keeps the scheme guard', { js: js.error?.code === 'INVALID_ARGS', file: file.error?.code === 'INVALID_ARGS', missing: noUrl.error?.code === 'INVALID_ARGS' })
    check('preset quote matches the documented keys', { preset: desktop.UI_PRESETS.quote() === '60{ENTER}', skill: SKILL.content.includes('60{ENTER}') && !/quote（代码\+Enter）/.test(SKILL.content) })
    if (!running) {
      const status = await uiTool.execute({ action: 'status' }, {})
      const text = renderText({ action: 'status' }, status)
      const keys = await uiTool.execute({ action: 'keys', keys: '{ESC}' }, {})
      check('tdx_ui error: Chinese message and remediation are rendered', {
        ok: status.ok === false, code: status.error?.code === 'TDX_UI_FAILED',
        message: /通达信客户端/.test(status.error?.message ?? '') && !/TdxW\.exe is not running/.test(status.error?.message ?? ''),
        remediation: /先启动通达信/.test(status.error?.remediation ?? ''),
        rendered: /修复建议：先启动通达信/.test(text) && /TDX_UI_FAILED/.test(text),
        keysNoFalseSuccess: keys.ok === false && keys.error?.code === 'TDX_UI_FAILED',
        noRawReasonInMessage: !/is not running/.test(keys.error?.message ?? ''),
      })
    } else {
      console.log('skip - TdxW is running: process-gate checks need a stopped client')
    }
  } else {
    console.log('skip - UI bridge checks (non-Windows)')
  }
} catch (error) {
  fatal = error
  console.log(`FAIL - uncaught: ${error?.stack ?? error}`)
} finally {
  // ── restoration proof ──────────────────────────────────────────────────────
  try {
    const beforeRestore = stateOf(BLOCKNEW)
    restoreFakeHome()
    const afterRestore = stateOf(BLOCKNEW)
    const names = Object.keys(seedState)
    const perFile = names.filter(name => afterRestore[name]?.sha256 === seedState[name]?.sha256).length
    const identical = names.length === Object.keys(afterRestore).length && perFile === names.length
    check('final: fake directory restored byte-for-byte', {
      identical, perFile: perFile === names.length, files: names.length,
      noTmp: tmpResidue().length === 0, noLock: !fs.existsSync(path.join(BLOCKNEW, 'blocknew.cfg.lock')),
    })
    summary.restored = { files: names.length, identical, beforeRestoreFiles: Object.keys(beforeRestore).length }
  } catch (error) {
    console.log(`FAIL - restore: ${error?.stack ?? error}`)
    fatal = fatal ?? error
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* best effort */ }
}

const failed = checks.filter(c => !c.pass)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
console.log(JSON.stringify(summary, null, 2))
process.exit(failed.length || fatal ? 1 : 0)
