import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { screen, PRESETS } from '../analysis/screen.js'
import { UNIVERSE } from '../core/universe.js'
import { BridgeError } from '../core/errors.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const screenTool = bridgeTool({
  name: 'tdx_screen',
  description: 'Screen the A-share market with fundamental filters (PE/PB/ROE/growth/market cap) and optional technical filters (MA/MACD/RSI/breakout/oversold). Presets: momentum, breakout, oversold, value, quality, custom, all. Can automatically create or update a TDX custom block from the results. Discloses sampling and data coverage; never silently ranks a partial universe as complete.',
  parameters: {
    type: 'object',
    properties: {
      preset: { type: 'string', enum: PRESETS, description: 'Screen preset. Default custom.' },
      universe: { type: 'string', enum: UNIVERSE, description: 'Universe filter. Default all.' },
      criteria: {
        type: 'array',
        description: 'Custom conditions, e.g. [{"field":"pe","op":"between","value":[0,20]},{"field":"rsi14","op":"lt","value":35}].',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', description: 'price,pct,pe,pb,marketCap,turnover,volumeRatio,roe,revenue,netProfit,revenueYoY,profitYoY,grossMargin,eps,bps,industry,board,ret5,ret20,ret60,rsi14,macdHist,ma20,ma60,volRatio5_20,breakout60' },
            op: { type: 'string', enum: ['gt', 'gte', 'lt', 'lte', 'between', 'eq', 'in'], description: 'Comparison. Default gte.' },
            value: { oneOf: [{ type: 'number' }, { type: 'string' }, { type: 'array', items: { type: 'number' } }], description: 'Comparison value; between uses [low,high].' },
          },
          required: ['field'],
          additionalProperties: false,
        },
      },
      sortBy: { type: 'string', enum: ['score', 'amount', 'pct', 'marketCap'], description: 'Sort key; score = rank percentile inside this hit pool (not an absolute rating). Default score.' },
      limit: { type: 'number', description: 'Returned rows, 1–200. Default 30.' },
      maxCandidates: { type: 'number', description: 'Technical-stage candidate cap (liquidity sorted), 0–5000; 0 = all. Default from config (600).' },
      includeTechnical: { type: 'boolean', description: 'Force technical calculation for fundamental presets. Default automatic.' },
      blockName: { type: 'string', description: 'If set, create this TDX custom block from the result codes (or add to it if it already exists).' },
      blockDryRun: { type: 'boolean', description: 'Preview the block write without changing files. Default false.' },
      dataSource: { type: 'string', enum: ['auto', 'eastmoney', 'native'], description: 'Universe source. auto = Eastmoney snapshot with automatic fallback to the native local+7709 snapshot; native forces the fallback (no PE/PB/ROE fields); eastmoney fails loudly if the endpoint is down.' },
    },
    additionalProperties: false,
  },
  timeoutMs: 300_000,
  async execute (args, exec) {
    // Argument contract before any I/O: `screen()` validates preset / universe /
    // criteria / limit / sortBy / maxCandidates before it fetches the market.
    for (const key of ['includeTechnical', 'blockDryRun']) {
      if (args[key] !== undefined && typeof args[key] !== 'boolean') {
        throw new BridgeError('INVALID_ARGS', `${key} 必须是布尔值，收到 ${String(args[key])}。`, {
          remediation: '传 true/false；不传则使用默认值。',
        })
      }
    }
    const { config, home } = context()
    const result = await screen({
      preset: args.preset ?? 'custom',
      universe: args.universe ?? 'all',
      criteria: args.criteria ?? [],
      sortBy: args.sortBy ?? 'score',
      // Pass the raw value: silently clamping `limit:0` to 30 made the caller
      // think a different page size had been honoured.
      limit: args.limit === undefined ? 30 : args.limit,
      // Same for `maxCandidates`: `Number(x) || 0` turned a typo into "scan all".
      maxCandidates: args.maxCandidates ?? config.screenMaxCandidates,
      includeTechnical: args.includeTechnical,
      blockName: args.blockName ?? null,
      blockDryRun: args.blockDryRun ?? false,
      dataSource: args.dataSource ?? 'auto',
      config, home, signal: exec.signal,
    })
    return { ...result, asOf: result.asOf ?? nowIso() }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 选股未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    const rows = (value.rows ?? []).map((r, i) => [
      i + 1, `${r.market === 1 ? 'SH' : r.market === 2 ? 'BJ' : 'SZ'}${r.code}`, r.name,
      numberCell(r.price, 2), pctCell(r.pct), numberCell(r.pe, 1), numberCell(r.pb, 2),
      numberCell(r.roe, 2), pctCell(r.revenueYoY), numberCell(r.rankPercentile, 1),
      (r.reasons ?? []).slice(0, 3).join('；'),
    ])
    const block = value.block
    const coverageText = value.technical
      ? `技术数据覆盖：已计算 ${value.evaluated ?? '—'} / 候选 ${value.candidates}（${value.coverage ?? '—'}%）；命中 ${value.matches ?? value.rows?.length ?? 0}${value.sampled ? `；候选按成交额抽样，占全市场 ${value.universeCoverage ?? '—'}%` : ''}`
      : '基本面筛选（未启用技术面）'
    const blockText = block ? [
      '',
      '## 通达信板块操作',
      `- 操作：${block.operation ?? '—'}；板块：${block.block?.name ?? '—'}（${block.block?.file ?? '—'}）`,
      `- 数量：${block.counts?.before ?? '—'} → ${block.counts?.after ?? '—'}；${block.dryRun ? '**仅预演，未写文件**' : block.changed === false ? '内容未变' : '已写入并校验'}`,
      block.backup ? `- 备份：${block.backup}` : '',
      ...(block.warnings ?? []).map(w => `- ⚠️ ${w}`),
    ].filter(Boolean).join('\n') : ''
    return [
      `# 选股结果：${value.preset} / ${value.universe}`,
      '',
      `- 全市场样本：${value.universeCount ?? '—'}；条件过滤后：${value.fundamentalFiltered ?? '—'}；${coverageText}`,
      value.fundamentals === false ? '- ⚠️ 本次使用原生行情快照：没有 PE/PB/ROE/营收等基本面字段，value/quality 预设不可用。' : '',
      value.fundamentals === 'partial' ? '- ℹ️ 基本面为部分字段（财报库）：ROE/营收/成长/行业可用，PE/PB/市值需东财列表接口。' : '',
      `- 完整度：${value.complete ? '✅ 完整' : '⚠️ 抽样/部分数据'}；数据源：${value.dataSource ?? 'eastmoney'}；数据时间：${value.asOf}`,
      '',
      table(['#', '代码', '名称', '现价', '涨跌', 'PE', 'PB', 'ROE', '营收同比†', '排名百分位*', '标签'], rows),
      '> \\* 排名百分位只在本次命中股票池内可比（首位 100、末位 55），跨日、跨股票池不可比；它不是绝对评分，也不代表买入信号。',
      '> † 营收/净利类字段的口径随数据源而定：业绩报表是「营业总收入 / 归母净利润」，东财列表快照是列表接口口径；引用绝对值时请注明口径。',
      blockText,
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
