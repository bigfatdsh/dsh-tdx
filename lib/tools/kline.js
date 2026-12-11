import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { bars, KLINE } from '../tdx/provider.js'
import { parseSymbol, prefixedSymbol, assertIntArg, assertSupportedAsset } from '../core/codes.js'
import { BridgeError } from '../core/errors.js'
import { computeTechnical } from '../analysis/indicators.js'
import { nowIso } from '../core/util.js'

const PERIODS = { day: KLINE.DAY, week: KLINE.WEEK, month: KLINE.MONTH, '60m': KLINE.MIN60, '30m': KLINE.MIN30, '15m': KLINE.MIN15, '5m': KLINE.MIN5, '1m': KLINE.MIN1 }

/**
 * Minimum history used for the technical summary. 260 covers MA250 plus a
 * year of returns, which is what the report claims to describe.
 */
export const INDICATOR_WINDOW = 260

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const klineTool = bridgeTool({
  name: 'tdx_kline',
  description: 'Historical K-line data from native TDX, merged with local .day history for older bars and gap-filled from Eastmoney if the native feed is stale. Supports daily/weekly/monthly and 1/5/15/30/60-minute periods, optional qfq adjustment, and a technical summary (MA/MACD/RSI/KDJ/BOLL/ATR/ADX). Stocks and indices only: ETFs/funds, bonds, repo and B-shares are rejected with INVALID_CODE, out-of-range arguments with INVALID_ARGS.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '6-digit code or prefixed symbol (SH000001 for index).' },
      market: { type: 'number', enum: [0, 1, 2], description: 'Optional market override: 0 Shenzhen, 1 Shanghai, 2 Beijing.' },
      period: { type: 'string', enum: Object.keys(PERIODS), description: 'K-line period. Default day.' },
      count: { type: 'number', description: 'Number of bars, 5–2000. Default 250 (enough for MA250).' },
      adjust: { type: 'string', enum: ['none', 'qfq', 'hfq'], description: 'Adjustment mode for daily/weekly/monthly. Default none. qfq uses native xdxr events.' },
      indicators: { type: 'boolean', description: 'Compute the technical summary. Default true.' },
    },
    required: ['code'],
    additionalProperties: false,
  },
  timeoutMs: 90_000,
  async execute (args, exec) {
    // Argument contract first: a rejected call must never reach the network.
    const period = args.period ?? 'day'
    if (!Object.prototype.hasOwnProperty.call(PERIODS, period)) {
      throw new BridgeError('INVALID_ARGS', `period 必须是 ${Object.keys(PERIODS).join('/')}，收到 ${String(period)}。`, {
        remediation: `可用周期：${Object.keys(PERIODS).join(' / ')}；不传则使用 day。`,
      })
    }
    if (args.adjust !== undefined && !['none', 'qfq', 'hfq'].includes(args.adjust)) {
      throw new BridgeError('INVALID_ARGS', `adjust 必须是 none/qfq/hfq，收到 ${String(args.adjust)}。`, {
        remediation: '复权只支持 none（不复权）/ qfq（前复权）/ hfq（后复权）；不传则使用 none。',
      })
    }
    // `count: 0 → 250` and `2001 → 2000` were silently clamped; reject instead.
    assertIntArg('count', args.count, { min: 5, max: 2000, unit: 'K 线根数' })
    if (args.indicators !== undefined && typeof args.indicators !== 'boolean') {
      throw new BridgeError('INVALID_ARGS', `indicators 必须是布尔值，收到 ${String(args.indicators)}。`, {
        remediation: '传 true/false；不传则默认计算技术摘要。',
      })
    }
    if (args.code === undefined || args.code === null || String(args.code).trim() === '') {
      throw new BridgeError('INVALID_ARGS', 'code 必填：6 位代码或带市场前缀的代码，例如 600000 / SH000001。')
    }
    const symbol = parseSymbol(args.code, args.market)
    // Indices stay supported for market context; funds/bonds/repo/B-shares do not.
    assertSupportedAsset(symbol.code, symbol.market, { tool: 'tdx_kline' })
    const { config, home } = context()
    const category = PERIODS[period]
    const count = args.count ?? 250
    const adjust = args.adjust ?? 'none'
    // Indicators get a fixed lookback (>= INDICATOR_WINDOW bars) even when the
    // caller asks for fewer rows: otherwise RSI14 read 48.18 on 60 bars and
    // 48.36 on 120 bars for the same stock and date, and MA250 vanished below
    // 250 bars. Rendering still honours `count` exactly.
    const indicatorBars = args.indicators === false ? count : Math.max(count, INDICATOR_WINDOW)
    const result = await bars(symbol, { config, home, count: indicatorBars, category, adjust, includeLocal: true, signal: exec.signal })
    const allBars = result.bars ?? []
    const displayBars = allBars.length > count ? allBars.slice(-count) : allBars
    const technical = args.indicators === false ? null : computeTechnical(allBars)
    return {
      ...result,
      bars: displayBars,
      barsRequested: count,
      indicatorBars: allBars.length,
      period,
      adjustRequested: adjust,
      asOf: result.asOf ?? nowIso(),
      technical,
    }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## K 线未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    const bars = value.bars ?? []
    // Render up to 60 rows; the header always states the real bar count and
    // whether the table is a window of it.
    const renderLimit = 60
    const recent = bars.slice(-Math.min(renderLimit, bars.length))
    const truncated = bars.length > recent.length
    const rows = recent.map(b => [b.date, b.time ?? '', numberCell(b.open, 3), numberCell(b.high, 3), numberCell(b.low, 3), numberCell(b.close, 3), pctCell(b.pct), moneyCell(b.amount)])
    const t = value.technical
    const unit = value.period === 'week' ? '周' : value.period === 'month' ? '月' : value.period === 'day' ? '日' : '根'
    const sampleShort = bars.length < 26
    const summary = (t?.ok && !sampleShort) ? [
      '',
      '## 技术摘要',
      `- 最新：${t.lastDate} 收盘 ${numberCell(t.lastClose, 3)}；均线排列 **${t.alignment}**；趋势分 ${t.trendScore} / 动量分 ${t.momentumScore}`,
      `- MA5/20/60/120/250：${['5', '20', '60', '120', '250'].map(k => `${k}=${numberCell(t.ma?.[k], 2)}`).join(' / ')}`,
      `- MACD：DIF ${numberCell(t.macd?.dif, 4)} / DEA ${numberCell(t.macd?.dea, 4)} / 柱 ${numberCell(t.macd?.hist, 4)}；RSI14 ${numberCell(t.rsi?.rsi14, 2)}`,
      `- KDJ：K ${numberCell(t.kdj?.k, 2)} / D ${numberCell(t.kdj?.d, 2)} / J ${numberCell(t.kdj?.j, 2)}；ADX ${numberCell(t.adx?.adx, 2)}；ATR14 ${numberCell(t.atr?.value, 3)}（${numberCell(t.atr?.pct, 2)}%）`,
      `- 收益：5${unit} ${pctCell(t.returns?.d5)} / 20${unit} ${pctCell(t.returns?.d20)} / 60${unit} ${pctCell(t.returns?.d60)}；年化波动率 ${numberCell(t.volatility, 2)}%`,
    ].join('\n') : (t?.ok && sampleShort
      ? `\n_样本仅 ${bars.length} 根（<26），指标不稳定，已省略技术摘要。_`
      : '')
    return [
      // The prefix disambiguates `000001` (平安银行 vs 上证指数) and keeps the
      // title copy-pastable into another tool call.
      `# ${prefixedSymbol(value.code, value.market)} ${value.period} K 线`,
      '',
      `**区间：** ${bars[0]?.date ?? '—'} → ${value.lastDate ?? '—'}；**条数：** ${bars.length}${truncated ? `（表格仅显示最近 ${recent.length} 根）` : ''}${value.technical && value.indicatorBars > bars.length ? `；**指标窗口：** 最近 ${value.indicatorBars} 根` : ''}；**复权：** ${value.adjust}${value.adjustRequested && value.adjustRequested !== value.adjust ? `（请求 ${value.adjustRequested}，因除权事件不可用已降级）` : ''}；**来源：** ${value.source}`,
      '',
      table(['日期', '时间', '开', '高', '低', '收', '涨跌', '成交额'], rows),
      summary,
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})

export { PERIODS }
