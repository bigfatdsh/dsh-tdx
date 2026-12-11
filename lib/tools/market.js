import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { localMarketCoverage, localCatalogCached } from '../tdx/local.js'
import { marketOverview, search, latestTradingDates, coverage, nativeQuotes } from '../tdx/provider.js'
import { tdxProcessInfo } from '../core/paths.js'
import { isAShareCode, isBoardIndex, assetTypeOf, assetTypeLabel, assertIntArg } from '../core/codes.js'
import { nowIso, formatPct, formatNumber } from '../core/util.js'

/**
 * ONE canonical local code-table metric, shared verbatim with `tdx_range`:
 * lday files that are tradeable A-share stocks under the strict code table
 * (600/601/603/605/688 · 000/001/002/003/300/301 · 4/8/9). `tdx_market`
 * previously relied on the provider's own ad-hoc count, while `tdx_range`
 * counted every `assetType==='stock'` file, so the same directory produced two
 * different numbers in two tools.
 */
const CODE_TABLE_WORDING = '本地股票代码表'

export function localCodeTable (home) {
  const catalog = localCatalogCached(home)
  const stocks = catalog.filter(row => !row.isIndex && isAShareCode(row.code, row.market))
  const otherFiles = catalog
    .filter(row => !row.isIndex && !isBoardIndex(row.code) && row.assetType === 'stock')
    .filter(row => !isAShareCode(row.code, row.market))
  return { stocks: stocks.length, otherFiles: otherFiles.length, catalog }
}

/** Freshness/scope note appended wherever the local code table is quoted. */
export function codeTableNote ({ stocks, otherFiles }) {
  const head = `${CODE_TABLE_WORDING} ${stocks} 只（口径：严格 A 股号段，以本地 VIPDOC 日线文件为准，随通达信盘后数据更新）`
  if (!otherFiles) return head
  return `${head}；另有 ${otherFiles} 个本地日线文件不在该号段口径内（深 302、沪 689 等新号段），未计入`
}

/**
 * Follow-up advice belongs to the market overview only: `tdx_range` already
 * states its own cut-off date, and appending this tail there read as if the
 * range tool had lost rows.
 */
export function codeTableHint () {
  return '可能缺少本地日线最后日期之后新上市的证券；全市场选股请使用 tdx_screen（东方财富全量快照）。'
}

const LOCAL_CODE_WARNING = /本地(通达信日线)?代码表|本地通达信日线代码表覆盖/

const ACTIONS = ['overview', 'coverage', 'search', 'calendar', 'status']

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const marketTool = bridgeTool({
  name: 'tdx_market',
  description: 'Market entry point: A-share market overview with index quotes, breadth (up/down/limit-up counts), turnover and industry ranking; local TDX data coverage; trading calendar; and symbol search. Use action=search to resolve names or codes before other tools.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS, description: 'overview: market breadth; coverage: local TDX data; search: symbol lookup; calendar: recent trading dates; status: process/data health.' },
      query: { type: 'string', description: 'Search text for action=search (code, name, or pinyin).' },
      limit: { type: 'number', description: 'Search result limit, 1–30. Default 12.' },
      force: { type: 'boolean', description: 'Bypass the 60s market cache.' },
    },
    additionalProperties: false,
  },
  timeoutMs: 90_000,
  async execute (args, exec) {
    // Argument contract before any I/O: an illegal call must fail in milliseconds.
    const action = args.action ?? 'overview'
    if (!ACTIONS.includes(action)) {
      return { ok: false, error: { code: 'INVALID_ARGS', message: `未知 action：${String(action)}`, remediation: `可用 action：${ACTIONS.join(' / ')}；不传则使用 overview。` }, warnings: [] }
    }
    if (action === 'search') {
      if (args.query === undefined || args.query === null || !String(args.query).trim()) {
        return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=search 需要 query。', remediation: '传代码、名称或拼音首字母，例如 "510300"、"茅台"、"gzmt"。' }, warnings: [] }
      }
      // `limit: 0 → 12` and `31 → 30` were silently clamped; reject instead.
      assertIntArg('limit', args.limit, { min: 1, max: 30, unit: '搜索结果条数' })
    }
    const { config, home } = context()
    const signal = exec.signal
    if (action === 'overview') {
      const data = await marketOverview({ config, home, signal, force: Boolean(args.force) })
      // Replace the provider's private count with the canonical one so both
      // tools quote the same metric in the same words.
      let table = null
      try { table = localCodeTable(home) } catch { /* catalogue is optional */ }
      const warnings = (data.warnings ?? []).filter(item => !LOCAL_CODE_WARNING.test(String(item)))
      if (table) warnings.unshift(`${codeTableNote(table)}；${codeTableHint()}`)
      const localCutoff = table
        ? Object.values(localMarketCoverage(home)).map(info => info.lastDate).filter(Boolean).sort().at(-1) ?? null
        : null
      return {
        ok: Boolean(data.ok), ...data, warnings,
        localCodeCount: table?.stocks ?? null,
        localOtherFiles: table?.otherFiles ?? null,
        localDataCutoff: localCutoff,
        localCoverage: table ? localMarketCoverage(home) : null,
        summaries: data.breadth ? {
          up: data.breadth.up, down: data.breadth.down, flat: data.breadth.flat,
          limitUp: data.breadth.limitUp, limitDown: data.breadth.limitDown,
          medianPct: data.breadth.medianPct, totalAmount: data.breadth.totalAmount,
        } : null,
      }
    }
    if (action === 'coverage') {
      const cov = await coverage({ home })
      const dates = await latestTradingDates({ config, home, days: 20 })
      return { ok: true, ...cov, recentTradingDates: dates.dates.slice(-10), asOf: nowIso(), source: 'tdx-local+tdx-protocol', warnings: [] }
    }
    if (action === 'search') {
      const result = await search(String(args.query), { config, home, limit: args.limit ?? 12, signal })
      // Search is a lookup, not a quote: non-stock instruments stay findable,
      // but every row says what it is, so the caller knows that tdx_quote /
      // tdx_analyze will refuse it with INVALID_CODE.
      const rows = (result.rows ?? []).map(row => ({ ...row, assetType: assetTypeOf(row.code, row.market) }))
      const outOfScope = rows.filter(row => row.assetType !== 'stock' && row.assetType !== 'index')
      const warnings = [...(result.warnings ?? [])]
      if (outOfScope.length) {
        const kinds = [...new Set(outOfScope.map(row => assetTypeLabel(row.assetType)))].join('、')
        warnings.push(`其中 ${outOfScope.length} 只（${kinds}）不在报价/分析适配范围：tdx_quote / tdx_analyze 会以 INVALID_CODE 拒绝，此处仅作代码查询。`)
      }
      return { ok: true, ...result, rows, warnings, outOfScopeCount: outOfScope.length, asOf: nowIso() }
    }
    if (action === 'calendar') {
      const dates = await latestTradingDates({ config, home, days: 60 })
      const lastTradingDate = dates.dates.at(-1) ?? null
      const age = lastTradingDate ? Math.floor((Date.now() - Date.parse(`${lastTradingDate}T00:00:00+08:00`)) / 86_400_000) : null
      return {
        ok: true,
        ...dates,
        recentDates: dates.dates.slice(-10),
        lastTradingDate,
        ageDays: age,
        fresh: age !== null && age <= 5,
        asOf: nowIso(),
        source: dates.source,
        warnings: age !== null && age > 5 ? ['最近交易日距今超过 5 天，可能遇到长假或数据延迟。'] : [],
      }
    }
    if (action === 'status') {
      const proc = tdxProcessInfo()
      const cov = await coverage({ home })
      let quote = null
      try {
        const q = await nativeQuotes([{ market: 1, code: '600000' }], { config, home, signal })
        quote = q.quotes[0] ?? null
      } catch (error) {
        return { ok: false, error: { code: 'TDX_STATUS_PROTOCOL_FAILED', message: error.message }, process: proc, coverage: cov, warnings: [] }
      }
      return { ok: true, process: proc, coverage: cov, protocolQuote: quote, asOf: nowIso(), source: 'tdx', warnings: [] }
    }
    return { ok: false, error: { code: 'INVALID_ARGS', message: `未知 action：${action}` }, warnings: [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 市场数据未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    if (value.summaries) {
      const b = value.summaries
      const indexRows = (value.indices ?? []).map(q => [q.displayName ?? q.code, numberCell(q.price, 2), pctCell(q.pct), moneyCell(q.amount), q.source])
      const industryRows = (value.breadth?.topIndustries ?? []).slice(0, 8).map(x => [x.name, x.count, pctCell(x.avgPct), x.marketCap == null ? '—' : moneyCell(x.marketCap), moneyCell(x.amount)])
      const bottomRows = (value.breadth?.bottomIndustries ?? []).slice(0, 8).map(x => [x.name, x.count, pctCell(x.avgPct), x.marketCap == null ? '—' : moneyCell(x.marketCap), moneyCell(x.amount)])
      return [
        '# 市场概览',
        '',
        `**涨跌家数：** 上涨 ${b.up} / 下跌 ${b.down} / 平盘 ${b.flat}；涨停 ${b.limitUp} / 跌停 ${b.limitDown}`,
        `**市场中位涨幅：** ${formatPct(b.medianPct)}；**总成交额：** ${moneyCell(b.totalAmount)}；**覆盖：** ${value.breadth?.universe ?? '—'} 只`,
        value.localCodeCount == null ? '' : `- 本地日线：${CODE_TABLE_WORDING} ${value.localCodeCount} 只，截止 ${value.localDataCutoff ?? '—'}（时效以该日期为准，此后上市/退市的证券可能未反映）`,
        '',
        '## 主要指数',
        table(['指数', '点位', '涨跌幅', '成交额', '来源'], indexRows),
        '',
        '## 行业表现（按平均涨幅）',
        table(['行业', '数量', '平均涨幅', '总市值', '成交额'], industryRows),
        '',
        '## 行业尾部',
        table(['行业', '数量', '平均涨幅', '总市值', '成交额'], bottomRows),
        warningsBlock(value.warnings),
        '',
        metaLine(value),
        '',
        DISCLAIMER,
      ].join('\n')
    }
    if (value.markets) {
      const rows = Object.entries(value.markets).map(([market, info]) => [info.dirName, info.files, info.lastDate ?? '—', info.path])
      return ['# 本地通达信数据覆盖', '', table(['市场', '日线文件', '最新日期', '目录'], rows), '', `**最近交易日：** ${value.recentTradingDates?.join(', ') ?? '—'}`, warningsBlock(value.warnings), '', metaLine(value)].join('\n')
    }
    if (Array.isArray(value.rows)) {
      const rows = value.rows.map(r => [
        r.code,
        r.name || '—',
        r.market === 1 ? '沪' : r.market === 0 ? '深' : r.market === 2 ? '京' : '—',
        r.securityType || '—',
        r.assetType ? assetTypeLabel(r.assetType) : '—',
        r.assetType === 'stock' ? 'A 股股票' : r.assetType === 'index' ? '指数（仅行情）' : '不在适配范围',
        r.source ?? '—',
      ])
      return ['# 证券搜索', '', table(['代码', '名称', '市场', '类型', '资产类别', '适配范围', '来源'], rows), warningsBlock(value.warnings), '', metaLine(value)].join('\n')
    }
    if (value.recentDates) {
      return ['# 交易日历', '', `**最近交易日：** ${value.lastTradingDate ?? '—'}（${value.fresh ? '新鲜' : '可能过期'}）`, '', value.recentDates.join(' · '), warningsBlock(value.warnings), '', metaLine(value)].join('\n')
    }
    if (value.process) {
      return [
        '# 通达信运行状态',
        '',
        `- 进程：${value.process.running ? `运行中 (PID ${value.process.Id})` : '未运行'}`,
        `- 窗口：${value.process.MainWindowTitle ?? '—'}`,
        `- 原生报价：${value.protocolQuote ? `${value.protocolQuote.code} ${value.protocolQuote.price} (${formatNumber(value.protocolQuote.pct, 2)}%)` : '—'}`,
        `- 本地数据：${Object.values(value.coverage?.markets ?? {}).map(x => `${x.dirName}:${x.lastDate ?? '—'}`).join('；')}`,
        warningsBlock(value.warnings),
        '',
        metaLine(value),
      ].join('\n')
    }
    return `\`\`\`json\n${JSON.stringify(value, null, 2).slice(0, 10_000)}\n\`\`\``
  },
})
