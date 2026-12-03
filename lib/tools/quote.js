import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, numberCell, pctCell, moneyCell, displayCode } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { quotes, tradingDateStatus } from '../tdx/provider.js'
import { parseSymbol, normalizeSymbols, marketOf, tdxBlockCode } from '../core/codes.js'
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

export const quoteTool = bridgeTool({
  name: 'tdx_quote',
  description: 'Realtime A-share/index quote snapshots from the native TDX 7709 protocol (up to 80 symbols per call), with five-level order book for a single symbol. Falls back to Eastmoney only when the native protocol is unavailable and labels the degradation. Supports SH000001-style index disambiguation.',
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
    const { config, home } = context()
    // Accept a string ("600000 000001") as well as an array; iterating a string
    // character-by-character reported every letter as a rejected "code".
    const rawCodes = Array.isArray(args.codes)
      ? args.codes
      : String(args.codes ?? '').split(/[\s,，;；]+/).filter(Boolean)
    const rejected = []
    for (const raw of rawCodes) {
      try { parseSymbol(raw) } catch { rejected.push(String(raw)) }
    }
    // Duplicates collapse before the 80-symbol limit is applied.
    const symbols = normalizeSymbols(rawCodes, { max: 500 })
    if (symbols.length > 80) {
      throw new BridgeError('INVALID_ARGS', `一次最多查询 80 只（去重后 ${symbols.length} 只）；请分批调用。`, {
        remediation: '拆成多次 tdx_quote 调用，或用 tdx_screen / tdx_range 做全市场筛选。',
      })
    }
    const result = await quotes(symbols, { config, home, signal: exec.signal, force: Boolean(args.force) })
    const trading = await tradingDateStatus({ config, home }).catch(() => null)
    const times = (result.quotes ?? []).map(quote => quote.time).filter(Boolean).sort()
    const latestTime = times.at(-1) ?? null
    const warnings = (result.warnings ?? []).map(humanizeCodes)
    if (rejected.length) warnings.push(`无法识别的代码（已跳过）：${rejected.join('、')}`)
    return {
      ...result,
      // Warnings are user-facing prose, never internal `1:600001` keys.
      warnings,
      rejected,
      requested: symbols,
      tradeDate: trading?.lastTradingDate ?? null,
      quoteTime: latestTime,
      // `asOf` is the retrieval time; the server-side print time lives in
      // `quoteTime`, so the two no longer contradict each other.
      asOf: result.asOf ?? nowIso(),
      sourceTime: latestTime && trading?.lastTradingDate ? `${trading.lastTradingDate} ${latestTime}` : null,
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
      q.time ?? '—',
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
      value.sourceTime ? `\n_交易日：${value.tradeDate ?? '—'}；服务端行情时间：${value.sourceTime}；抓取时间：${value.asOf}_` : (value.tradeDate ? `\n_交易日：${value.tradeDate}_` : ''),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
