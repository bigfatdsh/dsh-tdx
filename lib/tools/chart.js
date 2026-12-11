import { bridgeTool, warningsBlock, metaLine, DISCLAIMER, mdPath } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { generateChart } from '../analysis/chart.js'
import { parseSymbol, prefixedSymbol, assertIntArg, assertSupportedAsset } from '../core/codes.js'
import { BridgeError } from '../core/errors.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const chartTool = bridgeTool({
  name: 'tdx_chart',
  description: 'Generate a self-contained SVG chart for one A-share: candlesticks, MA20/MA60, volume and MACD. The SVG is saved in the plugin data directory and returned as a path so it can be embedded in the final answer. Stocks and indices only: ETFs/funds, bonds, repo and B-shares are rejected with INVALID_CODE, out-of-range arguments with INVALID_ARGS.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '6-digit code or prefixed symbol.' },
      market: { type: 'number', enum: [0, 1, 2], description: 'Optional market override.' },
      period: { type: 'string', enum: ['day', 'week', 'month'], description: 'Chart period. Default day.' },
      count: { type: 'number', description: 'Bars to draw, 30–500. Default 120.' },
    },
    required: ['code'],
    additionalProperties: false,
  },
  timeoutMs: 90_000,
  async execute (args, exec) {
    // Argument contract first: a rejected call must never reach the network.
    const period = args.period ?? 'day'
    if (!['day', 'week', 'month'].includes(period)) {
      throw new BridgeError('INVALID_ARGS', `period 必须是 day/week/month，收到 ${String(period)}。`, {
        remediation: '图表只支持 day / week / month；不传则使用 day。',
      })
    }
    // `count: 29 → 30` and `501 → 500` were silently clamped; reject instead.
    assertIntArg('count', args.count, { min: 30, max: 500, unit: 'K 线根数' })
    if (args.code === undefined || args.code === null || String(args.code).trim() === '') {
      throw new BridgeError('INVALID_ARGS', 'code 必填：6 位代码或带市场前缀的代码，例如 600000 / SH000001。')
    }
    const symbol = parseSymbol(args.code, args.market)
    // Indices stay supported for market context; funds/bonds/repo/B-shares do not.
    assertSupportedAsset(symbol.code, symbol.market, { tool: 'tdx_chart' })
    const { config, home } = context()
    const result = await generateChart({
      code: symbol.code, market: symbol.market,
      period,
      count: args.count ?? 120,
      config, home, signal: exec.signal,
    })
    return { ...result, asOf: result.asOf ?? nowIso(), warnings: result.warnings ?? [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 图表未生成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    // `generateChart` publishes the prefixed symbol (`SH000001`); fall back to
    // deriving it here so the title matches tdx_kline in either case.
    const symbol = value.symbol ?? prefixedSymbol(value.code, value.market)
    return [
      `# ${symbol} ${value.period} 图表`,
      '',
      `![${symbol} ${value.period} K线](${mdPath(value.path)})`,
      '',
      `- 文件：${value.path}`,
      `- 尺寸：${value.width}×${value.height}；条数：${value.bars}；截止：${value.lastDate}`,
      `- 来源：${value.source}`,
      `- 技术：${value.technical?.alignment ?? '—'}；趋势分 ${value.technical?.trendScore ?? '—'}`,
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
