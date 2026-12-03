import { bridgeTool, warningsBlock, metaLine, DISCLAIMER, mdPath } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { generateChart } from '../analysis/chart.js'
import { parseSymbol } from '../core/codes.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const chartTool = bridgeTool({
  name: 'tdx_chart',
  description: 'Generate a self-contained SVG chart for one A-share: candlesticks, MA20/MA60, volume and MACD. The SVG is saved in the plugin data directory and returned as a path so it can be embedded in the final answer.',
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
    const { config, home } = context()
    const symbol = parseSymbol(args.code, args.market)
    const result = await generateChart({
      code: symbol.code, market: symbol.market,
      period: args.period ?? 'day',
      count: Math.max(30, Math.min(500, Number(args.count) || 120)),
      config, home, signal: exec.signal,
    })
    return { ...result, asOf: result.asOf ?? nowIso(), warnings: result.warnings ?? [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 图表未生成\n\n**${value.error.code}**：${value.error.message}`
    return [
      `# ${value.code} ${value.period} 图表`,
      '',
      `![${value.code} ${value.period} K线](${mdPath(value.path)})`,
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
