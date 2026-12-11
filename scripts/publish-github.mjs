#!/usr/bin/env node
/**
 * Publish this directory to GitHub through api.github.com.
 *
 * This machine has no git binary and no route to github.com:22, so the push is
 * assembled with the Git Data API: blobs → tree → commit → ref. Every change
 * lands in one commit, and a file whose blob already matches the remote is
 * skipped, so re-running never creates an empty commit.
 *
 *   node scripts/publish-github.mjs --dry-run          # public reads only, no token
 *   node scripts/publish-github.mjs                    # push to bigfatdsh/dsh-tdx@main
 *   node scripts/publish-github.mjs --message "fix: …" --no-prune
 *
 * Token, in order: GITHUB_TOKEN / GH_TOKEN → --token-file <path> (default
 * ~/.dsh/github-token) → macOS keychain (`security find-internet-password`).
 *
 * `.github/workflows/*` needs the token's `workflow` scope. Without it GitHub
 * rejects the whole push; the script then retries without the workflow file and
 * says so, so the rest of the release still lands.
 */
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const REPO = process.env.REPO ?? 'bigfatdsh/dsh-tdx'
const BRANCH = process.env.BRANCH ?? 'main'
const API = 'https://api.github.com'

const argv = process.argv.slice(2)
const flag = name => argv.includes(`--${name}`)
const option = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}
const DRY = flag('dry-run')
const PRUNE = !flag('no-prune')
const MESSAGE = option('message', `release: dsh-tdx ${pkg.version}`)

const WORKFLOW_PREFIX = '.github/workflows/'
/** Directories whose remote content is owned by this directory: stale files there are pruned. */
const MANAGED_DIRS = ['lib/', 'scripts/', 'test/', 'locale/']
/** Not in package.json `files`, but part of the repository. */
const EXTRA_FILES = ['package.json', '.gitignore', 'CONTRIBUTING.md', 'scripts/publish-github.mjs', `${WORKFLOW_PREFIX}checks.yml`]
const SKIP_NAMES = new Set(['node_modules', '.DS_Store'])

const toPosix = rel => rel.split(path.sep).join('/')

function collect () {
  const out = new Set()
  const walk = rel => {
    const abs = path.join(root, rel)
    if (fs.statSync(abs).isDirectory()) {
      for (const name of fs.readdirSync(abs)) {
        // `._*` is a macOS resource-fork shadow; it must never reach the repository.
        if (SKIP_NAMES.has(name) || name.startsWith('._')) continue
        walk(toPosix(path.join(rel, name)))
      }
    } else {
      out.add(rel)
    }
  }
  for (const entry of pkg.files ?? []) if (fs.existsSync(path.join(root, entry))) walk(entry)
  for (const entry of EXTRA_FILES) if (fs.existsSync(path.join(root, entry))) out.add(entry)
  return [...out].sort()
}

function readToken () {
  const fromEnv = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  if (fromEnv) return fromEnv
  const file = option('token-file', path.join(os.homedir(), '.dsh', 'github-token'))
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim()
  if (process.platform === 'darwin') {
    try {
      return execSync('security find-internet-password -s github.com -w', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch { /* no keychain entry */ }
  }
  return ''
}

async function api (endpoint, { method = 'GET', body, token = '' } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'dsh-tdx-publish',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(`${API}${endpoint}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await response.text()
  let parsed = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = text }
  return { status: response.status, ok: response.ok, body: parsed }
}

const blobSha = buffer => createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`
const brief = body => JSON.stringify(body).slice(0, 300)

async function main () {
  console.log(`发布 ${root}（${pkg.name}@${pkg.version}）→ ${REPO}@${BRANCH}${DRY ? '（dry-run）' : ''}`)

  const local = new Map(collect().map(rel => [rel, fs.readFileSync(path.join(root, rel))]))

  const ref = await api(`/repos/${REPO}/git/ref/heads/${BRANCH}`)
  if (!ref.ok) throw new Error(`读取 ${REPO}@${BRANCH} 失败：${ref.status} ${brief(ref.body)}`)
  if (ref.body?.object?.type !== 'commit') throw new Error(`${BRANCH} 不是提交引用：${brief(ref.body?.object)}`)
  const head = ref.body.object.sha
  const commit = await api(`/repos/${REPO}/git/commits/${head}`)
  if (!commit.ok) throw new Error(`读取远端提交失败：${commit.status} ${brief(commit.body)}`)
  const baseTree = commit.body.tree.sha
  const tree = await api(`/repos/${REPO}/git/trees/${baseTree}?recursive=1`)
  if (!tree.ok) throw new Error(`读取远端文件树失败：${tree.status} ${brief(tree.body)}`)
  const remote = new Map((tree.body.tree ?? []).filter(entry => entry.type === 'blob').map(entry => [entry.path, entry.sha]))

  const changed = []
  const unchanged = []
  for (const [rel, buffer] of local) {
    const sha = blobSha(buffer)
    if (remote.get(rel) === sha) unchanged.push(rel)
    else changed.push({ path: rel, buffer, existed: remote.has(rel) })
  }
  const deleted = []
  for (const rel of remote.keys()) {
    if (local.has(rel)) continue
    if (PRUNE && MANAGED_DIRS.some(dir => rel.startsWith(dir))) deleted.push(rel)
    else console.log(`  ? 远端多出 ${rel}（不在发布清单内，未处理）`)
  }

  console.log(`远端 HEAD ${head.slice(0, 8)}；本地 ${local.size} 个文件，${changed.length} 个有变化，${unchanged.length} 个未变，${deleted.length} 个待删除`)
  for (const item of changed) console.log(`  ${item.existed ? '~' : '+'} ${item.path}（${kb(item.buffer.length)}）`)
  for (const rel of deleted) console.log(`  - ${rel}`)
  if (!changed.length && !deleted.length) {
    console.log('远端已是最新，无需推送。')
    return
  }
  if (DRY) {
    console.log(`\n[dry] 一次提交会推送 ${changed.length} 个文件、删除 ${deleted.length} 个；提交信息：${MESSAGE}`)
    return
  }

  const token = readToken()
  if (!token) {
    console.error([
      '取不到 GitHub token。三选一：',
      '  · 环境变量：GITHUB_TOKEN=<你的 token> node scripts/publish-github.mjs',
      `  · 文件：把 token 写进 ${path.join(os.homedir(), '.dsh', 'github-token')}，再直接跑脚本`,
      '  · macOS：security add-internet-password -s github.com -a <用户名> -w <token>',
    ].join('\n'))
    process.exit(1)
  }
  const me = await api('/user', { token })
  if (!me.ok) throw new Error(`token 认证失败：${me.status} ${brief(me.body)}`)
  console.log(`认证身份：${me.body.login}`)

  const entries = []
  for (const item of changed) {
    const res = await api(`/repos/${REPO}/git/blobs`, { method: 'POST', token, body: { content: item.buffer.toString('base64'), encoding: 'base64' } })
    if (!res.ok) throw new Error(`创建 blob 失败（${item.path}）：${res.status} ${brief(res.body)}`)
    entries.push({ path: item.path, mode: '100644', type: 'blob', sha: res.body.sha })
  }
  for (const rel of deleted) entries.push({ path: rel, mode: '100644', type: 'blob', sha: null })

  const push = async list => {
    const nextTree = await api(`/repos/${REPO}/git/trees`, { method: 'POST', token, body: { base_tree: baseTree, tree: list } })
    if (!nextTree.ok) return { ok: false, step: 'tree', status: nextTree.status, body: nextTree.body }
    const nextCommit = await api(`/repos/${REPO}/git/commits`, { method: 'POST', token, body: { message: MESSAGE, tree: nextTree.body.sha, parents: [head] } })
    if (!nextCommit.ok) return { ok: false, step: 'commit', status: nextCommit.status, body: nextCommit.body }
    const nextRef = await api(`/repos/${REPO}/git/refs/heads/${BRANCH}`, { method: 'PATCH', token, body: { sha: nextCommit.body.sha, force: false } })
    if (!nextRef.ok) return { ok: false, step: 'ref', status: nextRef.status, body: nextRef.body }
    return { ok: true, sha: nextCommit.body.sha }
  }

  let result = await push(entries)
  let skippedWorkflow = false
  if (!result.ok && entries.some(entry => entry.path.startsWith(WORKFLOW_PREFIX))) {
    // A token without the `workflow` scope is refused for any push that touches
    // a workflow file. Retry without it so the release still lands.
    skippedWorkflow = true
    result = await push(entries.filter(entry => !entry.path.startsWith(WORKFLOW_PREFIX)))
  }
  if (!result.ok) throw new Error(`推送失败（${result.step}）：${result.status} ${brief(result.body)}`)

  console.log(`已推送 ${result.sha.slice(0, 8)} → https://github.com/${REPO}/commit/${result.sha}`)
  console.log(`对比：https://github.com/${REPO}/compare/${head.slice(0, 8)}...${result.sha.slice(0, 8)}`)
  if (skippedWorkflow) {
    console.log(`⚠️ ${WORKFLOW_PREFIX}checks.yml 未推送：token 缺少 workflow 作用域。请在网页手动更新：https://github.com/${REPO}/edit/${BRANCH}/${WORKFLOW_PREFIX}checks.yml`)
  }
}

main().catch(error => {
  console.error(`发布失败：${error?.message ?? error}`)
  process.exit(1)
})
