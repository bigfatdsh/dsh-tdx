import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { finance } from '../tdx/provider.js'
import { parseSymbol } from '../core/codes.js'
import { BridgeError } from '../core/errors.js'
import { totalLiabilities, debtRatio } from '../analysis/balance.js'
import { nowIso } from '../core/util.js'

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
    const symbol = parseSymbol(args.code, args.market)
    // Validate instead of silently clamping: `periods:0` used to become 4.
    if (args.periods !== undefined) {
      const periods = Number(args.periods)
      if (!Number.isInteger(periods) || periods < 1 || periods > 8) {
        throw new BridgeError('INVALID_ARGS', `periods 必须是 1–8 的整数，收到 ${args.periods}。`)
      }
    }
    const periods = args.periods === undefined ? 4 : Number(args.periods)
    const result = await finance(symbol, { config, home, limit: periods, includeStatements: args.statements !== false, signal: exec.signal, force: Boolean(args.force) })
    return { ...result, periods, asOf: result.asOf ?? nowIso() }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 财务数据未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    const latest = value.latest
    const native = value.native
    const perf = value.eastmoney?.performance ?? []
    const balance = value.eastmoney?.statements?.balance?.[0]
    const income = value.eastmoney?.statements?.income?.[0]
    const cash = value.eastmoney?.statements?.cashflow?.[0]
    const financial = isFinancial(latest?.industry ?? perf[0]?.industry)
    // Total liabilities must never be "current + long-term": for a bank that sum
    // is ~140x too small. See lib/analysis/balance.js for the fallback chain.
    const liab = totalLiabilities({ balance, native })
    const liabilitySource = liab.source ?? '—'
    const debtRatioValue = debtRatio({ balance, native, liabilities: liab.value })
    const perfRows = perf.map(p => [p.reportDate, p.reportType, numberCell(p.eps, 3), moneyCell(p.revenue), moneyCell(p.netProfit), pctCell(p.revenueYoY), pctCell(p.profitYoY), numberCell(p.roe, 2), marginCell(p.grossMargin, financial)])
    const xq = value.xueqiu?.rows?.[0]
    const xqQuote = value.xueqiuQuote
    return [
      `# ${value.code} 财务分析`,
      '',
      `**最新报告期：** ${latest?.reportDate ?? '—'}${latest?.reportType ? `（${latest.reportType}）` : ''}；**来源：** ${value.source}`,
      '',
      '## 关键指标',
      table(['指标', '数值', '口径/来源'], [
        ['营业收入', moneyCell(latest?.revenue ?? native?.zhuyingshouru), 'Eastmoney/Native'],
        ['归母净利润', moneyCell(latest?.netProfit ?? native?.jinglirun), 'Eastmoney/Native'],
        ['EPS', numberCell(latest?.eps, 3), 'Eastmoney'],
        ['加权 ROE', numberCell(latest?.roe, 2) + '%', '报告期累计，未年化'],
        ['BPS', numberCell(latest?.bps, 3), 'Eastmoney'],
        ['总资产', moneyCell(native?.zongzichan ?? balance?.TOTAL_ASSETS), 'Native/Balance'],
        ['总负债', moneyCell(liab.value), liabilitySource],
        ['净资产', moneyCell(native?.jingzichan ?? balance?.TOTAL_EQUITY), 'Native/Balance'],
        ['资产负债率', numberCell(debtRatioValue, 2) + '%', liab.source ? '按总负债/总资产' : '—'],
        ...(liab.approximate ? [['⚠️ 负债口径', '流动+长期负债近似值，可能显著低估', 'Fallback']] : []),
        ['经营现金流', moneyCell(native?.jingyingxianjinliu ?? cash?.NETCASH_OPERATE), 'Native/Cashflow'],
        ['商誉', moneyCell(balance?.GOODWILL), 'Balance'],
      ]),
      '',
      '## 业绩序列',
      table(['报告期', '类型', 'EPS', '营收', '归母净利', '营收同比', '净利同比', 'ROE', '毛利率'], perfRows),
      financial ? `\n_毛利率 N/A：${latest?.industry ?? perf[0]?.industry} 属金融行业，无毛利率口径（不是"毛利率为 0"）。_` : '',
      '',
      '## 报表摘要',
      table(['项目', '最新值'], [
        ['营业收入（利润表）', moneyCell(income?.TOTAL_OPERATE_INCOME)],
        ['营业利润', moneyCell(income?.OPERATE_PROFIT)],
        ['利润总额', moneyCell(income?.TOTAL_PROFIT)],
        ['归母净利润', moneyCell(income?.PARENT_NETPROFIT)],
        ['经营现金流净额', moneyCell(cash?.NETCASH_OPERATE)],
        ['投资现金流净额', moneyCell(cash?.NETCASH_INVEST)],
        ['筹资现金流净额', moneyCell(cash?.NETCASH_FINANCE)],
        ['货币资金', moneyCell(balance?.MONETARYFUNDS)],
        ['应收账款', moneyCell(balance?.ACCOUNTS_RECE)],
        ['存货', moneyCell(balance?.INVENTORY)],
      ]),
      '',
      '## 数据交叉核对',
      ...(value.checks ?? []).map(c => `- ${c.name}：${c.ok === null ? '无法比较' : c.ok ? '一致' : '**不一致**'}（Native ${moneyCell(c.native)} / Eastmoney ${moneyCell(c.eastmoney)}）`),
      xqQuote ? `- 雪球补充：PE(TTM) ${numberCell(xqQuote.peTtm, 2)} / PB ${numberCell(xqQuote.pb, 3)} / 股息率 ${pctCell(xqQuote.dividendYield)} / 52周 ${numberCell(xqQuote.low52w, 2)}–${numberCell(xqQuote.high52w, 2)}` : '- 雪球补充：不可用',
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
