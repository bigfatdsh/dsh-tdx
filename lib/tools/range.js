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
import { isBoardIndex, isAShareCode, assertIntArg } from '../core/codes.js'
import { UNIVERSE, mapLimit, matchUniverse, isSTName } from '../core/universe.js'
import { windowStats, withPrice, applyCriteria, assertCriteria, sortRows, RANGE_FIELDS, SORT_FIELDS, OPS } from '../analysis/range.js'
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

/** `YYYY-MM-DD` that is also a real calendar date. */
function assertIsoDate (name, value) {
  const text = String(value)
  if (text.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(text) || !isRealDate(text)) {
    throw new BridgeError('INVALID_ARGS', `${name} 必须是有效的 YYYY-MM-DD，收到 ${text}。`, {
      remediation: '例如 2025-01-31；不传 to 则取本地日线最新日期，不传 from 则按 months 回溯。',
    })
  }
}

/** The pure part of the window contract: no local data is touched. */
export function assertWindowInputs ({ from, to, months } = {}) {
  // `months: 0 → 16` and `241 → 240` were silently clamped; reject instead.
  assertIntArg('months', months, { min: 1, max: 240, unit: 'from 缺省时的回溯月数' })
  if (to !== undefined && to !== null) assertIsoDate('to', to)
  if (from !== undefined && from !== null) assertIsoDate('from', from)
  if (from !== undefined && from !== null && to !== undefined && to !== null && String(from) > String(to)) {
    throw new BridgeError('INVALID_ARGS', `from(${from}) 晚于 to(${to})。`, {
      remediation: 'from 必须早于或等于 to；想要固定跨度时请去掉 from，改用 months。',
    })
  }
}

export function normalizeWindow ({ from, to, months } = {}, { cutoff } = {}) {
  assertWindowInputs({ from, to, months })
  const end = to ?? cutoff ?? new Date().toISOString().slice(0, 10)
  assertIsoDate('to', end)
  const span = months ?? 16
  const start = from ?? shiftMonths(end, span)
  assertIsoDate('from', start)
  if (start > end) {
    throw new BridgeError('INVALID_ARGS', `from(${start}) 晚于 to(${end})。`, {
      remediation: 'from 必须早于或等于 to；想要固定跨度时请去掉 from，改用 months。',
    })
  }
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
      minBars: { type: 'number', description: 'Minimum bars in the window for a stock to qualify, 1–5000. Default 20.' },
      includeFunds: { type: 'boolean', description: 'Unsupported: ETF/fund files are out of scope for this bridge, so `true` is rejected with INVALID_ARGS. Default false.' },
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
    // Argument contract before any I/O: an illegal call must fail in
    // milliseconds, not after a full-universe scan (limit=0 used to take 4s).
    const universe = args.universe ?? 'all'
    if (!UNIVERSE.includes(universe)) {
      throw new BridgeError('INVALID_ARGS', `universe 必须是 ${UNIVERSE.join('/')}，收到 ${String(universe)}。`, {
        remediation: `可用范围：${UNIVERSE.join(' / ')}；不传则使用 all。`,
      })
    }
    assertWindowInputs({ from: args.from, to: args.to, months: args.months })
    // `limit: 0 → 50` and `201 → 200` were silently clamped; reject instead.
    assertIntArg('limit', args.limit, { min: 1, max: 200, unit: '返回行数' })
    assertIntArg('minBars', args.minBars, { min: 1, max: 5000, unit: '窗口内最少 K 线根数' })
    const sortBy = args.sortBy ?? 'returnPct'
    if (!SORT_FIELDS.includes(sortBy)) {
      throw new BridgeError('INVALID_ARGS', `sortBy 必须是 ${SORT_FIELDS.join('/')}，收到 ${String(sortBy)}。`, {
        remediation: `可用排序字段：${SORT_FIELDS.join(' / ')}；不传则使用 returnPct。`,
      })
    }
    const order = args.order ?? 'desc'
    if (order !== 'desc' && order !== 'asc') {
      throw new BridgeError('INVALID_ARGS', `order 必须是 desc/asc，收到 ${String(order)}。`, {
        remediation: 'desc=从高到低（默认）/ asc=从低到高。',
      })
    }
    const criteria = args.criteria ?? []
    assertCriteria(criteria)
    if (args.includeFunds) {
      throw new BridgeError('INVALID_ARGS', 'includeFunds 不再支持：ETF/基金不在适配范围，其行情倍率与股票不同，混入会得到看似正常的错数。', {
        remediation: '去掉 includeFunds，只扫描 A 股股票；指数请用 tdx_quote / tdx_kline。',
      })
    }
    for (const key of ['livePrice', 'includeNoQuote', 'adjust', 'blockDryRun']) {
      if (args[key] !== undefined && typeof args[key] !== 'boolean') {
        throw new BridgeError('INVALID_ARGS', `${key} 必须是布尔值，收到 ${String(args[key])}。`, {
          remediation: '传 true/false；不传则使用默认值。',
        })
      }
    }
    if (args.blockName !== undefined && args.blockName !== null && (typeof args.blockName !== 'string' || !args.blockName.trim())) {
      throw new BridgeError('INVALID_ARGS', `blockName 必须是非空字符串，收到 ${String(args.blockName)}。`, {
        remediation: '板块名用中文或字母数字，例如 "区间强势股"；只想预览时再传 blockDryRun=true。',
      })
    }
    const { config, home } = context()
    const signal = exec.signal
    const warnings = []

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
      // Product scope: A-share stocks only (funds/bonds/repo/B-shares are out).
      .filter(row => row.assetType === 'stock')
      // A-share stocks follow the shared code-table predicate.
      .filter(row => stockCodes.has(`${row.market}:${row.code}`))
      .filter(row => matchUniverse(row, universe))
    if (!catalog.length) throw new BridgeError('UNIVERSE_EMPTY', `本地代码表中没有符合 universe=${universe} 的标的。`)

    const minBars = args.minBars ?? 20
    const concurrency = Math.max(4, Math.min(16, (config?.screenConcurrency ?? 6) * 2))
    const rows = []
    // Every scanned file lands in exactly one bucket, so that
    // scanned = readable + emptyFiles + shortSamples + noStats always holds.
    let readable = 0
    let emptyFiles = 0
    let shortSamples = 0
    let noStats = 0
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
      if (read.bars.length < minBars) { shortSamples += 1; return }
      const stats = windowStats(read.bars)
      if (!stats) { noStats += 1; return }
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

    const matched = applyCriteria(pool, criteria)
    const sorted = sortRows(matched, { sortBy, order })
    const limit = args.limit ?? 50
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
      candidates = sortRows(candidates, { sortBy, order })
      // Adjusted values can move a row across a threshold, so the criteria are
      // applied once more after the recalibration.
      candidates = applyCriteria(candidates, criteria)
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
    if (criteria.length) candidates = applyCriteria(candidates, criteria)
    if (!candidates.length && matched.length) {
      warnings.push('价格相关条件先按本地收盘价评估，再按实时价复核；若结果为空，多因本地日线落后于现价。建议更新通达信盘后数据，或用 livePrice=false 以本地口径筛选。')
    }
    // Final ordering after every filter/adjustment, then cut to the request size.
    candidates = sortRows(candidates, { sortBy, order }).slice(0, limit)

    let block = null
    if (args.blockName && candidates.length) {
      block = await createOrAddBlock({
        home, name: args.blockName, codes: candidates.map(row => row.code), dryRun: Boolean(args.blockDryRun),
      })
    }

    if (readable === 0) warnings.push('区间内没有任何标的满足最小样本要求；请放宽 from/to、minBars 或 universe。')
    const counted = readable + emptyFiles + shortSamples + noStats
    if (counted !== catalog.length) warnings.push(`扫描计数不一致：扫描 ${catalog.length} 只，分项合计 ${counted} 只；请以 rows 为准并反馈该警告。`)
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
      // Bars inside the window but fewer than `minBars`: not an error, yet not
      // a usable sample either. Reported so the three counts add up.
      shortSamples,
      noStats,
      // Every scanned file that did not become a usable sample, in one number:
      // `scanned === readable + unusable`.
      unusable: emptyFiles + shortSamples + noStats,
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
      `- 本次扫描 ${value.scanned ?? value.universeCount} 只 = 有效样本 ${value.readable} 只 + 空/缺失 ${value.emptyFiles} 只 + 样本不足 ${value.shortSamples ?? 0} 只（窗口内不足 ${value.minBars} 根）${value.noStats ? ` + 无法统计 ${value.noStats} 只` : ''}`,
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
