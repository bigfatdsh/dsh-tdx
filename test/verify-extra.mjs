#!/usr/bin/env node
/**
 * Regression tests for the `tdx_verify` delivery gate.
 *
 * Self-contained: no network, no TDX install, no shared data directory. Every
 * case runs `verifyDraft` with injected evidence and a frozen clock, so the
 * same input always produces the same verdict. One test per defect found in
 * the 0.16.0 adversarial audit (8) plus the caliber / tolerance / attribution
 * rules added afterwards.
 *
 * Run: node test/verify-extra.mjs      (exit 1 on any failure)
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

// The modules create their state directory on import; keep it out of any profile.
process.env.DSH_TDX_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tdx-verify-'))

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const load = p => import(pathToFileURL(path.join(ROOT, p)).href)
const { verifyDraft, __test: verifyTest } = await load('lib/analysis/verify.js')
const { extractClaims, FIELD_SPECS, CLAIM_FIELDS } = await load('lib/analysis/claims.js')
const { verifyTool } = await load('lib/tools/verify.js')

// ── fixture: 600519 (statements + performance), 000858 (name only), 000001 on both markets ──
const NOW = '2026-12-03T15:00:00+08:00'
const AS_OF = '2026-12-03T07:00:00.000Z'
const PERF = [
  ['2026-09-30', 133283652508.95, 64467425981.95, 1.817947, -0.25, 24.47, 51.53, 216.94963, 89.581094],
  ['2026-06-30', 92278072083.21, 44516880421.86, 1.300099, -1.95, 16.75, 35.57, 200.989755, 89.555213],
  ['2026-03-31', 54702912385.23, 27242512886.45, 6.336009, 1.47, 10.57, 21.76, 216.32235, 89.759218],
  ['2025-12-31', 172054171890.91, 82320067101.68, -1.200097, -4.53, 32.53, 65.66, 195.35545, 91.179552],
  ['2025-09-30', 130903889634.88, 64626746712.18, 6.320002, 6.25, 24.64, 51.53, 205.283142, 91.293383],
  ['2025-06-30', 91093762553.97, 45402962298.1, 9.158168, 8.89, 17.89, 36.18, 189.975286, 91.299309],
]
const INCOME = [
  ['2026-09-30', 133283652508.95, 2181868749.25, -216201.81, 88979846257.79, 89017661971.63, 22300518753.59, 64467425981.95],
  ['2026-06-30', 92278072083.21, 1498223456.16, -183088.17, 61411291686.27, 61438419177.29, 15405088610.51, 44516880421.86],
  ['2026-03-31', 54702912385.23, 752727293.64, -118272.18, 37537008686.42, 37543249644.02, 9389418154.13, 27242512886.45],
  ['2025-12-31', 172054171890.91, 3040293417, -103597.22, 114808950164.24, 114755261605.08, 29444936771.41, 82320067101.68],
  ['2025-09-30', 130903889634.88, 2314175804.16, -55753.36, 89489694566.48, 89403444454.68, 22504639708.51, 64626746712.18],
  ['2025-06-30', 91093762553.97, 1612801823.03, -42669.36, 62768973374.37, 62778000766.82, 15791319317.58, 45402962298.1],
]
const finance = {
  code: '600519',
  eastmoney: {
    performance: PERF.map(([reportDate, revenue, netProfit, revenueYoY, profitYoY, roe, eps, bps, grossMargin]) => ({ reportDate, revenue, netProfit, revenueYoY, profitYoY, roe, eps, bps, grossMargin })),
    statements: {
      income: INCOME.map(([REPORT_DATE, TOTAL_OPERATE_INCOME, INTEREST_NI, FEE_COMMISSION_NI, OPERATE_PROFIT, TOTAL_PROFIT, INCOME_TAX, PARENT_NETPROFIT]) => ({ REPORT_DATE, TOTAL_OPERATE_INCOME, OPERATE_INCOME: null, INTEREST_NI, FEE_COMMISSION_NI, EARNED_PREMIUM: null, OPERATE_PROFIT, TOTAL_PROFIT, INCOME_TAX, PARENT_NETPROFIT, INDUSTRY_NAME: '白酒Ⅱ' })),
      balance: [{ REPORT_DATE: '2026-09-30', TOTAL_ASSETS: 318304891882.72, TOTAL_LIABILITIES: 37883274859.87, TOTAL_EQUITY: 280421617022.85, DEBT_ASSET_RATIO: 11.901569 }],
      cashflow: [{ REPORT_DATE: '2026-09-30', NETCASH_OPERATE: 84059000000 }],
    },
  },
}
finance.eastmoney.latest = finance.eastmoney.performance[0]
const quote = (code, market, name, fields) => ({ code, market, name, source: 'tdx-protocol', asOf: AS_OF, ...fields })
const EVIDENCE = {
  quotes: [
    quote('600519', 1, '贵州茅台', { price: 1485, lastClose: 1481.78, pct: 0.217, open: 1477.02, high: 1485, low: 1466, amount: 4403979264, vol: 2983400 }),
    quote('000858', 0, '五粮液', { price: 74.05, lastClose: 74.12, pct: -0.0944 }),
    quote('000001', 0, '平安银行', { price: 12.1, lastClose: 12.11, pct: -0.083 }),
    quote('000001', 1, '上证指数', { price: 3664.02, lastClose: 3667.76, pct: -0.102 }),
  ],
  valuations: {
    600519: { code: '600519', market: 1, name: '贵州茅台', price: 1485, peTtm: 22.594, pb: 6.845, marketCap: 1856371177485, floatMarketCap: 1856371177485, turnover: 0.24, dividendYield: 3.611, source: 'xueqiu', valuationSource: 'xueqiu' },
  },
  financials: { 600519: finance },
  dividends: { 600519: [{ reportDate: '2026-09-30', cashPer10: 256, bonusPer10: null, transferPer10: null }, { reportDate: '2025-12-31', cashPer10: 280.2423, bonusPer10: null, transferPer10: null }] },
  bars: { 600519: [['2026-11-30', 1465.5], ['2026-12-01', 1481.06], ['2026-12-02', 1481.78], ['2026-12-03', 1485]].map(([date, close]) => ({ date, close })) },
  nameMap: new Map([['1:600519', '贵州茅台'], ['0:000858', '五粮液'], ['0:000001', '平安银行'], ['1:000001', '上证指数']]),
}
// Only the native snapshot: every caliber-specific field is missing.
const NATIVE_ONLY = { ...EVIDENCE, financials: { 600519: { code: '600519', native: { zhuyingshouru: 130971000000, jinglirun: 64467425981.95, updatedDate: 20261031 } } } }
// Performance table without the statements: only 营业总收入 / 归母净利润 exist.
const PERFORMANCE_ONLY = { ...EVIDENCE, financials: { 600519: { code: '600519', eastmoney: { performance: finance.eastmoney.performance, latest: finance.eastmoney.latest } } } }

const DIS = '本文不构成投资建议。'
const D = t => (t.endsWith('。') ? t : `${t}。`) + DIS
const MT = '贵州茅台（600519）'

async function run (draft, claims = [], options = {}) {
  try {
    return await verifyDraft(draft, claims, { evidence: EVIDENCE, now: NOW, ...options })
  } catch (error) {
    return { thrown: error, code: error?.code ?? null }
  }
}
const codesOf = result => (result.issues ?? []).map(issue => issue.code)
const levelOf = (result, code) => (result.issues ?? []).find(issue => issue.code === code)?.level ?? null

const results = []
async function test (name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error?.message ?? String(error) })
  }
}

// ── 1. a bare year is not a return window; a skipped window is never silent ──
await test('1a 裸年份不是区间窗口：2026年涨跌幅 +5.0% 被拦下', async () => {
  const result = await run(D('2026年贵州茅台（600519）涨跌幅 +5.0%'))
  assert.equal(result.verdict, 'fail')
  assert.ok(codesOf(result).includes('PCT_MISMATCH'))
  assert.equal(extractClaims('2026年涨幅 5%').changes[0].period.window, false)
  assert.equal(extractClaims('2026年12月涨幅 5%').changes[0].period.window, true, '年月是区间')
})
await test('1b 区间跳过产出 WINDOW_SKIPPED（low），strict 下升为 high', async () => {
  assert.deepEqual(extractClaims('20日涨幅 12%，近5日上涨 3%，今日涨跌幅 +0.29%').changes.map(c => c.period.window), [true, true, false])
  assert.equal(extractClaims('近3年涨幅 5%').changes[0].period.window, true)
  assert.equal(extractClaims('过去5日涨幅 5%').changes[0].period.window, true)
  assert.equal(extractClaims('年初至今涨幅 5%').changes[0].period.window, true)
  const soft = await run(D(`${MT}近5日涨幅 99%`))
  assert.equal(soft.verdict, 'warn')
  assert.equal(levelOf(soft, 'WINDOW_SKIPPED'), 'low')
  assert.ok(!codesOf(soft).includes('PCT_MISMATCH'))
  const hard = await run(D(`${MT}近5日涨幅 99%`), [], { strict: true })
  assert.equal(hard.verdict, 'fail')
  assert.equal(levelOf(hard, 'WINDOW_SKIPPED'), 'high')
})

await test('1c 其它交易日的涨跌幅按当日日线核对，无日线只报 WARN', async () => {
  const fabricated = await run(D(`${MT}12 月 2 日涨跌幅 +9.99%`))
  assert.equal(fabricated.verdict, 'fail', '12-02 实际 +0.0486%')
  assert.ok(codesOf(fabricated).includes('PCT_MISMATCH'))
  assert.equal((await run(D(`${MT}12 月 2 日涨跌幅 +0.05%`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}2026年12月2日涨跌幅 +0.05%`))).verdict, 'pass')
  const weekend = await run(D(`${MT}11 月 29 日涨跌幅 +0.22%`))
  assert.equal(weekend.verdict, 'warn')
  assert.equal(levelOf(weekend, 'CHANGE_DATE_MISMATCH'), 'medium')
  assert.ok(!codesOf(weekend).includes('PCT_MISMATCH'))
})

// ── 2. 同比/环比 + 百分数 is its own claim, bound to the nearest metric ──────
await test('2a 同比百分数绑定最近指标词并与 yoy 证据比对', async () => {
  const parsed = extractClaims('营业收入 1332.84 亿元，同比增长 88.88%')
  assert.equal(parsed.changes.length, 1)
  assert.equal(parsed.changes[0].basis, 'yoy')
  assert.equal(parsed.changes[0].metric, 'revenue')
  const result = await run(D(`${MT}营业收入 1332.84 亿元，同比增长 88.88%`))
  assert.equal(result.verdict, 'fail')
  assert.ok(result.issues.some(issue => issue.code === 'FACT_MISMATCH' && issue.detail?.basis === 'yoy'))
})
await test('2b 真值同比不再拿绝对值去比', async () => {
  const parsed = extractClaims('营业收入同比增长 1.82%')
  assert.equal(parsed.facts.length, 0, '同比百分数不得落到事实分支')
  assert.equal(parsed.changes[0].period.yoy, true)
  const result = await run(D(`${MT}营业收入同比增长 1.82%`))
  assert.equal(result.verdict, 'pass')
  const decline = extractClaims('净利润同比下降 0.25%')
  assert.equal(decline.changes[0].pct, -0.25)
  assert.equal((await run(D(`${MT}净利润同比下降 0.25%`))).verdict, 'pass')
})
await test('2c 无法绑定指标的同比只报 PERIOD_UNRESOLVED', async () => {
  const result = await run(D(`${MT}同比增长 5%`))
  assert.equal(result.verdict, 'warn')
  assert.equal(levelOf(result, 'PERIOD_UNRESOLVED'), 'low')
})

// ── 3. one field table for prose and claims[]; no evidence → WARN ───────────
await test('3a 正文能抽到的字段都在 claims[] 枚举里', () => {
  const samples = [
    '毛利率 91.2%，EPS 12.34 元，成交额 88.88 亿元，换手率 5.5%，股息率 9.9%',
    '上证指数 9,999.99 点，每股净资产 21.69 元，资产负债率 50%，营业利润 88.98 亿元',
    '总资产 99999 亿元，净资产 99 亿元，经营现金流净额 99 亿元，10派999元',
    '现价 1485 元，昨收 1480 元，开盘价 1477 元，最高价 1490 元，最低价 1466 元，成交量 298 万股',
    '营业总收入 1332.84 亿元，营业收入 1311.02 亿元，归母净利润 644.67 亿元，净利润 667.17 亿元',
    'PE(TTM) 22.59 倍，动态PE 22.6 倍，静态PE 22 倍，PB 6.85 倍，总市值 1.86 万亿，流通市值 1.86 万亿，目标价 1800 元',
  ]
  for (const sample of samples) {
    for (const fact of extractClaims(sample).facts) {
      assert.ok(CLAIM_FIELDS.includes(fact.field), `${fact.field} 不在 claims[] 枚举里（${sample}）`)
    }
  }
  for (const field of ['grossMargin', 'eps', 'amount', 'turnover', 'dividendYield', 'indexLevel', 'bps', 'debtRatio', 'opProfit', 'assets', 'equity', 'opCash', 'dividend']) {
    assert.ok(FIELD_SPECS[field], `字段表缺少 ${field}`)
  }
  const schema = verifyTool.parameters.properties.claims.items.properties.field
  assert.deepEqual(schema.enum, [...CLAIM_FIELDS], '工具 schema 的 field 枚举必须与字段表一致')
})
await test('3b 编造的扩展指标被拦下', async () => {
  const fabricated = [
    '毛利率 91.2%', 'EPS 12.34 元', '成交额 88.88 亿元', '换手率 5.5%', '股息率 9.9%',
    '每股净资产 21.69 元', '资产负债率 50%', '营业利润 88.98 亿元', '总资产 99999 亿元',
    '净资产 99 亿元', '经营现金流净额 99 亿元', '10派999元',
  ]
  for (const text of fabricated) {
    const result = await run(D(`${MT}${text}`))
    assert.equal(result.verdict, 'fail', `「${text}」应当 fail，实际 ${result.verdict}（${codesOf(result).join(',')}）`)
  }
  const index = await run(D('上证指数 9,999.99 点'))
  assert.equal(index.verdict, 'fail')
})
await test('3c 抽不到证据的字段报 WARN，不静默', async () => {
  const result = await run(D(`${MT}净利率 50%`))
  assert.equal(result.verdict, 'warn')
  assert.equal(levelOf(result, 'UNVERIFIED_FACT'), 'medium')
  assert.equal((await run(D(`${MT}净利率 50%`), [], { strict: true })).verdict, 'fail')
})

// ── 4. report period: candidate rows, never "first row of the year" ─────────
await test('4a 前三季度/上半年/单季映射到正确的行', async () => {
  const rows = verifyTest.resolveFinanceRow(finance, { reportYear: 2025, reportKind: '前三季度' })
  assert.ok(Array.isArray(rows) && rows.length === 1 && rows[0].reportDate === '2025-09-30')
  assert.equal((await run(D(`${MT}2025 前三季度归母净利润 646.27 亿元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}2026 年上半年归母净利润 445.17 亿元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}2026年第三季度单季归母净利润 199.50 亿元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}2026年第三季度单季归母净利润 644.67 亿元`))).verdict, 'fail', '累计值不能当单季')
})
await test('4b 只写年份时命中任一行即通过', async () => {
  const rows = verifyTest.resolveFinanceRow(finance, { reportYear: 2025, reportKind: null })
  assert.equal(rows.length, 3, '2025 年的三行都是候选')
  assert.equal((await run(D(`${MT}2025 年归母净利润 646.27 亿元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}2025 年归母净利润 700 亿元`))).verdict, 'fail')
})
await test('4c 报告期不在快照：PERIOD_UNRESOLVED（low），strict 下 high', async () => {
  const soft = await run(D(`${MT}2023 年报净利润 700 亿元`))
  assert.equal(soft.verdict, 'warn')
  assert.equal(levelOf(soft, 'PERIOD_UNRESOLVED'), 'low')
  assert.equal((await run(D(`${MT}2023 年报净利润 700 亿元`), [], { strict: true })).verdict, 'fail')
})

// ── 5. attribution: name → code, explicit code wins, one stock per number ───
await test('5a 纯中文名参与归属，后一只股票的数字归它自己', async () => {
  const result = await run(D(`${MT}现价 1485.00 元；五粮液现价 74.05 元，今日涨跌幅 -0.09%。`))
  assert.equal(result.verdict, 'pass', result.issues.map(i => i.message).join(' | '))
  const wrong = await run(D(`${MT}现价 1485.00 元；五粮液现价 84.05 元，今日涨跌幅 -0.09%。`))
  assert.equal(wrong.verdict, 'fail')
  assert.equal((await run(D('贵州茅台今日涨跌幅 +0.22%'))).verdict, 'pass')
  assert.equal((await run(D('贵州茅台今日涨跌幅 +9.99%'))).verdict, 'fail')
})
await test('5b 指数别名不得压过显式代码', async () => {
  const ok = await run(D('平安银行（000001）现价 12.10 元，沪指涨跌幅 -0.10%'))
  assert.equal(ok.verdict, 'pass', ok.issues.map(i => i.message).join(' | '))
  assert.deepEqual(ok.checked.codes, ['000001'])
  assert.equal((await run(D('平安银行（000001）现价 21.10 元，沪指涨跌幅 -0.10%'))).verdict, 'fail')
})
await test('5c “分别”枚举：第 i 个数字归第 i 只股票', async () => {
  const ok = await run(D(`${MT}与平安银行（000001）今日涨跌幅分别为 +0.22% 和 -0.08%`))
  assert.equal(ok.verdict, 'pass', ok.issues.map(i => i.message).join(' | '))
  assert.equal((await run(D(`${MT}与平安银行（000001）今日涨跌幅分别为 +5.5% 和 -0.08%`))).verdict, 'fail')
})

// ── 6. strict: a missing disclaimer is a failure ────────────────────────────
await test('6 strict=true 缺免责声明 → FAIL', async () => {
  const soft = await run('贵州茅台（600519）现价 1485 元。')
  assert.equal(soft.verdict, 'warn')
  assert.equal(levelOf(soft, 'NO_DISCLAIMER'), 'low')
  const hard = await run('贵州茅台（600519）现价 1485 元。', [], { strict: true })
  assert.equal(hard.verdict, 'fail')
  assert.equal(levelOf(hard, 'NO_DISCLAIMER'), 'high')
  assert.equal(hard.strict, true)
})

// ── 7. unknown claim field / malformed claim → INVALID_ARGS ─────────────────
await test('7 未知字段与缺 code 的 claim 被拒绝为 INVALID_ARGS', async () => {
  const unknown = await run(D(MT), [{ code: '600519', field: 'foo', value: 1 }])
  assert.equal(unknown.code, 'INVALID_ARGS')
  const missing = await run(D(MT), [{ field: 'price', value: 1485 }])
  assert.equal(missing.code, 'INVALID_ARGS')
  const badValue = await run(D(MT), [{ code: '600519', field: 'price', value: null }])
  assert.equal(badValue.code, 'INVALID_ARGS')
  assert.equal(verifyTool.parameters.properties.strict.type, 'boolean')
})

// ── 8. structured claims really fetch their evidence ────────────────────────
await test('8 dividendYield / amount / eps 等 claim 真能取证核对', async () => {
  const cases = [
    [{ code: '600519', field: 'dividendYield', value: 9.9 }, 'fail'],
    [{ code: '600519', field: 'dividendYield', value: 3.611 }, 'pass'],
    [{ code: '600519', field: 'amount', value: '88.88亿' }, 'fail'],
    [{ code: '600519', field: 'amount', value: '44.04亿' }, 'pass'],
    [{ code: '600519', field: 'eps', value: 12.34 }, 'fail'],
    [{ code: '600519', field: 'eps', value: 51.53 }, 'pass'],
    [{ code: '600519', field: 'grossMargin', value: 91.2 }, 'fail'],
    [{ code: '600519', field: 'debtRatio', value: 50 }, 'fail'],
    // Bare terms accept either caliber and record which one matched.
    [{ code: '600519', field: 'revenue', value: '1332.84亿' }, 'pass'],
    [{ code: '600519', field: 'netProfit', value: '644.67亿' }, 'pass'],
    [{ code: '600519', field: 'revenue', value: '9999亿' }, 'fail'],
    [{ code: '600519', field: 'netProfit', value: '9999亿' }, 'fail'],
  ]
  for (const [claim, want] of cases) {
    const result = await run(D(MT), [claim])
    assert.equal(result.verdict, want, `${claim.field}=${claim.value} 期望 ${want}，实际 ${result.verdict}（${codesOf(result).join(',')}）`)
  }
})

// ── 9. caliber: bare terms take either caliber, explicit qualifiers stay strict ──
await test('9a 裸词两口径任一命中并记录；显式限定词严格', async () => {
  assert.equal(verifyTest.operatingRevenue(finance.eastmoney.statements.income[0]).value, 131101999961.51)
  assert.equal((await run(D(`${MT}营业总收入 1332.84 亿元，归母净利润 644.67 亿元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}营业总收入 1311.02 亿元`))).verdict, 'fail', '显式营业总收入不得用营业收入口径的值')
  assert.equal((await run(D(`${MT}归母净利润 667.17 亿元`))).verdict, 'fail', '显式归母净利润不得用净利润口径的值')
  assert.equal((await run(D(`${MT}PE(TTM) 22.59 倍`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}总市值 1.86 万亿，流通市值 1.86 万亿`))).verdict, 'pass')
  const own = await run(D(`${MT}营业收入 1311.02 亿元，净利润 667.17 亿元`))
  assert.equal(own.verdict, 'pass')
  const twin = await run(D(`${MT}营业收入 1332.84 亿元，净利润 644.67 亿元`))
  assert.equal(twin.verdict, 'pass', twin.issues.map(i => i.message).join(' | '))
  assert.ok(twin.caliberNotes.some(note => /营业总收入/.test(note)), '命中口径必须被记录')
  assert.ok(twin.caliberNotes.some(note => /归母净利润/.test(note)))
  const wrong = await run(D(`${MT}营业收入 9999 亿元`))
  assert.equal(wrong.verdict, 'fail')
  const message = wrong.issues.find(issue => issue.code === 'FACT_MISMATCH').message
  assert.match(message, /营业收入/)
  assert.match(message, /营业总收入/)
  assert.match(message, /1311\.02亿/)
  assert.match(message, /1332\.84亿/)
  const claim = await run(D(MT), [{ code: '600519', field: 'revenue', value: '1332.84亿' }])
  assert.equal(claim.verdict, 'pass')
  assert.equal(claim.claims[0].matchedCaliber, '营业总收入')
})
await test('9b 缺口径只 WARN 并说明缺哪个口径，strict 下也不 FAIL；歧义裸词只有一个口径时直接用', async () => {
  const dynamic = await run(D(`${MT}动态PE 22.6 倍`))
  assert.equal(dynamic.verdict, 'warn')
  assert.equal(levelOf(dynamic, 'CALIBER_NO_EVIDENCE'), 'medium')
  assert.match(dynamic.issues[0].message, /PE\(TTM\)/)
  const native = await run(D(`${MT}营业收入 1332.84 亿元`), [], { evidence: NATIVE_ONLY })
  assert.equal(native.verdict, 'warn')
  assert.equal(levelOf(native, 'CALIBER_NO_EVIDENCE'), 'medium')
  assert.match(native.issues.find(i => i.code === 'CALIBER_NO_EVIDENCE').message, /单一口径/)
  const nativeStrict = await run(D(`${MT}营业收入 1332.84 亿元`), [], { evidence: NATIVE_ONLY, strict: true })
  assert.equal(nativeStrict.verdict, 'warn', '口径不可判定不得因 strict 而 FAIL')
  const claim = await run(D(MT), [{ code: '600519', field: 'netProfit', value: '644.67亿' }], { evidence: NATIVE_ONLY })
  assert.equal(claim.verdict, 'warn')
  assert.equal(levelOf(claim, 'CALIBER_NO_EVIDENCE'), 'medium')
  // One caliber available: the bare term uses it as is, without a caliber warning.
  const single = await run(D(`${MT}营业收入 1332.84 亿元，净利润 644.67 亿元`), [], { evidence: PERFORMANCE_ONLY })
  assert.equal(single.verdict, 'pass', single.issues.map(i => i.message).join(' | '))
  assert.ok(!codesOf(single).includes('CALIBER_NO_EVIDENCE'))
  // An explicit qualifier still needs its own caliber.
  const deducted = await run(D(`${MT}扣非净利润 643.25 亿元`), [], { evidence: PERFORMANCE_ONLY })
  assert.equal(deducted.verdict, 'warn')
  assert.equal(levelOf(deducted, 'CALIBER_NO_EVIDENCE'), 'medium')
})

// ── 10. tolerance by field class ────────────────────────────────────────────
await test('10 容差按字段分级：价格绝对、比率/金额相对 + 舍入下限', async () => {
  assert.equal((await run(D(`${MT}现价 1485.00 元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}现价 1485.02 元`))).verdict, 'fail', '价格绝对容差 0.01 元')
  assert.equal((await run(D(`${MT}现价 1485 元`))).verdict, 'pass', '整数写法按 0.5 元舍入')
  assert.equal((await run(D(`${MT}归母净利润 645 亿元`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}归母净利润 700 亿元`))).verdict, 'fail')
  assert.equal((await run(D(`${MT}涨跌幅 +0.22%`))).verdict, 'pass')
  assert.equal((await run(D(`${MT}涨跌幅 +0.3%`))).verdict, 'fail')
  assert.equal(verifyTest.compareValue(10.55, 10.56, 0.02, 'price').ok, true, '显式容差路径不变')
  assert.equal(verifyTest.compareStated('price', 1485, 1485.02).ok, false)
  assert.equal(verifyTest.compareStated('price', 1485, 1485).ok, true)
  assert.equal(verifyTest.compareStated('revenue', 133283652508.95, '1332.84亿').ok, true)
})

// ── 11. injection contract ──────────────────────────────────────────────────
await test('11 注入证据：不联网、不写证据记录、重复运行结果一致', async () => {
  const draft = D(`${MT}现价 1485 元，涨跌幅 +0.22%，2026年三季报营业总收入 1332.84 亿元`)
  const first = await run(draft)
  const second = await run(draft)
  assert.equal(first.verdict, 'pass')
  assert.deepEqual(first, second)
  assert.deepEqual(first.evidenceIds, [])
  assert.equal(first.asOf, new Date(NOW).toISOString())
  // Envelope source: injected evidence is labelled; a run that read nothing says 'none'.
  assert.equal(first.source, 'injected')
  assert.equal(verifyTest.sourceOf({}), 'none')
  assert.deepEqual(verifyTest.sourceOf({ quote: 'tdx-protocol', finance: '' }), { quote: 'tdx-protocol' })
  // Object form (tool layer) still works and honours the injected evidence.
  const viaObject = await verifyDraft({ draft, claims: [], evidence: EVIDENCE, now: NOW })
  assert.deepEqual(viaObject, first)
})

for (const result of results) {
  console.log(`${result.ok ? 'ok  ' : 'FAIL'} - ${result.name}${result.ok ? '' : `\n     ${result.error}`}`)
}
const failed = results.filter(result => !result.ok).length
console.log(`\n${results.length - failed}/${results.length} verify regression tests passed`)
process.exit(failed ? 1 : 0)
