import { BridgeError } from '../core/errors.js'
import { cleanCode, marketOf, assetTypeOf } from '../core/codes.js'
import { evidence, recentJournal } from '../core/state.js'
import { formatMoney, num, nowIso, round } from '../core/util.js'
import { quotes, finance } from '../tdx/provider.js'
import { stockDetail } from '../providers/eastmoney.js'
import { extractClaims, factMatches, NON_SECURITY_NAME } from './claims.js'

const FINANCIAL_WORDS = /营收|营业收入|净利|净利润|归母|ROE|毛利率|净利率|现金流|资产负债|每股收益|EPS|净资产|财报|业绩/
const VALUATION_WORDS = /PE|PB|市盈率|市净率|市值/
const MONEY_FIELDS = new Set(['marketCap', 'floatMarketCap', 'revenue', 'netProfit', 'amount', 'equity', 'assets', 'opCash'])
const PRICE_FIELDS = new Set(['price', 'latest', 'close', 'open', 'high', 'low'])

/**
 * Extract security codes with their provenance.
 *
 * A bare 6-digit number in prose is often a revenue figure, an amount, a
 * year-month (`202506`) or an order number — treating every one of them as a
 * stock code made `tdx_verify` fail correct reports. Only prefixed and
 * name-adjacent forms are "contextual"; bare numbers stay candidates but are
 * reported as low-severity when unknown.
 */
const INDEX_ALIASES = [
  { re: /上证指数|上证综指|沪指/, code: '000001', market: 1 },
  { re: /深证成指/, code: '399001', market: 0 },
  { re: /创业板指/, code: '399006', market: 0 },
  { re: /沪深\s*300/, code: '000300', market: 1 },
  { re: /中证\s*500/, code: '000905', market: 1 },
  { re: /中证\s*1000/, code: '000852', market: 1 },
  { re: /科创\s*50/, code: '000688', market: 1 },
  { re: /北证\s*50/, code: '899050', market: 2 },
]

/** `202506` is a year-month, not a stock code. */
function isYearMonth (digits) {
  const month = Number(String(digits).slice(4))
  return /^20\d{4}$/.test(String(digits)) && month >= 1 && month <= 12
}

function extractCodes (text, claims = []) {
  const found = new Map()
  const add = (code, contextual, market = null) => {
    if (!code || code === '000000') return
    if (isYearMonth(code)) return
    const entry = found.get(code)
    if (!entry) found.set(code, { contextual: Boolean(contextual), market })
    else if (contextual) {
      entry.contextual = true
      if (market !== null) entry.market = market
    }
  }
  for (const claim of claims) {
    const c = cleanCode(claim.code)
    if (c) add(c, true, claim.market ?? null)
  }
  const source = String(text ?? '')
  for (const m of source.matchAll(/\b(?:SH|SZ|BJ)[.]?(\d{6})\b/gi)) add(m[1], true, { SH: 1, SZ: 0, BJ: 2 }[m[0].slice(0, 2).toUpperCase()])
  for (const m of source.matchAll(/\b([012])[.](\d{6})\b/g)) add(m[2], true, Number(m[1]))
  for (const m of source.matchAll(/[\u4e00-\u9fa5A-Za-z*]{2,12}\s*[（(]\s*(\d{6})\s*[)）]/g)) {
    // `定增（123456）` is a bond/action annotation, not a security mention.
    if (!['stock', 'index'].includes(assetTypeOf(m[1], marketOf(m[1])))) continue
    add(m[1], true)
  }
  for (const m of source.matchAll(/(\d{6})\s*[（(]\s*[\u4e00-\u9fa5A-Za-z*]{2,12}\s*[)）]/g)) add(m[1], true)
  for (const m of source.matchAll(/(?:代码|股票|证券|指数)\s*[：: ]?\s*(\d{6})\b/g)) add(m[1], true)
  for (const alias of INDEX_ALIASES) if (alias.re.test(source)) add(alias.code, true, alias.market)
  for (const m of source.matchAll(/(?<![\d.])(\d{6})(?![\d.])(?!\s*(?:万|亿|元|%|％|手|股|倍|份))/g)) {
    if (isYearMonth(m[1])) continue
    const before = source[m.index - 1] ?? ''
    const after = source[m.index + m[0].length] ?? ''
    if (/[（(]/.test(before) || /[)）]/.test(after)) continue
    add(m[1], false)
  }
  return [...found.entries()].map(([code, entry]) => ({ code, contextual: entry.contextual, market: entry.market }))
}

/** `名称（代码）` / `代码（名称）` mentions, whether or not the name is known. */
function extractNameMentions (text) {
  const out = new Map()
  const source = String(text ?? '')
  for (const m of source.matchAll(/([\u4e00-\u9fa5A-Za-z*]{2,12})\s*[（(]\s*(\d{6})\s*[)）]/g)) {
    if (!out.has(m[2])) out.set(m[2], m[1])
  }
  for (const m of source.matchAll(/(\d{6})\s*[（(]\s*([\u4e00-\u9fa5A-Za-z*]{2,12})\s*[)）]/g)) {
    if (!out.has(m[1])) out.set(m[1], m[2])
  }
  return [...out.entries()].map(([code, name]) => ({ code, name }))
}

function extractDates (text) {
  const out = new Set()
  const source = String(text ?? '')
  const iso = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/g
  let m
  while ((m = iso.exec(source)) !== null) {
    out.add(`${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`)
  }
  const monthDay = /(?<![\d年])(\d{1,2})\s*月\s*(\d{1,2})\s*日/g
  const year = new Date().toISOString().slice(0, 4)
  while ((m = monthDay.exec(source)) !== null) {
    const month = String(m[1]).padStart(2, '0')
    if (Number(month) < 1 || Number(month) > 12) continue
    out.add(`${year}-${month}-${String(m[2]).padStart(2, '0')}`)
  }
  return [...out]
}

function extractPercents (text) {
  const out = []
  const re = /([+-]?\d+(?:\.\d+)?)\s*[%％]/g
  let m
  while ((m = re.exec(String(text ?? ''))) !== null) out.push(Number(m[1]))
  return out
}

/** Structured facts/changes, kept for tests and callers that want raw shapes. */
function extractFactClaims (text) {
  return extractClaims(text).facts
}

/** Percentages stated as a change, with period flags. */
function extractStatedChanges (text) {
  return extractClaims(text).changes
}

function claimTolerance (claim) {
  if (num(claim.tolerance) !== null) return Math.abs(Number(claim.tolerance))
  if (PRICE_FIELDS.has(claim.field)) return 0.02
  if (['pct', 'change', 'changePct'].includes(claim.field)) return 0.15
  if (['pe', 'peTtm', 'pb'].includes(claim.field)) return 0.03
  if (['marketCap', 'revenue', 'netProfit', 'opCash', 'equity', 'assets', 'floatMarketCap'].includes(claim.field)) return 0.01
  return 0.02
}

function claimValue (claim, ctx) {
  const { quote, detail, financeData, bars } = ctx
  const f = claim.field
  if (f === 'price' || f === 'latest') return quote?.price ?? detail?.price ?? bars?.at(-1)?.close
  if (f === 'lastClose') return quote?.lastClose ?? detail?.lastClose ?? bars?.at(-2)?.close
  if (f === 'open') return quote?.open ?? detail?.open ?? bars?.at(-1)?.open
  if (f === 'high') return quote?.high ?? detail?.high ?? bars?.at(-1)?.high
  if (f === 'low') return quote?.low ?? detail?.low ?? bars?.at(-1)?.low
  if (f === 'close') return quote?.price ?? detail?.price ?? bars?.at(-1)?.close
  if (f === 'pct' || f === 'changePct') return quote?.pct ?? detail?.pct
  if (f === 'amount') return quote?.amount ?? detail?.amount
  if (f === 'volume') return quote?.vol ?? (quote?.volumeLots ? quote.volumeLots * 100 : null)
  if (f === 'pe' || f === 'peTtm') return detail?.peTtm ?? detail?.pe
  if (f === 'pb') return detail?.pb ?? quote?.pb
  if (f === 'marketCap') return detail?.marketCap ?? quote?.marketCap
  if (f === 'floatMarketCap') return detail?.floatMarketCap ?? quote?.floatMarketCap
  if (f === 'turnover') return quote?.turnover ?? detail?.turnover
  if (f === 'dividendYield') return detail?.dividendYield ?? null
  if (f === 'revenue') return financeData?.eastmoney?.latest?.revenue ?? financeData?.native?.zhuyingshouru
  if (f === 'netProfit') return financeData?.eastmoney?.latest?.netProfit ?? financeData?.native?.jinglirun
  if (f === 'roe') return financeData?.eastmoney?.latest?.roe
  if (f === 'eps') return financeData?.eastmoney?.latest?.eps
  if (f === 'bps') return financeData?.eastmoney?.latest?.bps
  if (f === 'debtRatio') return financeData?.eastmoney?.statements?.balance?.[0]?.DEBT_ASSET_RATIO ?? null
  if (f === 'reportDate') return financeData?.eastmoney?.latest?.reportDate
  return null
}

/** Parse a claim value, keeping the unit it was written in (万亿/亿/万/千, %/％). */
export function parseClaimValue (value) {
  if (typeof value === 'number') return { number: value, scale: null, percent: false, text: String(value) }
  const text = String(value ?? '').trim()
  const cleaned = text.replace(/[,，\s]/g, '')
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(万亿|亿|万|千)?(%|％|元|人民币)?$/.exec(cleaned)
  if (!match) return { number: null, scale: null, percent: false, text }
  const scale = match[2] === '万亿' ? 1e12 : match[2] === '亿' ? 1e8 : match[2] === '万' ? 1e4 : match[2] === '千' ? 1e3 : null
  return { number: Number(match[1]), scale, percent: Boolean(match[3] && /[%％]/.test(match[3])), text }
}

function normalizeDateText (value) {
  const m = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(String(value ?? ''))
  return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : null
}

function compareValue (actual, expected, tolerance, field) {
  if (actual === null || actual === undefined) return { ok: false, reason: 'no_value' }
  const parsed = parseClaimValue(expected)
  if (field === 'reportDate') {
    const a = normalizeDateText(actual)
    const e = normalizeDateText(expected)
    return { ok: a !== null && a === e, actual, expected }
  }
  if (typeof actual === 'string' && parsed.number === null) {
    return { ok: String(actual).slice(0, 10) === String(expected).slice(0, 10), actual, expected }
  }
  if (parsed.number === null) {
    return { ok: String(actual).slice(0, 10) === String(expected).slice(0, 10), actual, expected }
  }
  const a = num(actual)
  if (a === null) return { ok: false, reason: 'non_numeric', actual, expected }
  const scales = parsed.scale !== null
    ? [parsed.scale]
    : MONEY_FIELDS.has(field) ? [1, 1e4, 1e8, 1e12] : [1]
  let best = null
  for (const scale of scales) {
    const e = parsed.number * scale
    const abs = Math.abs(a - e)
    const rel = e !== 0 ? abs / Math.abs(e) : abs
    // Prices are compared in yuan: a 2% relative tolerance on a 1481 yuan stock
    // would accept a 29 yuan error.
    const ok = PRICE_FIELDS.has(field)
      ? abs <= tolerance
      : ['pct', 'change', 'changePct'].includes(field) ? abs <= tolerance : rel <= tolerance
    const candidate = { ok, actual: a, expected: e, absDiff: round(abs, 4), relDiff: round(rel * 100, 3), scale }
    if (!best || candidate.relDiff < best.relDiff) best = candidate
    if (ok) return candidate
  }
  return best
}

function severityRank (s) {
  return { critical: 4, high: 3, medium: 2, low: 1 }[s] ?? 0
}

const REPORT_KIND_MMDD = { 一季报: '03-31', 中报: '06-30', 半年报: '06-30', 三季报: '09-30', 年报: '12-31', 年度: '12-31' }

/** Pick the performance row a period phrase refers to (latest if none). */
function resolveFinanceRow (financeData, period) {
  const rows = financeData?.eastmoney?.performance ?? []
  if (!period || (!period.reportYear && !period.reportKind)) return financeData?.eastmoney?.latest ?? null
  const wantYear = period.reportYear ? String(period.reportYear) : null
  const wantMMDD = period.reportKind ? REPORT_KIND_MMDD[period.reportKind] ?? null : null
  const candidates = rows.filter(row => {
    const date = String(row.reportDate ?? '')
    if (wantYear && !date.startsWith(wantYear)) return false
    if (wantMMDD && !date.endsWith(wantMMDD)) return false
    return true
  })
  return candidates[0] ?? null
}


export async function verifyDraft ({
  draft = '', claims = [], strict = false, config, home, signal, maxCodes = 20,
} = {}) {
  if (!draft && !claims.length) throw new BridgeError('INVALID_ARGS', '需要 draft 或 claims 才能自检。')
  const extracted = extractCodes(draft, claims)
  const codes = extracted.slice(0, maxCodes).map(item => item.code)
  const contextualCodes = new Set(extracted.filter(item => item.contextual).map(item => item.code))
  const marketHints = new Map(extracted.filter(item => item.market !== null && item.market !== undefined).map(item => [item.code, item.market]))
  const marketFor = code => marketOf(code, marketHints.get(code))
  const issues = []
  const warnings = []
  const add = (level, code, message, detail = null) => issues.push({ level, code, message, ...(detail ? { detail } : {}) })
  const evidenceIds = []
  const quoteMap = new Map()
  const detailMap = new Map()
  const financeMap = new Map()
  const barMap = new Map()

  const quoteResult = codes.length
    ? await quotes(codes.map(code => ({ code, market: marketFor(code) })), { config, home, signal }).catch(error => {
      warnings.push(`行情校验失败：${error.message}`)
      return { quotes: [], warnings: [error.message] }
    })
    : { quotes: [], warnings: [] }
  for (const q of quoteResult.quotes ?? []) quoteMap.set(q.code, q)
  warnings.push(...(quoteResult.warnings ?? []))
  if (quoteResult.quotes?.length) {
    evidenceIds.push(evidence.record({
      tool: 'tdx_verify', kind: 'quote-batch', codes: quoteResult.quotes.map(q => q.code),
      source: quoteResult.source, asOf: quoteResult.asOf,
      summary: `校验行情快照 ${quoteResult.quotes.length} 只`,
      payload: { quotes: quoteResult.quotes.map(q => ({ code: q.code, name: q.name, price: q.price, pct: q.pct, lastClose: q.lastClose, high: q.high, low: q.low, amount: q.amount, source: q.source })) },
    }).id)
  }

  const needsDetail = codes.some(code => {
    const c = claims.filter(x => cleanCode(x.code) === code)
    return c.some(x => ['pe', 'pb', 'marketCap', 'turnover'].includes(x.field)) || VALUATION_WORDS.test(draft)
  })
  if (needsDetail && codes.length) {
    await Promise.all(codes.slice(0, 10).map(async code => {
      try {
        const d = await stockDetail({ code, market: marketFor(code), signal })
        detailMap.set(code, d)
      } catch (error) { warnings.push(`估值校验失败 ${code}：${error.message}`) }
    }))
    const missingValuation = codes.slice(0, 10).filter(code => !detailMap.has(code))
    if (missingValuation.length) {
      try {
        const { xueqiuQuote } = await import('../providers/xueqiu.js')
        for (const code of missingValuation) {
          try {
            const xq = await xueqiuQuote(code, { market: marketFor(code), signal })
            if (xq && (Number.isFinite(xq.peTtm) || Number.isFinite(xq.pb) || Number.isFinite(xq.marketCap))) {
              detailMap.set(code, {
                code, market: marketFor(code), name: xq.name, price: xq.price,
                peTtm: xq.peTtm, pb: xq.pb, marketCap: xq.marketCap, floatMarketCap: xq.floatMarketCap,
                turnover: xq.turnover, dividendYield: xq.dividendYield,
                industry: null, source: 'xueqiu', valuationSource: 'xueqiu',
              })
              warnings.push(`${code} 估值快照改用雪球（东财不可用）。`)
            }
          } catch (error) { warnings.push(`雪球估值校验失败 ${code}：${error.message}`) }
        }
      } catch (error) { warnings.push(`雪球估值兜底不可用：${error.message}`) }
    }
    if (detailMap.size) {
      evidenceIds.push(evidence.record({
        tool: 'tdx_verify', kind: 'valuation-batch', codes: [...detailMap.keys()],
        source: [...new Set([...detailMap.values()].map(d => d.valuationSource ?? 'eastmoney'))].join('+'),
        asOf: nowIso(), summary: `校验估值快照 ${detailMap.size} 只`,
        payload: { rows: [...detailMap.values()].map(d => ({ code: d.code, name: d.name, peTtm: d.peTtm, pb: d.pb, marketCap: d.marketCap, source: d.valuationSource ?? 'eastmoney' })) },
      }).id)
    }
  }

  const needsFinance = codes.some(code => {
    const c = claims.filter(x => cleanCode(x.code) === code)
    return c.some(x => ['revenue', 'netProfit', 'roe', 'eps', 'bps', 'debtRatio', 'reportDate'].includes(x.field)) || FINANCIAL_WORDS.test(draft)
  })
  if (needsFinance && codes.length) {
    for (const code of codes.slice(0, 5)) {
      try {
        const f = await finance({ code, market: marketFor(code) }, { config, home, limit: 8, includeStatements: false, signal })
        financeMap.set(code, f)
      } catch (error) { warnings.push(`财务校验失败 ${code}：${error.message}`) }
    }
    if (financeMap.size) {
      evidenceIds.push(evidence.record({
        tool: 'tdx_verify', kind: 'finance-batch', codes: [...financeMap.keys()],
        source: [...financeMap.values()].map(f => f.source).join('+'), asOf: nowIso(),
        summary: `校验财务快照 ${financeMap.size} 只`,
        payload: { rows: [...financeMap.values()].map(f => ({ code: f.code, latest: f.latest, checks: f.checks })) },
      }).id)
    }
  }

  // ── name / code existence / date sanity ────────────────────────────────────
  const knownNames = new Map()
  for (const q of quoteMap.values()) if (q.name) knownNames.set(q.code, q.name)
  for (const d of detailMap.values()) if (d.name) knownNames.set(d.code, d.name)
  const mentions = extractNameMentions(draft)
  for (const mention of mentions) {
    // Descriptive labels ("白酒龙头（600519）", "定增（123456）") are not names to
    // verify against the security master.
    if (NON_SECURITY_NAME.test(mention.name)) continue
    const actualName = quoteMap.get(mention.code)?.name ?? detailMap.get(mention.code)?.name ?? knownNames.get(mention.code)
    if (actualName && actualName !== mention.name && !actualName.includes(mention.name) && !mention.name.includes(actualName)) {
      add('high', 'NAME_MISMATCH', `名称与代码不匹配：${mention.name}（${mention.code}），实际为「${actualName}」。`, { expected: actualName, got: mention.name })
    }
  }
  for (const code of codes) {
    if (!quoteMap.has(code) && !detailMap.has(code)) {
      const level = contextualCodes.has(code) ? 'high' : 'low'
      add(level, 'UNKNOWN_CODE', `代码 ${code} 未取得有效证券信息（可能停牌/退市，或该数字并非证券代码）。`, { code, contextual: contextualCodes.has(code) })
    }
  }
  const dates = extractDates(draft)
  const today = new Date().toISOString().slice(0, 10)
  for (const date of dates) {
    if (date > today) add('high', 'FUTURE_DATE', `文本包含未来日期：${date}`)
  }

  const quoteParts = [...quoteMap.values()].map(quote => ({ code: quote.code, name: quote.name ?? '', pct: quote.pct }))
  const allMentions = []
  for (const part of quoteParts) {
    if (part.name) {
      let idx = draft.indexOf(part.name)
      while (idx >= 0) { allMentions.push({ code: part.code, index: idx, len: part.name.length }); idx = draft.indexOf(part.name, idx + 1) }
    }
  }
  for (const m of draft.matchAll(/\b(?:SH|SZ|BJ)[.]?(\d{6})\b/gi)) allMentions.push({ code: m[1], index: m.index, len: m[0].length })
  for (const m of draft.matchAll(/\b([012])[.](\d{6})\b/g)) allMentions.push({ code: m[2], index: m.index, len: m[0].length })
  for (const m of draft.matchAll(/(?<![\d.])(\d{6})(?![\d.])/g)) {
    if (isYearMonth(m[1])) continue
    if (!codes.includes(m[1])) continue
    allMentions.push({ code: m[1], index: m.index, len: m[0].length })
  }
  for (const alias of INDEX_ALIASES) {
    const re = new RegExp(alias.re.source, 'g')
    let m
    while ((m = re.exec(draft)) !== null) allMentions.push({ code: alias.code, index: m.index, len: m[0].length })
  }
  allMentions.sort((a, b) => a.index - b.index)

  function mentionBefore (index, fromIndex = 0) {
    let best = null
    for (const m of allMentions) {
      if (m.index < fromIndex || m.index >= index) continue
      if (!best || m.index > best.index) best = m
    }
    return best
  }

  // ── facts (market cap / PE / PB / revenue / profit / price) ────────────────
  const parsedClaims = extractClaims(draft)
  const financeFor = code => financeMap.get(code) ?? null
  const detailFor = code => detailMap.get(code) ?? null
  const quoteFor = code => quoteMap.get(code) ?? null

  /** Actual value for a fact, honouring report period and yoy qualifiers. */
  function actualFor (field, code, period) {
    const fin = financeFor(code)
    const detail = detailFor(code)
    const quote = quoteFor(code)
    if (field === 'revenue' || field === 'netProfit' || field === 'roe') {
      const hasPeriod = Boolean(period?.reportYear || period?.reportKind)
      const row = resolveFinanceRow(fin, period)
      // A historical/report-period figure must not be checked against today's
      // latest row: if that period is not in the snapshot, it is unverified.
      if (hasPeriod && !row) return null
      if (row) {
        if (field === 'revenue') return row.revenue ?? null
        if (field === 'netProfit') return row.netProfit ?? null
        return row.roe ?? null
      }
      return claimValue({ field }, { quote, detail, financeData: fin })
    }
    return claimValue({ field }, { quote, detail, financeData: fin })
  }

  for (const fact of parsedClaims.facts) {
    const sentenceStart = fact.sentence.start
    const explicit = mentionBefore(fact.index, sentenceStart)
    const global = mentionBefore(fact.index, 0)
    const candidates = explicit ? [explicit.code] : codes
    const field = fact.field
    const absTolerance = field === 'price' ? 0.02 : field === 'roe' || field === 'turnover' || field === 'dividendYield' ? 0.15 : null
    const rel = field === 'marketCap' || field === 'floatMarketCap' || field === 'revenue' || field === 'netProfit' ? 0.01 : 0.03

    // Percent-qualified report metrics ("同比上涨 1.82%") are handled in the
    // change section, not as absolute facts.
    if (fact.period?.yoy) continue

    if (!candidates.length) {
      add('low', 'UNATTRIBUTED_FACT', `文本「${fact.metricWord} ${fact.raw}」没有可归属的证券代码，未能校验。`, { field })
      continue
    }
    let matched = false
    let firstActual = null
    let firstCode = null
    for (const code of candidates) {
      const actual = actualFor(field, code, fact.period)
      if (firstActual === null && Number.isFinite(actual)) { firstActual = actual; firstCode = code }
      if (Number.isFinite(actual) && factMatches(fact, actual, { abs: absTolerance, rel })) { matched = true; break }
    }
    if (matched) continue
    if (firstActual === null) {
      // Evidence exists for some code but not this field/period.
      const anyEvidence = candidates.some(code => financeFor(code) || detailFor(code) || quoteFor(code))
      add(anyEvidence ? 'low' : 'low', 'UNVERIFIED_FACT',
        `文本「${fact.metricWord} ${fact.raw}${fact.unit ?? ''}」缺少可核对的 ${field} 数据${fact.period?.reportYear ? `（${fact.period.reportYear}${fact.period.reportKind ?? ''}）` : ''}，未能校验。`, { field })
      continue
    }
    const target = explicit?.code ?? global?.code ?? firstCode
    const stated = fact.range ? `${fact.value}–${fact.high}` : `${fact.value}`
    add('high', 'FACT_MISMATCH',
      `${target} 的 ${field} 与文本不符：文本「${fact.metricWord} ${stated}${fact.unit ?? ''}」，证据 ${round(firstActual, 2)}${fact.period?.reportYear ? `（${fact.period.reportYear}${fact.period.reportKind ?? ''}）` : ''}。`,
      { field, code: target, stated: fact.value, unit: fact.unit, actual: firstActual })
  }
  // ── percentage changes ─────────────────────────────────────────────────────
  const yoyFields = { revenue: 'revenueYoY', netProfit: 'profitYoY' }
  const pctMismatches = []
  for (const change of parsedClaims.changes) {
    const sentenceStart = change.sentence.start
    const explicit = mentionBefore(change.index, sentenceStart)
    const global = mentionBefore(change.index, 0)
    if (change.period?.window) continue
    if (change.period?.yoy) {
      // "2026 三季报营业收入同比上涨 1.82%" → compare with revenueYoY.
      const before = draft.slice(Math.max(sentenceStart, change.index - 40), change.index)
      const metric = /(营收|营业收入|营业总收入)[^。；;\n]{0,8}(?:同比|环比)/.test(before) ? 'revenue'
        : /(净利|净利润|归母净利)[^。；;\n]{0,8}(?:同比|环比)/.test(before) ? 'netProfit' : null
      if (!metric) continue
      const subjects = explicit ? [explicit.code] : codes
      for (const code of subjects) {
        const fin = financeFor(code)
        const row = resolveFinanceRow(fin, change.period)
        const actual = row?.[yoyFields[metric]] ?? null
        if (!Number.isFinite(actual)) continue
        if (Math.abs(actual - change.pct) <= 0.15) continue
        add('high', 'FACT_MISMATCH', `${code} 的 ${metric} 同比与文本不符：文本 ${change.pct}%，证据 ${round(actual, 2)}%${change.period?.reportYear ? `（${change.period.reportYear}报告期）` : ''}。`, { field: yoyFields[metric], code, stated: change.pct, actual })
        break
      }
      continue
    }
    const subjects = explicit ? [explicit.code] : quoteParts
    const target = explicit?.code ?? global?.code ?? (quoteParts.length === 1 ? quoteParts[0].code : null)
    if (!target) continue
    const quote = quoteFor(target)
    if (!quote || !Number.isFinite(quote.pct)) continue
    if (Math.abs(quote.pct - change.pct) <= 0.15) continue
    pctMismatches.push({ code: target, stated: change.pct, actual: round(quote.pct, 2), raw: change.raw })
  }
  // One finding per draft, not per sentence: two wrong changes used to produce
  // two high issues and double the score penalty for a single mistake pattern.
  if (pctMismatches.length) {
    const detail = pctMismatches.map(m => `${m.code} 文本 ${m.stated}% / 实际 ${m.actual}%`).join('；')
    add('high', 'PCT_MISMATCH', `文本涨跌幅与行情不符：${detail}。`, { mismatches: pctMismatches })
  }

  // ── structured claims ──────────────────────────────────────────────────────
  const structured = []
  for (const claim of claims) {
    const code = cleanCode(claim.code)
    if (!code) { add('high', 'BAD_CLAIM', `claim 缺少有效代码：${JSON.stringify(claim)}`); continue }
    const ctx = { quote: quoteMap.get(code), detail: detailMap.get(code), financeData: financeMap.get(code), bars: barMap.get(code) }
    const actual = claimValue(claim, ctx)
    if (actual === null || actual === undefined) {
      add(strict ? 'high' : 'medium', 'NO_EVIDENCE', `${code} 的 ${claim.field} 无可用证据（claim=${claim.value}）。`)
      structured.push({ code, field: claim.field, expected: claim.value, actual: null, ok: false })
      continue
    }
    const cmp = compareValue(actual, claim.value, claimTolerance(claim), claim.field)
    structured.push({ code, field: claim.field, expected: claim.value, actual: cmp.actual, ok: cmp.ok, diff: cmp })
    if (!cmp.ok) {
      const delta = cmp.relDiff !== undefined ? `相对偏差 ${cmp.relDiff}%` : (cmp.absDiff !== undefined ? `绝对偏差 ${cmp.absDiff}` : String(cmp.reason ?? '无法比较'))
      add('high', 'CLAIM_MISMATCH', `${code} ${claim.field} 不符：文本 ${claim.value}，证据 ${cmp.actual}（${delta}）。`, cmp)
    }
  }

  // ── compliance wording ─────────────────────────────────────────────────────
  for (const item of parsedClaims.compliance) {
    if (issues.some(issue => issue.code === 'COMPLIANCE_WORDING' && issue.detail?.snippet === item.phrase)) continue
    add(item.level, 'COMPLIANCE_WORDING', `出现「${item.phrase}」这类绝对化/收益保证表述，应改为条件式、概率化表述。`, { snippet: item.phrase })
  }

  // ── coverage: numbers present but nothing checked ──────────────────────────
  const metricWords = /(市值|PE|PB|营收|营业收入|净利|净利润|涨跌幅|涨幅|跌幅|换手率|ROE|现价|收盘)/
  if (parsedClaims.numbers > 0 && !parsedClaims.facts.length && !parsedClaims.changes.length && !claims.length && metricWords.test(draft)) {
    add('low', 'NO_CHECKABLE_CLAIMS', '文本包含与指标相关的数字，但没有一个能被识别为可核对的事实或涨跌幅，请检查字段名与数字是否相邻。')
  }
  const percents = extractPercents(draft)
  if (percents.length && !claims.length && !parsedClaims.changes.length && /(涨跌幅|涨幅|跌幅|涨跌)/.test(draft)) {
    const pctValues = [...quoteMap.values()].map(q => q.pct).filter(Number.isFinite)
    const unmatched = percents.filter(p => !pctValues.some(v => Math.abs(v - p) <= 0.15))
    if (unmatched.length) add(strict ? 'high' : 'low', 'UNVERIFIED_PERCENT', `文本中有 ${unmatched.length} 个百分比无法对应到已校验行情：${unmatched.slice(0, 8).join(', ')}%。`)
  }

  // ── staleness of the stated data date ──────────────────────────────────────
  const firstQuote = [...quoteMap.values()].find(q => q.asOf)
  if (firstQuote?.asOf) {
    const quoteDate = new Date(firstQuote.asOf).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
    for (const date of dates) {
      if (date === quoteDate) continue
      const diffDays = Math.abs(Date.parse(date) - Date.parse(quoteDate)) / 86_400_000
      if (diffDays > 1) {
        add('medium', 'STALE_DATE', `文本日期 ${date} 与行情日期 ${quoteDate} 不一致（相差 ${Math.round(diffDays)} 天），请核对数据时效。`, { stated: date, quoteDate })
        break
      }
    }
  }
  if (!codes.length && draft.trim()) add('medium', 'NO_CODES', '文本未识别到证券代码，无法做逐项数据核验。')
  if (draft && !/(免责|不构成投资建议|风险自担)/.test(draft)) add('low', 'NO_DISCLAIMER', '未包含“不构成投资建议”的风险声明。')
  if (quoteResult.source === 'eastmoney' && quoteResult.degraded) add('low', 'DEGRADED_SOURCE', '行情来自降级备源（东方财富），请核对时效。')
  const blockJournal = recentJournal(30).filter(x => ['committed', 'failed', 'restore_failed'].includes(x.phase))
  if (/板块|block|自选股/i.test(draft) && blockJournal.length === 0) add('low', 'BLOCK_NO_JOURNAL', '文本提到板块操作，但没有近期的板块写入日志。')

  const critical = issues.filter(x => x.level === 'critical').length
  const high = issues.filter(x => x.level === 'high').length
  const medium = issues.filter(x => x.level === 'medium').length
  const low = issues.filter(x => x.level === 'low').length
  const score = Math.max(0, 100 - critical * 40 - high * 22 - medium * 8 - low * 2)
  const verdict = critical || high ? 'fail' : medium ? 'warn' : (low ? 'warn' : 'pass')
  const checked = {
    codes,
    quotes: quoteMap.size,
    valuations: detailMap.size,
    financials: financeMap.size,
    structuredClaims: structured.length,
    facts: parsedClaims.facts.length,
    changes: parsedClaims.changes.length,
    dates,
  }
  const record = evidence.record({
    tool: 'tdx_verify', kind: 'verification', codes,
    source: 'tdx+em', asOf: nowIso(),
    summary: `自检 ${verdict.toUpperCase()}，${issues.length} 个问题，评分 ${score}`,
    payload: { verdict, score, issues: issues.slice(0, 100), checked, evidenceIds },
  })
  evidenceIds.push(record.id)
  return {
    ok: verdict !== 'fail',
    verdict,
    score,
    strict,
    summary: verdict === 'pass'
      ? '通过：未发现与证据冲突的关键项。'
      : verdict === 'warn'
        ? `警告：发现 ${medium + low} 个非致命问题，建议修订后再输出。`
        : `失败：发现 ${critical + high} 个关键问题，禁止直接对外输出。`,
    issues: issues.sort((a, b) => severityRank(b.level) - severityRank(a.level)),
    checked,
    claims: structured,
    evidenceIds: [...new Set(evidenceIds)],
    warnings: [...new Set(warnings)],
    asOf: nowIso(),
  }
}

export const __test = { extractCodes, extractNameMentions, extractDates, extractPercents, extractStatedChanges, extractFactClaims, compareValue, claimValue, claimTolerance, parseClaimValue, resolveFinanceRow }
