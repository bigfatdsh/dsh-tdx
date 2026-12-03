/**
 * `tdx_range` — full-universe historical window scan over the local TDX files.
 *
 * Closes the gap reported by the research session: the bridge could only read
 * one stock at a time (`tdx_kline`) or a live snapshot (`tdx_screen`), so a
 * question like "which stocks are still far below their 2020–2022 high" could
 * not be answered without a shell loop. This tool does the loop inside the
 * plugin, in seconds, and can write the result straight into a TDX block.
 */
import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { localCatalogCached, localMarketCoverage } from '../tdx/local.js'
import { readDailyWindow } from '../tdx/history.js'
import { nativeQuotes, stockNameMap, adjustBars, getPool } from '../tdx/provider.js'
import { createOrAddBlock } from '../analysis/screen.js'
import { isBoardIndex, isAShareCode } from '../core/codes.js'
import { UNIVERSE, mapLimit, matchUniverse, isSTName } from '../core/universe.js'
import { windowStats, withPrice, applyCriteria, sortRows, RANGE_FIELDS, SORT_FIELDS, OPS } from '../analysis/range.js'
import { throwIfAborted } from '../core/timeout.js'
import { BridgeError } from '../core/errors.js'
import { nowIso, round } from '../core/util.js'
import { localCodeTable, codeTableNote } from './market.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

/** `YYYY-MM-DD` shifted backwards by N calendar months, clamped to month end. */
export function shiftMonths (iso, months) {
  const [year, month, day] = iso.split('-').map(Number)
  const target = new Date(Date.UTC(year, month - 1 - months, 1))
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(day, lastDay))
  return target.toISOString().slice(0, 10)
}

export function normalizeWindow ({ from, to, months } = {}, { cutoff } = {}) {
  const end = to || cutoff || new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || !isRealDate(end)) throw new BridgeError('INVALID_ARGS', `to 必须是有效的 YYYY-MM-DD，收到 ${end}`)
  const span = Math.max(1, Math.min(240, Number(months) || 16))
  const start = from || shiftMonths(end, span)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !isRealDate(start)) throw new BridgeError('INVALID_ARGS', `from 必须是有效的 YYYY-MM-DD，收到 ${start}`)
  if (start > end) throw new BridgeError('INVALID_ARGS', `from(${start}) 晚于 to(${end})`)
  return { from: start, to: end, months: span }
}

/** `2025-13-40` passes a format check but is not a calendar date. */
function isRealDate (iso) {
  const [year, month, day] = iso.split('-').map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function latestLocalCutoff (home) {
  try {
    const coverage = localMarketCoverage(home)
    const dates = Object.values(coverage).map(info => info.lastDate).filter(Boolean).sort()
    return dates.at(-1) ?? null
  } catch {
    return null
  }
}

/**
 * A cancelled scan must fail loudly. Returning the rows collected so far — or
 * keeping a half-adjusted ranking — would let the caller treat a partial result
 * (`livePrice` skipped, only some rows re-adjusted) as a complete success.
 */
function abortScan (signal) {
  if (signal?.reason instanceof BridgeError) throw signal.reason
  throw new BridgeError('TDX_TOOL_TIMEOUT', '区间扫描在返回前被中断（宿主超时或用户取消）：样本/复权/现价均可能不完整，请勿当作成功结果使用。', {
    retryable: true,
    cause: signal?.reason,
  })
}


export const rangeTool = bridgeTool({
  name: 'tdx_range',
  description: 'Scan the ENTIRE A-share universe over an arbitrary historical window using the local TDX daily files (vipdoc/*/lday): period high/low and their dates, last price position inside the range, period return, max drawdown, volatility and average turnover. Use it for questions a snapshot screener cannot answer, e.g. "which stocks are still below their 2020-2022 high by more than 40%" or "drawdown over the last 16 months". Filters by numeric criteria, sorts, and can create/update a TDX custom block from the result in the same call. Prices are local closes by default, with an optional native-quote refresh for the returned rows.',
  parameters: {
    type: 'object',
    properties: {
      from: { type: 'string', description: 'Window start (YYYY-MM-DD). Default: `months` before `to`.' },
      to: { type: 'string', description: 'Window end (YYYY-MM-DD). Default: latest local daily date.' },
      months: { type: 'number', description: 'Window length in months when `from` is omitted, 1–240. Default 16.' },
      universe: { type: 'string', enum: UNIVERSE, description: 'Universe filter. Default all.' },
      criteria: {
        type: 'array',
        description: `Numeric filters, e.g. [{"field":"drawdownPct","op":"lt","value":-40},{"field":"bars","op":"gte","value":200}]. Fields: ${RANGE_FIELDS.join(', ')}, plus code/name (eq/in). Ops: ${OPS.join(', ')}.`,
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', description: 'Numeric field, or code/name.' },
            op: { type: 'string', enum: OPS, description: 'Comparison. Default gte.' },
            value: { oneOf: [{ type: 'number' }, { type: 'string' }, { type: 'array', items: { type: 'number' } }], description: 'Comparison value; between uses [low, high].' },
          },
          required: ['field'],
          additionalProperties: false,
        },
      },
      sortBy: { type: 'string', enum: SORT_FIELDS, description: 'Sort field. Default returnPct.' },
      order: { type: 'string', enum: ['desc', 'asc'], description: 'Sort order. Default desc.' },
      limit: { type: 'number', description: 'Returned rows, 1–200. Default 50.' },
      minBars: { type: 'number', description: 'Minimum bars in the window for a stock to qualify. Default 20.' },
      includeFunds: { type: 'boolean', description: 'Include ETF/fund files. Default false.' },
      livePrice: { type: 'boolean', description: 'Refresh the returned rows with a native 7709 quote and recompute position/drawdown against it. Default true.' },
      includeNoQuote: { type: 'boolean', description: 'Keep rows that have no live quote (suspended/delisted). Default false: such rows are dropped because their price is stale.' },
      adjust: { type: 'boolean', description: 'Forward-adjust (qfq) the returned rows with the native ex-rights events before comparing them with the live price. Default true.' },
      blockName: { type: 'string', description: 'If set, create this TDX custom block from the result codes (adds to it when it already exists).' },
      blockDryRun: { type: 'boolean', description: 'Preview the block write without touching files. Default false.' },
    },
    additionalProperties: false,
  },
  timeoutMs: 180_000,
  async execute (args, exec) {
    const { config, home } = context()
    const signal = exec.signal
    const warnings = []
    const universe = args.universe ?? 'all'
    if (!UNIVERSE.includes(universe)) throw new BridgeError('INVALID_ARGS', `universe 必须是 ${UNIVERSE.join('/')}`)

    const cutoff = latestLocalCutoff(home)
    if (!cutoff) throw new BridgeError('TDX_LOCAL_MISSING', '本地通达信日线不可用：未找到 vipdoc/*/lday 数据。')

    const window = normalizeWindow({
      from: args.from, to: args.to, months: args.months,
    }, { cutoff })

    // Display names (and the ST filter) come from a cached market snapshot; the
    // scan must not depend on it.
    const namesPromise = stockNameMap().catch(() => new Map())

    // Same catalogue metric as `tdx_market` overview: lday files that are
    // tradeable A-share stocks under the strict code table. Counting every
    // `assetType === 'stock'` file here made this tool report 30 more symbols
    // than the market overview for the same directory.
    const table = localCodeTable(home)
    const stockCodes = new Set(table.catalog.filter(row => !row.isIndex && isAShareCode(row.code, row.market)).map(row => `${row.market}:${row.code}`))
    const catalog = table.catalog
      .filter(row => !row.isIndex && !isBoardIndex(row.code))
      .filter(row => row.assetType === 'stock' || (args.includeFunds && row.assetType === 'fund'))
      // Funds stay opt-in; A-share stocks follow the shared code-table predicate.
      .filter(row => row.assetType === 'fund' || stockCodes.has(`${row.market}:${row.code}`))
      .filter(row => matchUniverse(row, universe))
    if (!catalog.length) throw new BridgeError('UNIVERSE_EMPTY', `本地代码表中没有符合 universe=${universe} 的标的。`)

    const minBars = Math.max(1, Math.min(5000, Number(args.minBars) || 20))
    const concurrency = Math.max(4, Math.min(16, (config?.screenConcurrency ?? 6) * 2))
    const rows = []
    let readable = 0
    let emptyFiles = 0
    let readBytes = 0
    let rereads = 0
    let dataCutoff = null

    await mapLimit(catalog, concurrency, async item => {
      throwIfAborted(signal)
      let read
      try {
        read = await readDailyWindow(home, { market: item.market, code: item.code, from: window.from, to: window.to })
      } catch {
        emptyFiles += 1
        return
      }
      if (!read.exists) { emptyFiles += 1; return }
      readBytes += read.bytes
      if (read.reread) rereads += 1
      if (read.lastDate && (!dataCutoff || read.lastDate > dataCutoff)) dataCutoff = read.lastDate
      if (read.bars.length < minBars) return
      const stats = windowStats(read.bars)
      if (!stats) return
      readable += 1
      rows.push({ code: item.code, market: item.market, ...stats })
    })

    if (signal?.aborted) throwIfAborted(signal)

    const names = await namesPromise
    for (const row of rows) row.name = names.get(`${row.market}:${row.code}`) ?? ''
    let pool = rows
    if (universe === 'excludeST') {
      if (names.size) pool = pool.filter(row => !isSTName(row.name))
      else warnings.push('无法取得名称快照，excludeST 过滤被忽略。')
    }

    const matched = applyCriteria(pool, args.criteria ?? [])
    const sorted = sortRows(matched, { sortBy: args.sortBy ?? 'returnPct', order: args.order ?? 'desc' })
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50))
    // Enrich a slightly wider pool: suspended/delisted rows are dropped after
    // the quote check, and the caller still expects `limit` usable rows.
    const poolSize = Math.min(sorted.length, Math.min(200, limit * 2 + 10))
    let candidates = sorted.slice(0, poolSize)

    // Recalibrate the returned rows only (≤ 200) with the native ex-rights
    // events: the pre-filter/ranking above stays unadjusted for speed, but the
    // rows the user actually sees are comparable with today's price.
    let adjustedRows = 0
    let adjustFailed = 0
    if (args.adjust !== false && candidates.length) {
      const pool = getPool(config, home)
      await mapLimit(candidates, Math.max(2, Math.min(8, config?.screenConcurrency ?? 6)), async (row, index) => {
        throwIfAborted(signal)
        try {
          const events = await pool.xdxr({ market: row.market, code: row.code }, { signal })
          if (!events?.length) return
          const read = await readDailyWindow(home, { market: row.market, code: row.code })
          if (!read.bars.length) return
          const bars = adjustBars(read.bars, events)
            .filter(bar => bar.date >= window.from && bar.date <= window.to)
          const stats = windowStats(bars)
          if (!stats) return
          candidates[index] = { ...row, ...stats, adjusted: true }
          adjustedRows += 1
        } catch (error) {
          // A cancelled call must not hand back a half-adjusted ranking.
          if (signal?.aborted) abortScan(signal)
          adjustFailed += 1
        }
      })
      candidates = sortRows(candidates, { sortBy: args.sortBy ?? 'returnPct', order: args.order ?? 'desc' })
      // Adjusted values can move a row across a threshold, so the criteria are
      // applied once more after the recalibration.
      candidates = applyCriteria(candidates, args.criteria ?? [])
    }
    if (adjustFailed) warnings.push(`${adjustFailed} 只标的复权事件获取失败，保持未复权口径（已在行内标注）。`)

    // Optional live refresh for the returned rows only (≤ 200 symbols, 3 batches).
    let priceAsOf = null
    if (args.livePrice !== false && candidates.length) {
      try {
        const quotes = await nativeQuotes(candidates.map(row => ({ code: row.code, market: row.market })), { config, home, signal })
        // The snapshot's own timestamp, not "now": the report shows when the
        // price was actually taken.
        priceAsOf = (quotes.quotes ?? []).find(quote => quote.asOf)?.asOf ?? quotes.asOf ?? nowIso()
        const byKey = new Map((quotes.quotes ?? []).map(quote => [`${quote.market}:${quote.code}`, quote]))
        for (let i = 0; i < candidates.length; i++) {
          const quote = byKey.get(`${candidates[i].market}:${candidates[i].code}`)
          // Names come from the native quote when the Eastmoney name index is
          // unavailable, so a report never degrades to a wall of code numbers.
          const name = candidates[i].name || quote?.name || ''
          if (quote?.price > 0) candidates[i] = { ...withPrice(candidates[i], quote.price), name, pct: quote.pct, priceSource: 'tdx-protocol' }
          else candidates[i] = { ...candidates[i], name, priceSource: 'tdx-local-daily' }
        }
        if (quotes.warnings?.length) warnings.push(...quotes.warnings)
      } catch (error) {
        // An abort is not a "quote enrichment failed" degradation: the ranking
        // would silently fall back to stale local closes.
        if (signal?.aborted) abortScan(signal)
        warnings.push(`实时报价补充失败，返回行的现价使用本地收盘价：${error.message}`)
        for (let i = 0; i < candidates.length; i++) candidates[i] = { ...candidates[i], priceSource: 'tdx-local-daily' }
      }
    } else {
      // `livePrice:false` is a legitimate mode, but a signal already aborted
      // here means the caller gave up: never return it as a success.
      if (signal?.aborted) abortScan(signal)
      for (let i = 0; i < candidates.length; i++) candidates[i] = { ...candidates[i], priceSource: 'tdx-local-daily' }
    }

    // A row without a live quote is suspended or delisted: its "price" is a
    // months-old local close, so it must not compete in a drawdown ranking.
    let droppedNoQuote = 0
    if (args.livePrice !== false && args.includeNoQuote !== true) {
      const before = candidates.length
      candidates = candidates.filter(row => row.priceSource === 'tdx-protocol')
      droppedNoQuote = before - candidates.length
      if (droppedNoQuote) {
        warnings.push(`${droppedNoQuote} 只标的没有实时报价（停牌/退市），已从结果中剔除；传 includeNoQuote=true 可保留。`)
      }
    }
    const gapDays = dataCutoff && priceAsOf
      ? Math.floor((Date.parse(priceAsOf) - Date.parse(`${dataCutoff}T00:00:00+08:00`)) / 86_400_000)
      : null
    if (gapDays !== null && gapDays > 30) {
      warnings.push(`区间窗口截止 ${dataCutoff}，现价时间 ${String(priceAsOf).slice(0, 10)}（相差 ${gapDays} 天）：区间高低与"现价位置"跨时间轴，请谨慎解读或先更新通达信盘后数据。`)
    }
    // Price-dependent criteria can only be evaluated after the live refresh
    // (a "position below 0" filter is meaningless against the local close).
    if (args.criteria?.length) candidates = applyCriteria(candidates, args.criteria)
    if (!candidates.length && matched.length) {
      warnings.push('价格相关条件先按本地收盘价评估，再按实时价复核；若结果为空，多因本地日线落后于现价。建议更新通达信盘后数据，或用 livePrice=false 以本地口径筛选。')
    }
    // Final ordering after every filter/adjustment, then cut to the request size.
    candidates = sortRows(candidates, { sortBy: args.sortBy ?? 'returnPct', order: args.order ?? 'desc' }).slice(0, limit)

    let block = null
    if (args.blockName && candidates.length) {
      block = await createOrAddBlock({
        home, name: args.blockName, codes: candidates.map(row => row.code), dryRun: Boolean(args.blockDryRun),
      })
    }

    if (readable === 0) warnings.push('区间内没有任何标的满足最小样本要求；请放宽 from/to、minBars 或 universe。')
    const penny = candidates.filter(row => Number(row.price) > 0 && Number(row.price) < 1).length
    if (penny) warnings.push(`${penny} 只返回标的现价低于 1 元（可能处于退市整理期或长期停牌），请结合公告复核后再写入板块。`)
    const outside = candidates.filter(row => row.positionStatus === 'below' || row.positionStatus === 'above').length
    if (outside) warnings.push(`${outside} 只标的现价已超出区间（区间位置 ↓ 为跌破区间低点、↑ 为高于区间高点），说明现价与窗口不在同一时间轴，请先更新本地日线再解读。`)
    if (rereads) warnings.push(`${rereads} 个文件因窗口估算不足触发了一次重读（结果正确，仅影响耗时）。`)

    return {
      ok: true,
      window,
      universe,
      universeCount: catalog.length,
      // Shared with tdx_market: the same metric in the same words.
      stockCodeCount: table.stocks,
      otherLocalFiles: table.otherFiles,
      scanned: catalog.length,
      readable,
      emptyFiles,
      matched: matched.length,
      returned: candidates.length,
      dataCutoff,
      priceAsOf,
      droppedNoQuote,
      minBars,
      adjustedRows,
      readMB: round(readBytes / 1024 / 1024, 1),
      rows: candidates,
      block,
      warnings: [...new Set(warnings)],
      asOf: nowIso(),
      source: args.livePrice === false ? 'tdx-local-daily' : 'tdx-local-daily+tdx-protocol',
    }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) {
      return `## 区间扫描未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    }
    const { window } = value
    const days = Math.round((Date.parse(`${window.to}T00:00:00Z`) - Date.parse(`${window.from}T00:00:00Z`)) / 86_400_000)
    const spanText = days >= 60 ? `约 ${Math.round(days / 30.44)} 个月` : `${days + 1} 天`
    const rows = (value.rows ?? []).map((row, index) => [
      index + 1,
      `${row.market === 1 ? 'SH' : row.market === 2 ? 'BJ' : 'SZ'}${row.code}`,
      `${row.name || '—'}${row.adjusted ? '†' : row.suspectAdjust ? '⚠' : ''}${row.priceSource === 'tdx-protocol' ? '' : '*'}`,
      numberCell(row.price, 2),
      numberCell(row.high, 2),
      numberCell(row.low, 2),
      row.positionPct === null ? '—' : `${numberCell(row.positionPct, 0)}%${row.positionStatus === 'below' ? '↓' : row.positionStatus === 'above' ? '↑' : ''}`,
      pctCell(row.returnPct),
      pctCell(row.maxDrawdownPct),
      numberCell(row.bars, 0),
    ])
    const staleRows = (value.rows ?? []).filter(row => row.priceSource !== 'tdx-protocol').length
    const block = value.block
    const blockText = block ? [
      '',
      '## 通达信板块操作',
      `- 操作：${block.operation ?? '—'}；板块：${block.block?.name ?? '—'}（${block.block?.file ?? '—'}）`,
      `- 数量：${block.counts?.before ?? '—'} → ${block.counts?.after ?? '—'}；${block.dryRun ? '**仅预演，未写文件**' : block.changed === false ? '内容未变' : '已写入并校验'}`,
      block.backup ? `- 备份：${block.backup}` : '',
      ...(block.warnings ?? []).map(warning => `- ⚠️ ${warning}`),
    ].filter(Boolean).join('\n') : ''

    return [
      `# 区间扫描：${window.from} → ${window.to}（${spanText}）`,
      '',
      `- 范围：${value.universe}；${codeTableNote({ stocks: value.stockCodeCount ?? value.universeCount, otherFiles: value.otherLocalFiles ?? 0 })}`,
      `- 本次扫描 ${value.universeCount} 只，有效样本 ${value.readable} 只（空/缺失 ${value.emptyFiles}）`,
      `- 命中 ${value.matched} 只，返回前 ${value.returned} 只；本地日线截止 ${value.dataCutoff ?? '—'}；现价时间 ${value.priceAsOf ? String(value.priceAsOf).slice(0, 10) : '—'}；读取 ${value.readMB} MB`,
      `- 口径：排序基于未复权本地日线；返回行 ${(value.rows ?? []).filter(row => row.adjusted).length} 只已按除权事件前复权（†），${value.priceAsOf ? '现价取原生实时报价' : '现价取本地最后收盘（livePrice=false）'}`,
      value.rows?.some(row => row.suspectAdjust && !row.adjusted) ? '- ⚠ 标记的标的存在 >35% 单日跳变且复权失败，其区间数据可能与现价不可比' : '',
      '',
      table(['#', '代码', '名称', value.priceAsOf ? '现价' : '本地收盘', '区间高', '区间低', '区间位置', '区间涨跌', '最大回撤', '样本'], rows),
      staleRows ? `\n_\\* 共 ${staleRows} 只没有实时报价（停牌/退市或原生行情缺失），现价取本地最后收盘。_` : '',
      blockText,
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
