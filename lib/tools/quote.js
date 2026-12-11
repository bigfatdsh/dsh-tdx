import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell, displayCode } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { quotes, tradingDateStatus } from '../tdx/provider.js'
import { parseSymbol, normalizeSymbols, marketOf, tdxBlockCode, assertSupportedAssets } from '../core/codes.js'
import { BridgeError } from '../core/errors.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

/**
 * The provider labels a missing snapshot with its internal `market:code` key
 * (`1:600001`), while the table/body renders `SH600001`. Rewrite every such
 * token through `displayCode()` so one symbol never appears in two spellings.
 */
function humanizeCodes (text) {
  return String(text ?? '')
    .replace(/(^|[^\d:])([0-2]):(\d{6})(?!\d)/g, (_all, prefix, market, code) => `${prefix}${displayCode(`${market}${code}`)}`)
    // A code with an unknown market was rendered as "null:932000".
    .replace(/(^|[^\d:])(?:null|undefined):(\d{6})(?!\d)/g, (_all, prefix, code) => `${prefix}${displayCode(tdxBlockCode(code, marketOf(code) ?? 0))}`)
}

/** `HH:MM`, `HH:MM:SS` or `HH:MM:SS.mmm` on a 24-hour clock. */
const QUOTE_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/

/** True only for a real clock time; anything else must render as「—」. */
export function isQuoteTime (value) {
  return typeof value === 'string' && QUOTE_TIME.test(value)
}

export const quoteTool = bridgeTool({
  name: 'tdx_quote',
  description: 'Realtime A-share/index quote snapshots from the native TDX 7709 protocol (up to 80 symbols per call), with five-level order book for a single symbol. Falls back to Eastmoney only when the native protocol is unavailable and labels the degradation. Supports SH000001-style index disambiguation. Stocks and indices only: ETFs/funds, bonds, repo and B-shares are rejected with INVALID_CODE.',
  parameters: {
    type: 'object',
    properties: {
      codes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Symbols, e.g. ["600000","000001","SH000001","BJ920001"]. Max 80. Use SH000001 for the Shanghai index because 000001 alone is Ping An Bank.',
      },
      force: { type: 'boolean', description: 'Bypass the 12s quote cache.' },
    },
    required: ['codes'],
    additionalProperties: false,
  },
  timeoutMs: 40_000,
  async execute (args, exec) {
    // Accept a string ("600000 000001") as well as an array; iterating a string
    // character-by-character reported every letter as a rejected "code".
    const rawCodes = Array.isArray(args.codes)
      ? args.codes
      : String(args.codes ?? '').split(/[\s,，;；]+/).filter(Boolean)
    if (!rawCodes.length) {
      throw new BridgeError('INVALID_ARGS', 'codes 不能为空：至少需要 1 个证券代码，单次最多 80 个。', {
        remediation: '例如 ["600000","000001","SH000001"]；全市场筛选请用 tdx_screen / tdx_range。',
      })
    }
    if (args.force !== undefined && typeof args.force !== 'boolean') {
      throw new BridgeError('INVALID_ARGS', `force 必须是布尔值，收到 ${String(args.force)}。`, {
        remediation: '传 true/false；不传则使用 12 秒行情缓存。',
      })
    }
    const rejected = []
    for (const raw of rawCodes) {
      try {
        parseSymbol(raw)
      } catch (error) {
        // A market that cannot host the code is a fixable mistake, not noise:
        // surface it instead of dropping the symbol into `rejected`.
        if (error?.details?.kind === 'market-mismatch') throw error
        rejected.push(String(raw))
      }
    }
    // Duplicates collapse before the 80-symbol limit is applied; `max` covers
    // the whole input so the reported count is the real one.
    const symbols = normalizeSymbols(rawCodes, { max: rawCodes.length })
    if (symbols.length > 80) {
      throw new BridgeError('INVALID_ARGS', `一次最多查询 80 只（去重后 ${symbols.length} 只）；请分批调用。`, {
        remediation: '拆成多次 tdx_quote 调用，或用 tdx_screen / tdx_range 做全市场筛选。',
      })
    }
    // Product scope: stocks and indices only. In the native protocol an ETF
    // quote is off by ×10 and a bond/repo quote by ×100 — with a correct-looking
    // change percentage, so the wrong number reads as a normal one.
    assertSupportedAssets(symbols, { tool: 'tdx_quote' })
    const { config, home } = context()
    const result = await quotes(symbols, { config, home, signal: exec.signal, force: Boolean(args.force) })
    const trading = await tradingDateStatus({ config, home }).catch(() => null)
    // A print time the protocol did not produce in stock format (e.g.
    // "1532:07:19.970") is not a time: report it as missing instead of
    // stitching it onto the trade date.
    let badTimes = 0
    const rows = (result.quotes ?? []).map(quote => {
      if (quote.time === null || quote.time === undefined || isQuoteTime(quote.time)) return quote
      badTimes += 1
      return { ...quote, time: null }
    })
    const times = rows.map(quote => quote.time).filter(Boolean).sort()
    const latestTime = times.at(-1) ?? null
    const tradeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(trading?.lastTradingDate ?? '')) ? trading.lastTradingDate : null
    const warnings = (result.warnings ?? []).map(humanizeCodes)
    if (rejected.length) warnings.push(`无法识别的代码（已跳过）：${rejected.join('、')}`)
    if (badTimes) warnings.push(`${badTimes} 只标的的行情时间不是合法的 HH:MM[:SS.mmm]（协议未按股票口径返回），已显示为「—」。`)
    return {
      ...result,
      quotes: rows,
      // Warnings are user-facing prose, never internal `1:600001` keys.
      warnings,
      rejected,
      requested: symbols,
      tradeDate,
      quoteTime: latestTime,
      // `asOf` is the retrieval time; the server-side print time lives in
      // `quoteTime`, so the two no longer contradict each other.
      asOf: result.asOf ?? nowIso(),
      sourceTime: latestTime && tradeDate ? `${tradeDate} ${latestTime}` : null,
    }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 行情未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    const qs = value.quotes ?? []
    // The native feed has no volume-ratio field; drop the column instead of
    // printing a wall of "—".
    const hasRatio = qs.some(q => Number.isFinite(q.volumeRatio))
    const headers = ['代码', '名称', '现价', '涨跌幅', '涨跌', '最高', '最低', '成交量', '成交额', ...(hasRatio ? ['量比'] : []), '时间']
    const rows = qs.map(q => [
      `${q.market === 1 ? 'SH' : q.market === 2 ? 'BJ' : 'SZ'}${q.code}`,
      q.name || '—',
      numberCell(q.price, 3),
      pctCell(q.pct),
      numberCell(q.change, 3),
      numberCell(q.high, 2),
      numberCell(q.low, 2),
      numberCell(q.vol === null || q.vol === undefined ? null : q.vol / 1e6, 2) + 'M',
      moneyCell(q.amount),
      ...(hasRatio ? [numberCell(q.volumeRatio ?? null, 2)] : []),
      isQuoteTime(q.time) ? q.time : '—',
    ])
    const single = qs.length === 1 ? qs[0] : null
    const missing = value.missing ?? []
    const missingText = missing.length
      ? `\n**未返回（无快照，未计入上表）：** ${missing.map(item => displayCode(`${item.market}${item.code}`)).join('、')}`
      : ''
    const rejected = value.rejected ?? []
    const rejectedText = rejected.length
      ? `\n**无法识别（已跳过）：** ${rejected.map(item => `\`${item}\``).join('、')}`
      : ''
    const book = single?.bid?.length ? [
      '',
      '## 五档盘口',
      table(['档位', '买价', '买量(手)', '卖价', '卖量(手)'], [1, 2, 3, 4, 5].map(i => [`${i}`, numberCell(single.bid[i - 1], 3), numberCell(single.bidVol?.[i - 1], 0), numberCell(single.ask?.[i - 1], 3), numberCell(single.askVol?.[i - 1], 0)])),
    ].join('\n') : ''
    // The footer never stitches an impossible clock time onto the trade date:
    // an unparsable server time is shown as missing, not as "2026-12-03 1532:07:19.970".
    const sourceTime = typeof value.sourceTime === 'string'
      && /^\d{4}-\d{2}-\d{2} /.test(value.sourceTime)
      && isQuoteTime(value.sourceTime.split(' ').at(-1))
      ? value.sourceTime
      : null
    const timeLine = qs.length || value.tradeDate
      ? `\n_交易日：${value.tradeDate ?? '—'}；服务端行情时间：${sourceTime ?? '—'}；抓取时间：${value.asOf ?? '—'}_`
      : ''
    return [
      '# 通达信实时行情',
      '',
      table(headers, rows),
      missingText,
      rejectedText,
      book,
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      timeLine,
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
