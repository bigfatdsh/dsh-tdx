import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, mdPath } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { analyze } from '../analysis/analyze.js'
import { generateChart } from '../analysis/chart.js'
import { parseSymbol } from '../core/codes.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const analyzeTool = bridgeTool({
  name: 'tdx_analyze',
  description: 'Produce a structured, evidence-backed research snapshot for one A-share: native TDX quote/K-line, qfq technicals, financial statements and ratios, valuation vs industry peers, risk flags, conditional scenarios, and a confidence score. This is analysis material, not a guarantee. Generate a chart separately with tdx_chart.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '6-digit code or prefixed symbol.' },
      market: { type: 'number', enum: [0, 1, 2], description: 'Optional market override.' },
      horizon: { type: 'string', enum: ['short', 'medium', 'long'], description: 'Scoring horizon. Default medium.' },
      includePeers: { type: 'boolean', description: 'Compare valuation with industry peers. Default true.' },
      includeXueqiu: { type: 'boolean', description: 'Include Xueqiu valuation cross-check. Default true.' },
      includeChart: { type: 'boolean', description: 'Also generate an SVG chart. Default false.' },
    },
    required: ['code'],
    additionalProperties: false,
  },
  timeoutMs: 240_000,
  async execute (args, exec) {
    const { config, home } = context()
    const symbol = parseSymbol(args.code, args.market)
    const result = await analyze(symbol, {
      config, home,
      horizon: args.horizon ?? 'medium',
      includePeers: args.includePeers !== false,
      includeXueqiu: args.includeXueqiu !== false,
      signal: exec.signal,
    })
    let chart = null
    if (args.includeChart) {
      try {
        chart = await generateChart({ code: symbol.code, market: symbol.market, period: 'day', count: 120, config, home, signal: exec.signal })
      } catch (error) {
        result.warnings.push(`图表生成失败：${error.message}`)
      }
    }
    return { ...result, chart, asOf: result.asOf ?? nowIso() }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 分析未完成\n\n**${value.error.code}**：${value.error.message}`
    const s = value.scores ?? {}
    const chart = value.chart ? `\n\n## 图表\n\n![${value.code} K线](${mdPath(value.chart.path)})\n\n[打开 SVG 图表](${mdPath(value.chart.path)})` : ''
    const valuationNote = s.valuationBasis === 'peer-median'
      ? 'PE/PB 与同行业中位'
      : '仅自身 PE/PB（同行不可用或口径不一致）'
    return [
      value.report,
      '',
      '## 评分',
      table(['维度', '评分', '说明'], [
        ['趋势', numberCell(s.trend, 0), '均线/MACD/ADX 综合'],
        ['动量', numberCell(s.momentum, 0), '多周期收益与 RSI'],
        ['质量', numberCell(s.quality, 0), 'ROE/利润率/现金流/负债'],
        ['估值', numberCell(s.valuation, 0), valuationNote],
        ['成长', numberCell(s.growth, 0), '营收/利润同比'],
        ['风险', numberCell(s.risk, 0), `波动/近 ${value.technical?.maxDrawdownWindow ?? '—'} 日回撤/风险标记`],
        ['**综合**', `**${numberCell(s.composite, 1)}**`, `证据完整度 ${value.confidence ?? '—'} / 100`],
      ]),
      chart,
      warningsBlock(value.warnings),
      '',
      metaLine(value),
    ].join('\n')
  },
})
