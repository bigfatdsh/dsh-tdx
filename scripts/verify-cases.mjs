/**
 * Live behavioural suite for `tdx_verify`.
 *
 * The unit tests cover pure extraction logic; this script checks the actual
 * verdicts against real evidence (quotes / valuation / financial reports) for
 * the sentence patterns that repeatedly produced wrong verdicts:
 *
 *   - fabricated numbers (thousands separators, negatives, ranges, full-width ％)
 *   - period returns and year-on-year percentages misread as daily change
 *   - report-period figures compared against the latest report
 *   - subject attribution across multiple securities
 *   - compliance wording, including negated forms
 *
 * Run: node scripts/verify-cases.mjs   (network + local TDX data required)
 */
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = p => import(pathToFileURL(path.join(ROOT, p)).href)

const { verifyDraft } = await load('lib/analysis/verify.js')
const { quotes, finance, stockDetail: _unused, disposePool } = await load('lib/tdx/provider.js')
const { stockDetail } = await load('lib/providers/eastmoney.js')
const { setRuntime } = await load('lib/runtime.js')
const { createConfig } = await load('lib/core/config.js')
const { locateTdx } = await load('lib/core/paths.js')

const config = createConfig({})
const home = locateTdx({ config, probeProcess: false })
setRuntime({ config, home, version: 'dev', packageName: 'dsh-tdx' })

const codes = [
  { code: '600519', market: 1 },
  { code: '601398', market: 1 },
  { code: '600183', market: 1 },
  { code: '600029', market: 1 },
]
const quoteResult = await quotes(codes, { config, home })
const quoteOf = code => quoteResult.quotes.find(q => q.code === code)
const detailOf = async code => {
  const em = await stockDetail({ code, market: 1 }).catch(() => null)
  if (em && (em.marketCap || em.floatMarketCap)) return em
  try {
    const { xueqiuQuote } = await load('lib/providers/xueqiu.js')
    const xq = await xueqiuQuote(code, { market: 1 })
    return { ...xq, valuationSource: 'xueqiu' }
  } catch { return em }
}
const financeOf = async code => finance({ code, market: 1 }, { config, home, limit: 8, includeStatements: false }).catch(() => null)

const moutai = quoteOf('600519')
const icbc = quoteOf('601398')
const moutaiDetail = await detailOf('600519')
const moutaiFinance = await financeOf('600519')
const moutaiRows = moutaiFinance?.eastmoney?.performance ?? []
const row2026H1 = moutaiRows.find(r => String(r.reportDate).startsWith('2026-06'))
const row2024 = moutaiRows.find(r => String(r.reportDate).startsWith('2024-12'))
const rowLatest = moutaiFinance?.eastmoney?.latest
const icbcDetail = await detailOf('601398')

const yi = v => (v / 1e8).toFixed(2)
// Caliber wording: `performance.revenue` is 营业总收入 and `performance.netProfit`
// is 归母净利润. `tdx_verify` compares 营业收入 / 净利润 against the income
// statement (营业收入 = 营业总收入 − 利息净收入等, 净利润 = 利润总额 − 所得税), so a
// draft that labels the performance-table figure as 营业收入 / 净利润 is a caliber
// error. The two PASS cases below therefore name the caliber they use.
const cases = [
  // expected PASS
  { name: '当日涨跌幅正确', draft: `贵州茅台（600519）涨跌幅 ${moutai.pct.toFixed(2)}%。不构成投资建议。`, want: 'pass' },
  { name: '同比涨幅正确', draft: `贵州茅台（600519）2026 三季报营业收入同比上涨 ${rowLatest.revenueYoY.toFixed(2)}%。不构成投资建议。`, want: 'pass' },
  { name: '中报归母净利润正确', draft: `贵州茅台（600519）2026 中报归母净利润 ${yi(row2026H1.netProfit)} 亿元。不构成投资建议。`, want: 'pass' },
  { name: '历史年报营业总收入正确', draft: `贵州茅台（600519）2024 年营业总收入 ${yi(row2024.revenue)} 亿元。不构成投资建议。`, want: 'pass' },
  { name: '流通市值正确', draft: `工商银行（601398）流通市值 ${(icbcDetail.floatMarketCap / 1e12).toFixed(2)} 万亿元。不构成投资建议。`, want: 'pass' },
  { name: '总市值正确', draft: `贵州茅台（600519）总市值 ${(moutaiDetail.marketCap / 1e12).toFixed(2)} 万亿元。不构成投资建议。`, want: 'pass' },
  { name: '无风险利率不是承诺', draft: `贵州茅台（600519）估值以无风险利率 2.5% 折现。不构成投资建议。`, want: 'pass' },
  { name: '否定式满仓', draft: `贵州茅台（600519）估值偏高，建议不要满仓。不构成投资建议。`, want: 'pass' },
  { name: '描述性别名不校验名称', draft: `白酒龙头（600519）估值偏低。不构成投资建议。`, want: 'pass' },
  { name: '换手率不被当涨跌幅', draft: `贵州茅台（600519）今日上涨，换手率 ${Number.isFinite(moutai.turnover) ? moutai.turnover.toFixed(2) : '0.31'}%。不构成投资建议。`, want: 'pass', skip: !Number.isFinite(moutai.turnover) },
  { name: '现价正确', draft: `贵州茅台（600519）现价 ${moutai.price} 元。不构成投资建议。`, want: 'pass' },
  {
    name: '多标的主语归属',
    draft: `贵州茅台（600519）收盘 ${moutai.price} 元；工商银行（601398）收盘 ${icbc.price} 元。总市值 ${(moutaiDetail.marketCap / 1e12).toFixed(2)} 万亿元、工商银行总市值 ${(icbcDetail.marketCap / 1e12).toFixed(2)} 万亿元。不构成投资建议。`,
    want: 'pass',
  },

  // expected FAIL
  { name: '日期开头的涨跌幅', draft: `贵州茅台（600519）在 12 月 2 日涨跌幅 +9.99%。不构成投资建议。`, want: 'fail' },
  { name: '全角百分号', draft: `贵州茅台（600519）涨跌幅 +9.99％。不构成投资建议。`, want: 'fail' },
  { name: '千分位市值', draft: `工商银行（601398）总市值 99,999 亿元。不构成投资建议。`, want: 'fail' },
  { name: '负数净利润', draft: `南方航空（600029）净利润 -999 亿元。不构成投资建议。`, want: 'fail' },
  { name: '区间营收', draft: `贵州茅台（600519）营业收入 9999-10000 亿元。不构成投资建议。`, want: 'fail' },
  { name: '正文价格错误', draft: `生益科技（600183）现价 99 元。不构成投资建议。`, want: 'fail' },
  { name: '多标的无主语编造', draft: `总市值 3.8 万亿元。\n贵州茅台（600519）；工商银行（601398）。不构成投资建议。`, want: 'fail' },
  { name: '确定性表述', draft: `贵州茅台（600519）明年股价将翻倍。不构成投资建议。`, want: 'fail' },
  { name: '同比数字错误', draft: `贵州茅台（600519）2026 三季报营业收入同比上涨 9.82%。不构成投资建议。`, want: 'fail' },
  { name: '中报数字错误', draft: `贵州茅台（600519）2026 中报净利润 645 亿元。不构成投资建议。`, want: 'fail' },
]

const claimCases = [
  {
    name: 'price claim 绝对容差',
    claims: [{ code: '600519', field: 'price', value: Number((moutai.price + 22).toFixed(2)) }],
    draft: '贵州茅台（600519）收盘价。不构成投资建议。',
    want: 'fail',
  },
  {
    name: 'marketCap claim 万亿单位',
    claims: [{ code: '600519', field: 'marketCap', value: `${(moutaiDetail.marketCap / 1e12).toFixed(2)}万亿` }],
    draft: '贵州茅台（600519）市值。不构成投资建议。',
    want: 'pass',
  },
]

let failures = 0
for (const item of [...cases, ...claimCases]) {
  if (item.skip) { console.log(`skip ${item.name.padEnd(14)} → 证据缺失，跳过`); continue }
  const result = await verifyDraft({ draft: item.draft, claims: item.claims ?? [], config, home })
  const ok = item.want === 'pass' ? result.verdict === 'pass' : result.verdict === 'fail'
  if (!ok) failures += 1
  const codesText = result.issues.map(i => `${i.level}:${i.code}`).join(', ')
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${item.name.padEnd(14)} → ${result.verdict}（期望 ${item.want}）${codesText ? ` [${codesText}]` : ''}`)
}
console.log(`\n${failures === 0 ? 'verify 行为用例全部通过' : `${failures} 个用例不符合预期`}`)
disposePool()
process.exit(failures === 0 ? 0 : 1)
