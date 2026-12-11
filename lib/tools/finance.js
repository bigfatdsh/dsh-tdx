import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { finance } from '../tdx/provider.js'
import { parseSymbol } from '../core/codes.js'
import { BridgeError } from '../core/errors.js'
import { abortFailure, throwIfCancelled } from '../providers/datacenter.js'
import { totalLiabilities, debtRatio } from '../analysis/balance.js'
import { nowIso, num } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

function pick (obj, keys) {
  if (!obj) return '—'
  for (const key of keys) {
    const v = obj[key]
    if (v !== undefined && v !== null && v !== '') return v
  }
  return '—'
}

/** Banks/insurers/brokers have no gross margin: a hard `0.00` reads as "zero margin". */
const FINANCIAL_INDUSTRY = /银行|保险|证券|多元金融/

/** Cross-check rows compare the TDX snapshot with a precise Eastmoney caliber. */
const CHECK_LABELS = {
  native_vs_eastmoney_revenue: '通达信快照收入（口径不可判定）对比营业总收入',
  native_vs_eastmoney_net_profit: '通达信快照利润（口径不可判定）对比归母净利润',
}

function isFinancial (industry) {
  return FINANCIAL_INDUSTRY.test(String(industry ?? ''))
}

/**
 * Gross margin cell. `—` (N/A) when the industry is financial or the source has
 * no value; a genuine `0` from a non-financial keeps rendering as `0.00`.
 */
function marginCell (value, financial) {
  if (financial) return '—'
  if (value === null || value === undefined || value === '') return '—'
  return numberCell(value, 2)
}

/**
 * The four income calibers the verification gate distinguishes, from one
 * Eastmoney income-statement row. Same formulas as `financeSeries()` in
 * lib/analysis/verify.js: 营业总收入 is TOTAL_OPERATE_INCOME; 营业收入 is
 * OPERATE_INCOME, or 营业总收入 minus the three financial-income items when that
 * column is empty (financial issuers are never reduced); 净利润 is
 * TOTAL_PROFIT − INCOME_TAX (the report has no NETPROFIT column); 归母净利润 is
 * PARENT_NETPROFIT. Never inferred from the performance table.
 */
export function incomeCalibers (income) {
  if (!income) return null
  const total = num(income.TOTAL_OPERATE_INCOME)
  const operate = num(income.OPERATE_INCOME)
  const financial = /银行|保险|证券|信托|租赁|期货/.test(String(income.INDUSTRY_NAME ?? ''))
  let revenue = null
  let revenueBasis = '利润表·OPERATE_INCOME'
  if (operate !== null) revenue = operate
  else if (total !== null && financial) {
    revenue = total
    revenueBasis = '利润表·TOTAL_OPERATE_INCOME（金融行业不扣减）'
  } else if (total !== null) {
    revenue = total - (num(income.INTEREST_NI) ?? 0) - (num(income.FEE_COMMISSION_NI) ?? 0) - (num(income.EARNED_PREMIUM) ?? 0)
    revenueBasis = '利润表推导：TOTAL_OPERATE_INCOME−利息净收入−手续费及佣金净收入−已赚保费'
  }
  const totalProfit = num(income.TOTAL_PROFIT)
  const tax = num(income.INCOME_TAX)
  return {
    totalRevenue: { label: '营业总收入', value: total, basis: '利润表·TOTAL_OPERATE_INCOME' },
    revenue: { label: '营业收入', value: revenue, basis: revenueBasis },
    netProfit: { label: '净利润', value: totalProfit !== null && tax !== null ? totalProfit - tax : null, basis: '利润表推导：TOTAL_PROFIT−INCOME_TAX' },
    parentNetProfit: { label: '归母净利润', value: num(income.PARENT_NETPROFIT), basis: '利润表·PARENT_NETPROFIT' },
  }
}

/** Explicit caliber fields: what each number in the result actually means. */
function caliberFields (result) {
  const fromPerformance = (result.eastmoney?.performance?.length ?? 0) > 0
  return {
    'latest.revenue': fromPerformance ? '营业总收入（业绩表 TOTAL_OPERATE_INCOME）' : '通达信快照收入（口径不可判定）',
    'latest.netProfit': fromPerformance ? '归母净利润（业绩表 PARENT_NETPROFIT）' : '通达信快照利润（口径不可判定）',
    'native.zhuyingshouru': '通达信快照收入（口径不可判定，不参与口径比对）',
    'native.jinglirun': '通达信快照利润（口径不可判定，不参与口径比对）',
    income: incomeCalibers(result.eastmoney?.statements?.income?.[0] ?? null),
  }
}

export const financeTool = bridgeTool({
  name: 'tdx_finance',
  description: 'Financial statements and ratios for one A-share: native TDX finance snapshot (revenue, net profit, assets, equity, cash flow, BVPS) plus Eastmoney quarterly performance and balance/income/cash-flow statements plus Xueqiu cross-check. Reports source-period divergences instead of silently choosing one number.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '6-digit code or prefixed symbol.' },
      market: { type: 'number', enum: [0, 1, 2], description: 'Optional market override.' },
      periods: { type: 'number', description: 'Number of recent report periods, 1–8. Default 4.' },
      statements: { type: 'boolean', description: 'Include balance/income/cash-flow statements. Default true.' },
      force: { type: 'boolean', description: 'Bypass the 10-minute cache.' },
    },
    required: ['code'],
    additionalProperties: false,
  },
  timeoutMs: 90_000,
  async execute (args, exec) {
    const { config, home } = context()
    // A pre-cancelled call returns TDX_ABORTED before any source is touched:
    // no degraded fetch, and nothing that could poison a later call's cache.
    throwIfCancelled(exec?.signal)
    const symbol = parseSymbol(args.code, args.market)
    // Validate instead of silently clamping: `periods:0` used to become 4.
    if (args.periods !== undefined) {
      const periods = Number(args.periods)
      if (!Number.isInteger(periods) || periods < 1 || periods > 8) {
        throw new BridgeError('INVALID_ARGS', `periods 必须是 1–8 的整数，收到 ${args.periods}。`, {
          remediation: 'periods 传 1–8 的整数（默认 4）；需要更多报告期请分批调用并自行合并。',
        })
      }
    }
    const periods = args.periods === undefined ? 4 : Number(args.periods)
    try {
      const result = await finance(symbol, { config, home, limit: periods, includeStatements: args.statements !== false, signal: exec?.signal, force: Boolean(args.force) })
      return { ...result, periods, calibers: caliberFields(result), asOf: result.asOf ?? nowIso() }
    } catch (error) {
      // A raw fetch rejection after cancellation must not surface as an English
      // "This operation was aborted" under a generic code.
      if (exec?.signal?.aborted) throw abortFailure(exec.signal)
      throw error
    }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) {
      return `## 财务数据未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n修复建议：${value.error.remediation}` : ''}${value.warnings?.length ? `\n\n### 警告\n\n${value.warnings.map(w => `- ${w}`).join('\n')}` : ''}`
    }
    const latest = value.latest
    const native = value.native
    const perf = value.eastmoney?.performance ?? []
    // `statements:false` carries no statement objects at all: the summary table
    // used to render a full page of "—" for data that was never requested.
    const statements = value.eastmoney?.statements ?? null
    const balance = statements?.balance?.[0]
    const income = statements?.income?.[0]
    const cash = statements?.cashflow?.[0]
    const financial = isFinancial(latest?.industry ?? perf[0]?.industry)
    // Total liabilities must never be "current + long-term": for a bank that sum
    // is ~140x too small. See lib/analysis/balance.js for the fallback chain.
    const liab = totalLiabilities({ balance, native })
    const liabilitySource = liab.source ?? '—'
    // Same derivation as tdx_analyze: balance.js first; Xueqiu's ratio is only a
    // labelled last resort, so the two tools never disagree on the caliber.
    const ratioFromBalance = debtRatio({ balance, native, liabilities: liab.value })
    const perfRows = perf.map(p => [p.reportDate, p.reportType, numberCell(p.eps, 3), moneyCell(p.revenue), moneyCell(p.netProfit), pctCell(p.revenueYoY), pctCell(p.profitYoY), numberCell(p.roe, 2), marginCell(p.grossMargin, financial)])
    const xq = value.xueqiu?.rows?.[0]
    const xqQuote = value.xueqiuQuote
    const ratio = ratioFromBalance ?? num(xq?.debtRatio)
    const ratioSource = ratioFromBalance !== null ? (liab.source ? '按总负债/总资产' : '资产负债表·资产负债率') : '雪球·资产负债率'
    // A missing value drops its row: "—" (and worse, "—%") reads as a real figure.
    const pct = v => `${numberCell(v, 2)}%`
    const keyRows = [
      // Calibers are not interchangeable: `performance.revenue` is 营业总收入 and
      // `performance.netProfit` is 归母净利润, while the TDX snapshot's single
      // income/profit figures have no caliber a gate can compare. The snapshot
      // rows therefore avoid the words 营业收入/净利润 altogether.
      ['营业总收入', perf.length ? latest?.revenue : null, '业绩表·TOTAL_OPERATE_INCOME', moneyCell],
      ['归母净利润', perf.length ? latest?.netProfit : null, '业绩表·PARENT_NETPROFIT', moneyCell],
      ['通达信快照收入（口径不可判定）', native?.zhuyingshouru, '通达信原生财务快照', moneyCell],
      ['通达信快照利润（口径不可判定）', native?.jinglirun, '通达信原生财务快照', moneyCell],
      ['EPS', latest?.eps, '业绩表·BASIC_EPS', v => numberCell(v, 3)],
      ['加权 ROE', latest?.roe, '业绩表·WEIGHTAVG_ROE（报告期累计，未年化）', pct],
      ['BPS', latest?.bps, '业绩表·BPS', v => numberCell(v, 3)],
      ['总资产', native?.zongzichan ?? balance?.TOTAL_ASSETS, '通达信快照/资产负债表', moneyCell],
      ['总负债', liab.value, liabilitySource, moneyCell],
      ['资产负债率', ratio, ratioSource, pct],
      ['净资产', native?.jingzichan ?? balance?.TOTAL_EQUITY, '通达信快照/资产负债表', moneyCell],
      ['经营现金流', native?.jingyingxianjinliu ?? cash?.NETCASH_OPERATE, '通达信快照/现金流量表', moneyCell],
      ['商誉', balance?.GOODWILL, '资产负债表·GOODWILL', moneyCell],
    ].filter(([, v]) => num(v) !== null).map(([label, v, source, fmt]) => [label, fmt(v), source])
    if (liab.approximate) keyRows.push(['⚠️ 负债口径', '流动+长期负债近似值，可能显著低估', 'Fallback'])
    // All four income calibers, each with its own basis, and only when the
    // income statement itself is there: the performance table cannot stand in
    // for 营业收入 or 净利润.
    const calibers = incomeCalibers(income)
    const statementRows = statements ? [
      ...(calibers ? [
        ['营业总收入', calibers.totalRevenue.value, calibers.totalRevenue.basis],
        ['营业收入', calibers.revenue.value, calibers.revenue.basis],
        ['净利润', calibers.netProfit.value, calibers.netProfit.basis],
        ['归母净利润', calibers.parentNetProfit.value, calibers.parentNetProfit.basis],
      ] : []),
      ['营业利润', income?.OPERATE_PROFIT, '利润表·OPERATE_PROFIT'],
      ['利润总额', income?.TOTAL_PROFIT, '利润表·TOTAL_PROFIT'],
      ['扣非净利润', income?.DEDUCT_PARENT_NETPROFIT, '利润表·DEDUCT_PARENT_NETPROFIT'],
      ['经营现金流净额', cash?.NETCASH_OPERATE, '现金流量表·NETCASH_OPERATE'],
      ['投资现金流净额', cash?.NETCASH_INVEST, '现金流量表·NETCASH_INVEST'],
      ['筹资现金流净额', cash?.NETCASH_FINANCE, '现金流量表·NETCASH_FINANCE'],
      ['货币资金', balance?.MONETARYFUNDS, '资产负债表·MONETARYFUNDS'],
      ['应收账款', balance?.ACCOUNTS_RECE, '资产负债表·ACCOUNTS_RECE'],
      ['存货', balance?.INVENTORY, '资产负债表·INVENTORY'],
    ].filter(([, v]) => num(v) !== null).map(([label, v, basis]) => [label, moneyCell(v), basis]) : []
    return [
      `# ${value.code} 财务分析`,
      '',
      `**最新报告期：** ${latest?.reportDate ? `${latest.reportDate}${latest.reportType ? `（${latest.reportType}）` : ''}` : '无可用报告期'}；**来源：** ${value.source}`,
      '',
      '## 关键指标',
      table(['指标', '数值', '口径/来源'], keyRows),
      '',
      ...(perf.length ? [
      '## 业绩序列',
      table(['报告期', '类型', 'EPS', '营业总收入', '归母净利润', '营业总收入同比', '归母净利润同比', 'ROE', '毛利率'], perfRows),
      financial ? `\n_毛利率 N/A：${latest?.industry ?? perf[0]?.industry} 属金融行业，无毛利率口径（不是"毛利率为 0"）。_` : '',
        '',
      ] : []),
      ...(statementRows.length ? ['## 报表摘要', table(['项目', '最新值', '口径/来源'], statementRows), ''] : []),
      '## 数据交叉核对',
      ...(value.checks ?? []).map(c => `- ${CHECK_LABELS[c.name] ?? c.name}：${c.ok === null ? '无法比较' : c.ok ? '一致' : '**不一致**'}（通达信快照 ${moneyCell(c.native)} / 东方财富 ${moneyCell(c.eastmoney)}）`),
      xqQuote ? `- 雪球补充：PE(TTM) ${numberCell(xqQuote.peTtm, 2)} / PB ${numberCell(xqQuote.pb, 3)} / 股息率 ${pctCell(xqQuote.dividendYield)} / 52周 ${numberCell(xqQuote.low52w, 2)}–${numberCell(xqQuote.high52w, 2)}` : '- 雪球补充：不可用',
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
