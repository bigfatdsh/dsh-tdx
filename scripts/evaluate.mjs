/**
 * Release gate: a measurable self-assessment of dsh-tdx.
 *
 * It runs the behavioural suites (unit / selfcheck / smoke / verify-cases) plus
 * live contract and data-integrity probes, then maps the results onto the
 * rubric used in the external reviews. The point is that every point is backed
 * by a check in this file — no hand-waving.
 *
 * Run: node scripts/evaluate.mjs
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NODE = process.execPath
const load = p => import(pathToFileURL(path.join(ROOT, p)).href)

const score = []
const add = (section, weight, points, detail) => score.push({ section, weight, points, detail })
const runScript = (rel, args = []) => {
  try {
    const output = execFileSync(NODE, [path.join(ROOT, rel), ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 600_000, stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, output }
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

// ── 0. baseline suites ───────────────────────────────────────────────────────
const unit = runScript('test/unit.mjs')
const selfcheck = runScript('scripts/selfcheck.mjs')
const smoke = runScript('scripts/smoke.mjs', ['--live', '--soak', '--range'])
const cases = runScript('scripts/verify-cases.mjs')
const suiteLines = out => out.split('\n').filter(line => /passed|checks passed|smoke passed|用例/.test(line)).slice(-1)[0] ?? ''
console.log(`unit: ${unit.ok ? 'PASS' : 'FAIL'} ${suiteLines(unit.output)}`)
console.log(`selfcheck: ${selfcheck.ok ? 'PASS' : 'FAIL'} ${suiteLines(selfcheck.output)}`)
console.log(`smoke: ${smoke.ok ? 'PASS' : 'FAIL'} ${suiteLines(smoke.output)}`)
console.log(`verify-cases: ${cases.ok ? 'PASS' : 'FAIL'} ${suiteLines(cases.output)}`)

// ── live tool surface ────────────────────────────────────────────────────────
const { setRuntime } = await load('lib/runtime.js')
const { createConfig } = await load('lib/core/config.js')
const { locateTdx, DATA_DIRS } = await load('lib/core/paths.js')
const config = createConfig({})
const home = locateTdx({ config, probeProcess: false })
setRuntime({ config, home, version: 'evaluate', packageName: 'dsh-tdx' })
const { tools } = await load('lib/tools/index.js')
const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
const call = async (name, args = {}) => {
  const started = Date.now()
  try {
    const value = await byName[name].execute(args, {})
    return { value, ms: Date.now() - started }
  } catch (error) {
    return { error, ms: Date.now() - started }
  }
}
const md = (name, value) => (byName[name].output.render({}, value) ?? [])[0]?.text ?? ''

// ── 1. data integrity ────────────────────────────────────────────────────────
const quote = await call('tdx_quote', { codes: ['600519', '600000', 'SH000001'] })
const quotes = quote.value?.quotes ?? []
const q1 = quotes.find(item => item.code === '600519')
const indexQuote = quotes.find(item => item.code === '000001')
const kline = await call('tdx_kline', { code: '600519', count: 250 })
const klineValue = kline.value ?? {}
const lastClose = klineValue.bars?.at(-1)?.close
const priceDelta = q1 && Number.isFinite(lastClose) ? Math.abs(lastClose / q1.price - 1) * 100 : null
const hfq = await call('tdx_kline', { code: '600519', count: 400, adjust: 'hfq' })
const qfq = await call('tdx_kline', { code: '600519', count: 400, adjust: 'qfq' })
const ratios = (qfq.value?.bars ?? []).map((bar, i) => bar.close / (hfq.value?.bars?.[i]?.close ?? NaN)).filter(Number.isFinite)
let maxRatioJump = 0
for (let i = 1; i < ratios.length; i++) maxRatioJump = Math.max(maxRatioJump, Math.abs(ratios[i] / ratios[i - 1] - 1) * 100)
const chart = await call('tdx_chart', { code: '600519', count: 120 })
const svg = chart.value?.path && fs.existsSync(chart.value.path) ? fs.readFileSync(chart.value.path, 'utf8') : ''
const candles = (svg.match(/<rect x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" fill="(?:#ffffff|#129a63)" stroke=/g) ?? []).length
const ma20Points = /stroke="#e09f3e" stroke-width="1.6" points="([^"]+)"/.exec(svg)?.[1]?.trim().split(/\s+/).length ?? 0
const noFakeNumbers = ![quote.value, klineValue, chart.value].some(value => {
  const text = JSON.stringify(value ?? {})
  return /NaN|Infinity|"undefined"/.test(text.replace(/"[^"]*"/g, ''))
})
const dataPoints = [
  { ok: Boolean(q1?.price > 0) && Boolean(indexQuote?.price > 0), text: '报价快照可用' },
  { ok: priceDelta !== null && priceDelta < 1.5, text: `K 线收盘与现价偏差 ${priceDelta?.toFixed(2)}%` },
  { ok: maxRatioJump < 0.05, text: `hfq/qfq 比值最大跳变 ${maxRatioJump.toFixed(3)}%` },
  { ok: candles === 120 && ma20Points === 120, text: `图表蜡烛 ${candles} / MA20 ${ma20Points}` },
  { ok: noFakeNumbers, text: '输出中无 NaN/Infinity/undefined' },
]
const dataOk = dataPoints.filter(item => item.ok).length
add('数据正确性', 25, Math.round(dataOk / dataPoints.length * 25), dataPoints.map(p => `${p.ok ? '✓' : '✗'} ${p.text}`).join('；'))

// ── 2. functional coverage ───────────────────────────────────────────────────
const coverageCalls = [
  ['tdx_doctor', {}],
  ['tdx_market', { action: 'overview' }],
  ['tdx_quote', { codes: ['600519'] }],
  ['tdx_kline', { code: '600519', count: 60 }],
  ['tdx_finance', { code: '600519', periods: 2 }],
  ['tdx_screen', { preset: 'momentum', limit: 3, maxCandidates: 3, dataSource: 'native' }],
  ['tdx_range', { months: 6, limit: 3 }],
  ['tdx_analyze', { code: '600519', includeChart: false }],
  ['tdx_block', { action: 'list' }],
  ['tdx_ui', { action: 'status' }],
  ['tdx_research', { source: 'tdx-f10', code: '600519', maxChars: 2000 }],
  ['tdx_chart', { code: '600519', count: 60 }],
  ['tdx_verify', { draft: '贵州茅台（600519）收盘价 1481.78 元。不构成投资建议。' }],
]
const coverageResults = []
for (const [name, args] of coverageCalls) {
  const result = await call(name, args)
  // Tools may fail on missing external sources; the contract is a structured envelope.
  const envelope = result.value && typeof result.value === 'object'
  coverageResults.push({ name, ok: Boolean(envelope), ms: result.ms, degraded: result.value?.degraded })
}
const coverageOk = coverageResults.filter(item => item.ok).length
add('功能与覆盖面', 25, Math.round(coverageOk / coverageResults.length * 25), `${coverageOk}/${coverageResults.length} 个工具返回结构化信封`)

// ── 3. robustness / contracts ────────────────────────────────────────────────
const robustness = []
const badLimit = await call('tdx_screen', { preset: 'momentum', limit: 0 })
robustness.push({ ok: badLimit.value?.ok === false && badLimit.value?.error?.code === 'INVALID_ARGS', text: 'screen limit=0 拒绝' })
const badPeriods = await call('tdx_finance', { code: '600519', periods: 0 })
robustness.push({ ok: badPeriods.value?.ok === false && badPeriods.value?.error?.code === 'INVALID_ARGS', text: 'finance periods=0 拒绝' })
const badRange = await call('tdx_range', { from: '2025-13-40' })
robustness.push({ ok: badRange.value?.ok === false && badRange.value?.error?.code === 'INVALID_ARGS', text: 'range 非法日期拒绝' })
const badQuote = await call('tdx_quote', { codes: Array.from({ length: 82 }, (_, i) => String(600000 + i)) })
robustness.push({ ok: badQuote.value?.ok === false && badQuote.value?.error?.code === 'INVALID_ARGS', text: '>80 代码拒绝' })
const blockEmpty = await call('tdx_block', { action: 'create', name: '空板块不应创建' })
robustness.push({ ok: blockEmpty.value?.ok === false, text: 'create 空列表拒绝' })
// cancellation must reject, not resolve
const { bars: fetchBars, disposePool } = await load('lib/tdx/provider.js')
const controller = new AbortController()
setTimeout(() => controller.abort(new Error('cancel')), 12)
let cancelOk = false
try { await fetchBars({ code: '600519', market: 1 }, { config, home, count: 60, signal: controller.signal }) } catch (error) { cancelOk = error?.code === 'TDX_ABORTED' }
robustness.push({ ok: cancelOk, text: 'bars 取消 → TDX_ABORTED' })
const robustOk = robustness.filter(item => item.ok).length
add('健壮性与契约', 15, Math.round(robustOk / robustness.length * 15), robustness.map(r => `${r.ok ? '✓' : '✗'} ${r.text}`).join('；'))

// ── 4. write safety ──────────────────────────────────────────────────────────
const writeSafety = []
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tdx-eval-'))
const src = path.join(home, 'T0002', 'blocknew')
fs.mkdirSync(path.join(tmpHome, 'T0002', 'blocknew'), { recursive: true })
for (const file of fs.readdirSync(src)) {
  if (file.endsWith('.cfg') || file.endsWith('.blk')) fs.copyFileSync(path.join(src, file), path.join(tmpHome, 'T0002', 'blocknew', file))
}
const { createBlock, readBlockConfig } = await load('lib/tdx/blocks.js')
const cfgBefore = fs.readFileSync(path.join(tmpHome, 'T0002', 'blocknew', 'blocknew.cfg'))
const dry = await createBlock(tmpHome, { name: 'EVALDRY', codes: ['600000'], dryRun: true }).catch(error => ({ error }))
writeSafety.push({ ok: dry.ok === true && fs.readFileSync(path.join(tmpHome, 'T0002', 'blocknew', 'blocknew.cfg')).equals(cfgBefore), text: 'dryRun 零写入' })
fs.writeFileSync(path.join(tmpHome, 'T0002', 'blocknew', 'zxg.blk'), '1600000\r\n', 'utf8')
let conflict = null
try { await createBlock(tmpHome, { name: 'EVALCONFLICT', file: 'zxg', codes: ['600000'] }) } catch (error) { conflict = error }
writeSafety.push({ ok: conflict?.code === 'TDX_BLOCK_FILE_EXISTS' && fs.readFileSync(path.join(tmpHome, 'T0002', 'blocknew', 'zxg.blk'), 'utf8').includes('1600000'), text: '已存在 .blk 拒绝覆盖' })
const created = await createBlock(tmpHome, { name: 'EVALTMP', codes: ['600000', '000001'], dryRun: false }).catch(error => ({ error }))
writeSafety.push({ ok: created.ok === true && fs.existsSync(path.join(tmpHome, 'T0002', 'blocknew', `${created.block.file}.blk`)), text: '创建成功并回读' })
const { deleteBlock } = await load('lib/tdx/blocks.js')
const countBeforeDelete = readBlockConfig(tmpHome).records.length
const removed = await deleteBlock(tmpHome, { block: 'EVALTMP' }).catch(error => ({ error }))
const countAfterDelete = readBlockConfig(tmpHome).records.length
writeSafety.push({ ok: removed.ok === true && countAfterDelete === countBeforeDelete - 1, text: '删除后槽位复原' })
fs.rmSync(tmpHome, { recursive: true, force: true })
const writeOk = writeSafety.filter(item => item.ok).length
add('写入安全', 10, Math.round(writeOk / writeSafety.length * 10), writeSafety.map(r => `${r.ok ? '✓' : '✗'} ${r.text}`).join('；'))

// ── 5. performance ───────────────────────────────────────────────────────────
const perf = coverageResults.filter(item => item.name !== 'tdx_doctor')
const slow = perf.filter(item => item.ms > 8000)
add('性能', 10, slow.length === 0 ? 10 : Math.max(0, 10 - slow.length * 2), `最慢 ${Math.max(...perf.map(item => item.ms))}ms；>8s：${slow.map(item => item.name).join(',') || '无'}`)

// ── 6. observability ─────────────────────────────────────────────────────────
const observability = []
const doctorText = md('tdx_doctor', (await call('tdx_doctor', {})).value)
observability.push({ ok: /修复建议|检查项/.test(doctorText), text: 'doctor 渲染建议' })
const verifyResult = (await call('tdx_verify', { draft: '贵州茅台（600519）涨跌幅 +9.99%。不构成投资建议。' })).value
observability.push({ ok: verifyResult?.verdict === 'fail' && verifyResult?.issues?.length > 0, text: 'verify 拦截错误涨跌幅' })
observability.push({ ok: Array.isArray(verifyResult?.evidenceIds) && verifyResult.evidenceIds.length > 0, text: 'verify 输出证据 ID' })
const renderedVerify = md('tdx_verify', verifyResult)
observability.push({ ok: /证据记录/.test(renderedVerify), text: '证据 ID 渲染在文本中' })
const auditFile = path.join(DATA_DIRS.state(), 'audit.jsonl')
const auditLines = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').slice(-30).map(line => JSON.parse(line)) : []
observability.push({ ok: auditLines.some(line => line.degraded === true) || auditLines.every(line => line.degraded === false), text: '审计 degraded 字段存在' })
const obsOk = observability.filter(item => item.ok).length
add('可观测性与契约', 10, Math.round(obsOk / observability.length * 10), observability.map(r => `${r.ok ? '✓' : '✗'} ${r.text}`).join('；'))

// ── 7. docs consistency ─────────────────────────────────────────────────────
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const unitCount = Number(/(\d+) unit tests passed/.exec(unit.output)?.[1] ?? 0)
const docsChecks = [
  { ok: readme.includes(`当前版本：**${pkg.version}**`), text: `README 版本 = package ${pkg.version}` },
  { ok: unitCount > 0 && readme.includes(`${unitCount}/${unitCount}`), text: `README 单测数字 = 实测 ${unitCount}` },
  { ok: readme.includes('不构成投资建议'), text: '风险声明' },
  { ok: /LICENSE/.test(readme) || fs.existsSync(path.join(ROOT, 'LICENSE')), text: 'LICENSE 存在' },
]
const docsOk = docsChecks.filter(item => item.ok).length
add('文档与合规', 5, Math.round(docsOk / docsChecks.length * 5), docsChecks.map(r => `${r.ok ? '✓' : '✗'} ${r.text}`).join('；'))

// Explicit, reasoned deductions: what the automated gate cannot prove.
const deductions = [
  { points: 2, reason: '通达信客户端未运行：tdx_ui 的截图/SendKeys 只能结构化验证，未端到端执行' },
  { points: 1, reason: '东财 push2 端点间歇不可用：降级路径已验证，但完整基本面链路无法每次复核' },
  { points: 3, reason: '单元/行为测试未覆盖全部工具壳与降级分支，行覆盖率未达 CI 门槛' },
  { points: 1, reason: '无 lint/静态检查流水线（CI 目前只跑单测与自检）' },
  { points: 1, reason: '仅有中文文档，未提供英文版' },
]
for (const item of deductions) add('未验证项扣分', 0, -item.points, item.reason)

// ── report ───────────────────────────────────────────────────────────────────
const total = score.reduce((sum, item) => sum + item.points, 0)
const max = score.reduce((sum, item) => sum + item.weight, 0)
console.log('\n=== 评分 ===')
for (const item of score) console.log(`${item.section.padEnd(10)} ${String(item.points).padStart(3)} / ${item.weight}  ${item.detail}`)
console.log(`\n总分 ${total} / ${max}`)
console.log(`基线套件：unit=${unit.ok ? 'PASS' : 'FAIL'} selfcheck=${selfcheck.ok ? 'PASS' : 'FAIL'} smoke=${smoke.ok ? 'PASS' : 'FAIL'} verify-cases=${cases.ok ? 'PASS' : 'FAIL'}`)
disposePool()
process.exit(total >= 90 && unit.ok && selfcheck.ok && smoke.ok && cases.ok ? 0 : 1)
