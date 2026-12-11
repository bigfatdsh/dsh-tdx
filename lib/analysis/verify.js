import { BridgeError } from '../core/errors.js'
import { cleanCode, marketOf, assetTypeOf } from '../core/codes.js'
import { evidence, recentJournal, memoryCache } from '../core/state.js'
import { formatMoney, num, round, shanghaiDateKey } from '../core/util.js'
import { httpJson } from '../core/http.js'
import { quotes, finance, stockNameMap, bars } from '../tdx/provider.js'
import { stockDetail } from '../providers/eastmoney.js'
import {
  extractClaims, factMatches, pctMatches, decimalsOf, toleranceFor,
  FIELD_SPECS, CLAIM_FIELDS, MONEY_FIELDS, REPORT_KIND_MMDD, NON_SECURITY_NAME,
} from './claims.js'

const FINANCIAL_WORDS = /营收|营业收入|营业总收入|净利|归母|ROE|毛利率|净利率|现金流|资产负债|每股收益|EPS|净资产|财报|业绩|总资产|总负债|股东权益|营业利润|利润总额/
const VALUATION_WORDS = /PE|PB|市盈率|市净率|市值|换手率|股息率|分红率/
const DIVIDEND_WORDS = /分红|派息|派\s*\d|送股|转增|每\s*10\s*股/
const DIVIDEND_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get'

const DETAIL_FIELDS = new Set(CLAIM_FIELDS.filter(field => FIELD_SPECS[field].source === 'detail'))
const FINANCE_FIELDS = new Set(CLAIM_FIELDS.filter(field => FIELD_SPECS[field].source === 'finance'))
const DIVIDEND_FIELDS = new Set(CLAIM_FIELDS.filter(field => FIELD_SPECS[field].source === 'dividend'))

/**
 * Evidence, per field, in priority order:
 *
 *   quote     price / OHLC / pct / amount / volume / index level and index
 *             point change: native 7709 snapshot (`provider.quotes`) → Eastmoney
 *             fallback snapshot (the provider labels the degradation).
 *   detail    PE(TTM) / dynamic PE / static PE / PB / market cap / turnover /
 *             dividend yield: Eastmoney push2 stock detail → Xueqiu quote fills
 *             only the keys Eastmoney does not carry (dividend yield, forecast
 *             PE); a filled key never overwrites an Eastmoney value.
 *   finance   caliber-specific rows of the Eastmoney statements and performance
 *             tables (`营业总收入` ← performance.TOTAL_OPERATE_INCOME,
 *             `营业收入` ← income.OPERATE_INCOME or the identity below,
 *             `归母净利润` ← performance.PARENT_NETPROFIT,
 *             `净利润` ← income.TOTAL_PROFIT − income.INCOME_TAX).
 *   native    the TDX finance snapshot (`zhuyingshouru` / `jinglirun`) is one
 *             undifferentiated caliber. It can prove that a caliber is missing,
 *             never stand in for 营业收入 / 营业总收入 / 净利润 / 归母净利润.
 *   dividend  Eastmoney RPT_SHAREBONUS_DET plans, all per 10 shares.
 *   bars      a change dated to another trading day ("12 月 2 日涨跌幅") is
 *             checked against that day's close and the previous close; without
 *             that bar the claim is a warning, never a mismatch against today.
 *
 * Caliber rules:
 *   - An explicit qualifier is strict. `营业总收入` is compared only with
 *     TOTAL_OPERATE_INCOME, `归母净利润` only with PARENT_NETPROFIT, `扣非` only
 *     with the deducted figure, `PE(TTM)` / `动态PE` / `静态PE` and
 *     `总市值` / `流通市值` only with their own field. When that caliber is
 *     missing the claim is WARNed (`CALIBER_NO_EVIDENCE`, medium, never
 *     escalated to a failure) with the missing caliber named; a neighbour is
 *     never substituted.
 *   - The bare terms `营业收入 / 营收 / 主营业务收入` and `净利润 / 净利` are
 *     ambiguous: A-share usage applies them to either caliber (Eastmoney's F10
 *     page shows 营业总收入 as 营业收入 and 归母净利润 as 净利润; the CAS income
 *     statement has separate lines). Their candidates are the union of both
 *     calibers, each labelled; the first match passes and is recorded in
 *     `caliberNotes` / `matchedCaliber`, and only a number that matches neither
 *     is a FACT_MISMATCH — whose message lists every candidate with its caliber.
 *     When only one of the two calibers is available it is used as is.
 *   - The same union applies to yoy / qoq / absolute-yoy comparisons of an
 *     ambiguous field: each caliber's series is computed separately.
 *   - `PE` without a qualifier stays PE(TTM) and `市值` stays 总市值: those
 *     conventions are strong enough to be treated as explicit.
 */
const ALT_CALIBER = {
  revenue: 'totalRevenue', totalRevenue: 'revenue',
  netProfit: 'parentNetProfit', parentNetProfit: 'netProfit', deductedNetProfit: 'parentNetProfit',
  pe: 'peDynamic', peTtm: 'peDynamic', peDynamic: 'peTtm', peStatic: 'peTtm',
  marketCap: 'floatMarketCap', floatMarketCap: 'marketCap',
  opCash: 'opCashPerShare', opCashPerShare: 'opCash',
}
const NATIVE_KEYS = { revenue: 'zhuyingshouru', totalRevenue: 'zhuyingshouru', netProfit: 'jinglirun', parentNetProfit: 'jinglirun' }
const YOY_PERF_FIELD = { revenue: 'revenueYoY', totalRevenue: 'revenueYoY', netProfit: 'profitYoY', parentNetProfit: 'profitYoY' }
const FINANCIAL_INDUSTRY = /银行|保险|证券|信托|租赁|期货/

/**
 * Extract security codes with their provenance.
 *
 * A bare 6-digit number in prose is often a revenue figure, an amount, a
 * year-month (`202506`) or an order number — treating every one of them as a
 * stock code made `tdx_verify` fail correct reports. Only prefixed and
 * name-adjacent forms are "contextual"; bare numbers stay candidates but are
 * reported as low-severity when unknown. A display name resolves through the
 * security master (`stockNameMap`); an explicit code outranks a name, and an
 * index alias never overrides an explicit code (`平安银行（000001）` stays the
 * Shenzhen stock even when the draft also says 沪指).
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
const VIA_PRIORITY = { bare: 0, alias: 1, name: 2, pair: 3, label: 3, prefix: 3, claim: 4 }
const MENTION_RANK = { bare: 0, alias: 1, name: 2, explicit: 3 }

/** `202506` is a year-month, not a stock code. */
function isYearMonth (digits) {
  const month = Number(String(digits).slice(4))
  return /^20\d{4}$/.test(String(digits)) && month >= 1 && month <= 12
}

function subjectKey (code, market) {
  return `${market}:${code}`
}

function resolveMarket (code, market) {
  return market === 0 || market === 1 || market === 2 ? market : marketOf(code)
}

/** `name → [{ code, market }]` from a `market:code → name` map, a row list or a plain object. */
function buildNameIndex (source) {
  const byName = new Map()
  const byKey = new Map()
  if (!source) return { byName, byKey }
  const put = (name, code, market) => {
    const label = String(name ?? '').trim()
    const cleaned = cleanCode(code)
    if (label.length < 2 || !cleaned) return
    const resolved = resolveMarket(cleaned, market)
    if (resolved === null) return
    const key = subjectKey(cleaned, resolved)
    if (!byKey.has(key)) byKey.set(key, label)
    const list = byName.get(label) ?? []
    if (!list.some(item => item.key === key)) list.push({ code: cleaned, market: resolved, key })
    byName.set(label, list)
  }
  const split = key => {
    const text = String(key)
    return text.includes(':') ? text.split(':') : [null, text]
  }
  if (source instanceof Map) {
    for (const [key, value] of source) {
      const [market, code] = split(key)
      if (typeof value === 'string') put(value, code, market === null ? undefined : Number(market))
      else put(value?.name, value?.code ?? code, value?.market ?? (market === null ? undefined : Number(market)))
    }
  } else if (Array.isArray(source)) {
    for (const row of source) put(row?.name, row?.code, row?.market)
  } else if (typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) {
      const [market, code] = split(key)
      if (typeof value === 'string') put(value, code, market === null ? undefined : Number(market))
      else put(value?.name, value?.code ?? code, value?.market ?? (market === null ? undefined : Number(market)))
    }
  }
  const rank = entry => {
    const type = assetTypeOf(entry.code, entry.market)
    return type === 'stock' ? 0 : type === 'index' ? 1 : 2
  }
  for (const list of byName.values()) list.sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code))
  return { byName, byKey }
}

const firstCharCache = new WeakMap()

/** Longest-match scan of the draft against every known display name. */
function findNameMentions (text, index) {
  const byName = index?.byName
  if (!byName?.size) return []
  let byFirst = firstCharCache.get(byName)
  if (!byFirst) {
    byFirst = new Map()
    for (const name of byName.keys()) {
      const list = byFirst.get(name[0]) ?? []
      list.push(name)
      byFirst.set(name[0], list)
    }
    for (const list of byFirst.values()) list.sort((a, b) => b.length - a.length)
    firstCharCache.set(byName, byFirst)
  }
  const out = []
  for (let i = 0; i < text.length; i++) {
    const list = byFirst.get(text[i])
    if (!list) continue
    const hit = list.find(name => text.startsWith(name, i))
    if (!hit) continue
    out.push({ name: hit, index: i, len: hit.length, entries: byName.get(hit) })
    i += hit.length - 1
  }
  return out
}

function extractCodes (text, claims = [], nameIndex = null) {
  const found = new Map()
  const add = (code, contextual, market = null, via = 'bare') => {
    if (!code || code === '000000') return
    if (isYearMonth(code)) return
    const resolved = resolveMarket(code, market)
    if (resolved === null) return
    const key = subjectKey(code, resolved)
    const priority = VIA_PRIORITY[via] ?? 0
    const entry = found.get(key)
    if (!entry) {
      found.set(key, { code, market: resolved, contextual: Boolean(contextual), via, priority })
      return
    }
    if (priority > entry.priority) { entry.via = via; entry.priority = priority }
    if (contextual) entry.contextual = true
  }
  for (const claim of claims) {
    const c = cleanCode(claim.code)
    if (c) add(c, true, claim.market ?? null, 'claim')
  }
  const source = String(text ?? '')
  for (const m of source.matchAll(/\b(?:SH|SZ|BJ)[.]?(\d{6})\b/gi)) add(m[1], true, { SH: 1, SZ: 0, BJ: 2 }[m[0].slice(0, 2).toUpperCase()], 'prefix')
  for (const m of source.matchAll(/\b([012])[.](\d{6})\b/g)) add(m[2], true, Number(m[1]), 'prefix')
  for (const m of source.matchAll(/[\u4e00-\u9fa5A-Za-z*]{2,12}\s*[（(]\s*(\d{6})\s*[)）]/g)) {
    // `定增（123456）` is a bond/action annotation, not a security mention.
    if (!['stock', 'index'].includes(assetTypeOf(m[1], marketOf(m[1])))) continue
    add(m[1], true, null, 'pair')
  }
  for (const m of source.matchAll(/(\d{6})\s*[（(]\s*[\u4e00-\u9fa5A-Za-z*]{2,12}\s*[)）]/g)) add(m[1], true, null, 'pair')
  for (const m of source.matchAll(/(?:代码|股票|证券|指数)\s*[：: ]?\s*(\d{6})\b/g)) add(m[1], true, null, 'label')
  for (const alias of INDEX_ALIASES) if (alias.re.test(source)) add(alias.code, true, alias.market, 'alias')
  for (const hit of findNameMentions(source, nameIndex)) {
    const entry = hit.entries[0]
    add(entry.code, true, entry.market, 'name')
  }
  for (const m of source.matchAll(/(?<![\d.])(\d{6})(?![\d.])(?!\s*(?:万|亿|元|%|％|手|股|倍|份))/g)) {
    if (isYearMonth(m[1])) continue
    const before = source[m.index - 1] ?? ''
    const after = source[m.index + m[0].length] ?? ''
    if (/[（(]/.test(before) || /[)）]/.test(after)) continue
    add(m[1], false, null, 'bare')
  }
  return [...found.values()].sort((a, b) => b.priority - a.priority)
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

function extractDates (text, currentYear = new Date().getUTCFullYear()) {
  const out = new Set()
  const source = String(text ?? '')
  const iso = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/g
  let m
  while ((m = iso.exec(source)) !== null) {
    out.add(`${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`)
  }
  const monthDay = /(?<![\d年])(\d{1,2})\s*月\s*(\d{1,2})\s*日/g
  while ((m = monthDay.exec(source)) !== null) {
    const month = String(m[1]).padStart(2, '0')
    if (Number(month) < 1 || Number(month) > 12) continue
    out.add(`${currentYear}-${month}-${String(m[2]).padStart(2, '0')}`)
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
  const spec = FIELD_SPECS[claim.field]
  if (spec?.kind === 'price') return 0.01
  if (['pct', 'change', 'changePct'].includes(claim.field)) return 0.15
  return 0.01
}

/** Latest scalar for a quote / detail field (null when that caliber is absent). */
function scalarFor (field, quote, detail) {
  const pick = value => (Number.isFinite(value) ? value : null)
  const q = key => pick(num(quote?.[key]))
  const d = key => pick(num(detail?.[key]))
  switch (field) {
    case 'price': case 'close': case 'indexLevel': return q('price') ?? d('price')
    case 'indexChange': {
      const price = q('price') ?? d('price')
      const last = q('lastClose') ?? d('lastClose')
      return price !== null && last !== null ? price - last : null
    }
    case 'lastClose': return q('lastClose') ?? d('lastClose')
    case 'open': return q('open') ?? d('open')
    case 'high': return q('high') ?? d('high')
    case 'low': return q('low') ?? d('low')
    case 'pct': return q('pct') ?? d('pct')
    case 'amount': return q('amount') ?? d('amount')
    case 'volume':
      return q('vol')
        ?? (Number.isFinite(quote?.volumeLots) ? quote.volumeLots * 100 : null)
        ?? (Number.isFinite(detail?.volumeLots) ? detail.volumeLots * 100 : null)
    case 'pe': case 'peTtm': return d('peTtm') ?? q('peTtm')
    case 'peDynamic': return d('pe') ?? d('peForecast') ?? q('pe')
    case 'peStatic': return d('peStatic')
    case 'pb': return d('pb') ?? q('pb')
    case 'marketCap': return d('marketCap') ?? q('marketCap')
    case 'floatMarketCap': return d('floatMarketCap') ?? q('floatMarketCap')
    case 'turnover': return q('turnover') ?? d('turnover')
    case 'dividendYield': return d('dividendYield')
    default: return null
  }
}

function performanceRows (financeData) {
  return financeData?.eastmoney?.performance ?? financeData?.performance ?? []
}

function statementRows (financeData, name) {
  return financeData?.eastmoney?.statements?.[name] ?? financeData?.statements?.[name] ?? []
}

function rowDate (row) {
  return String(row?.REPORT_DATE ?? row?.reportDate ?? '').slice(0, 10)
}

function minus (a, b) {
  return a !== null && b !== null ? a - b : null
}

/**
 * 营业收入 for one income-statement row. Eastmoney leaves `OPERATE_INCOME`
 * empty for issuers whose 营业总收入 also carries interest / fee / premium
 * income, so the identity 营业总收入 = 营业收入 + 利息净收入 + 手续费及佣金净收入
 * + 已赚保费 is inverted. Banks and insurers report 营业收入 = 营业总收入.
 */
function operatingRevenue (row) {
  const direct = num(row?.OPERATE_INCOME)
  if (direct !== null) return { value: direct, note: null }
  const total = num(row?.TOTAL_OPERATE_INCOME)
  if (total === null) return { value: null, note: null }
  if (FINANCIAL_INDUSTRY.test(String(row?.INDUSTRY_NAME ?? ''))) return { value: total, note: null }
  const components = (num(row?.INTEREST_NI) ?? 0) + (num(row?.FEE_COMMISSION_NI) ?? 0) + (num(row?.EARNED_PREMIUM) ?? 0)
  return { value: total - components, note: components !== 0 ? '由营业总收入扣除利息净收入等推导' : null }
}

/** Newest-first `{ date, value }` rows of one finance field, in its own caliber. */
function financeSeries (field, financeData) {
  if (!financeData) return []
  const perf = performanceRows(financeData)
  const newest = rows => rows.sort((a, b) => b.date.localeCompare(a.date))
  const fromPerf = key => newest(perf.map(row => ({ date: rowDate(row), value: num(row[key]) })).filter(row => row.date && Number.isFinite(row.value)))
  const fromRows = (rows, read) => newest(rows.map(row => {
    const result = read(row)
    const value = typeof result === 'object' && result !== null ? result.value : result
    return { date: rowDate(row), value, note: typeof result === 'object' && result !== null ? result.note ?? null : null }
  }).filter(row => row.date && Number.isFinite(row.value)))
  switch (field) {
    case 'totalRevenue': return fromPerf('revenue')
    case 'parentNetProfit': return fromPerf('netProfit')
    case 'eps': return fromPerf('eps')
    case 'bps': return fromPerf('bps')
    case 'roe': return fromPerf('roe')
    case 'grossMargin': return fromPerf('grossMargin')
    case 'opCashPerShare': return fromPerf('opCashPerShare')
    case 'revenue': return fromRows(statementRows(financeData, 'income'), operatingRevenue)
    case 'netProfit': return fromRows(statementRows(financeData, 'income'), row => minus(num(row.TOTAL_PROFIT), num(row.INCOME_TAX)))
    case 'opProfit': return fromRows(statementRows(financeData, 'income'), row => num(row.OPERATE_PROFIT))
    case 'totalProfit': return fromRows(statementRows(financeData, 'income'), row => num(row.TOTAL_PROFIT))
    case 'deductedNetProfit': return fromRows(statementRows(financeData, 'income'), row => num(row.DEDUCT_PARENT_NETPROFIT))
    case 'assets': return fromRows(statementRows(financeData, 'balance'), row => num(row.TOTAL_ASSETS))
    case 'liabilities': return fromRows(statementRows(financeData, 'balance'), row => num(row.TOTAL_LIABILITIES))
    case 'equity': return fromRows(statementRows(financeData, 'balance'), row => num(row.TOTAL_EQUITY))
    case 'debtRatio': return fromRows(statementRows(financeData, 'balance'), row => num(row.DEBT_ASSET_RATIO))
    case 'opCash': return fromRows(statementRows(financeData, 'cashflow'), row => num(row.NETCASH_OPERATE))
    default: return []
  }
}

/** Performance rows a period phrase can refer to (latest row when none). */
function resolveFinanceRow (financeData, period) {
  const rows = performanceRows(financeData)
  if (!period || (!period.reportYear && !period.reportKind)) {
    const latest = financeData?.eastmoney?.latest ?? rows[0] ?? null
    return latest ? [latest] : []
  }
  const wantYear = period.reportYear ? String(period.reportYear) : null
  const wantMMDD = period.reportKind ? REPORT_KIND_MMDD[period.reportKind] ?? null : null
  // A year alone ("2025年净利润") leaves every report of that year a candidate;
  // picking the first one silently compared Q3 figures with the annual report.
  return rows.filter(row => {
    const date = rowDate(row)
    if (wantYear && !date.startsWith(wantYear)) return false
    if (wantMMDD && !date.endsWith(wantMMDD)) return false
    return true
  })
}

function previousPeriodDate (date) {
  const year = date.slice(0, 4)
  if (date.endsWith('-06-30')) return `${year}-03-31`
  if (date.endsWith('-09-30')) return `${year}-06-30`
  if (date.endsWith('-12-31')) return `${year}-09-30`
  return null
}

function previousQuarterDate (date) {
  const year = Number(date.slice(0, 4))
  if (date.endsWith('-03-31')) return `${year - 1}-12-31`
  if (date.endsWith('-06-30')) return `${year}-03-31`
  if (date.endsWith('-09-30')) return `${year}-06-30`
  if (date.endsWith('-12-31')) return `${year}-09-30`
  return null
}

function previousYearDate (date) {
  return `${Number(date.slice(0, 4)) - 1}${date.slice(4)}`
}

/** Single-quarter values: cumulative report minus the previous cumulative report. */
function singleQuarterSeries (series, field) {
  const kind = FIELD_SPECS[field]?.kind
  if (kind === 'percent' || kind === 'share') return []
  const out = []
  for (const row of series) {
    const prevDate = previousPeriodDate(row.date)
    const prev = prevDate ? series.find(item => item.date === prevDate) : null
    if (!prev) continue
    out.push({ date: row.date, value: row.value - prev.value, note: row.note ?? null })
  }
  return out
}

function selectRows (series, period, field) {
  // No period phrase means "the latest report"; a year alone ("2025年净利润")
  // keeps every report of that year a candidate.
  if (!period || (!period.reportYear && !period.reportKind && !period.single)) return series.slice(0, 1)
  let rows = series
  if (period?.reportYear) rows = rows.filter(row => row.date.startsWith(String(period.reportYear)))
  if (period?.reportKind) {
    const mmdd = REPORT_KIND_MMDD[period.reportKind]
    if (mmdd) rows = rows.filter(row => row.date.endsWith(mmdd))
  }
  if (period?.single) rows = singleQuarterSeries(series, field).filter(row => rows.some(item => item.date === row.date))
  return rows.filter(row => Number.isFinite(row.value))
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
    const ok = FIELD_SPECS[field]?.kind === 'price'
      ? abs <= tolerance
      : ['pct', 'change', 'changePct'].includes(field) ? abs <= tolerance : rel <= tolerance
    const candidate = { ok, actual: a, expected: e, absDiff: round(abs, 4), relDiff: round(rel * 100, 3), scale }
    if (!best || candidate.relDiff < best.relDiff) best = candidate
    if (ok) return candidate
  }
  return best
}

/**
 * Structured claim against evidence with the field's graded tolerance: absolute
 * yuan for prices, relative for ratios / multiples / amounts, never below the
 * rounding floor of the precision the claim was written in.
 */
function compareStated (field, actual, expected) {
  if (actual === null || actual === undefined) return { ok: false, reason: 'no_value' }
  const parsed = parseClaimValue(expected)
  if (field === 'reportDate') {
    const a = normalizeDateText(actual)
    const e = normalizeDateText(expected)
    return { ok: a !== null && a === e, actual, expected }
  }
  if (parsed.number === null) return { ok: String(actual).slice(0, 10) === String(expected).slice(0, 10), actual, expected }
  const a = num(actual)
  if (a === null) return { ok: false, reason: 'non_numeric', actual, expected }
  const spec = FIELD_SPECS[field] ?? { kind: 'money' }
  const scales = parsed.scale !== null
    ? [parsed.scale]
    : spec.kind === 'money' ? [1, 1e4, 1e8, 1e12] : [1]
  const decimals = decimalsOf(parsed.text)
  let best = null
  for (const scale of scales) {
    const e = parsed.number * scale
    const abs = Math.abs(a - e)
    const rel = e !== 0 ? abs / Math.abs(e) : abs
    const tolerance = toleranceFor(field, e, { decimals, scale })
    const candidate = { ok: abs <= tolerance, actual: a, expected: e, absDiff: round(abs, 4), relDiff: round(rel * 100, 3), scale, tolerance: round(tolerance, 6) }
    if (!best || candidate.relDiff < best.relDiff) best = candidate
    if (candidate.ok) return candidate
  }
  return best
}

/** Latest evidence value of a claim field (kept for tests and simple callers). */
function claimValue (claim, ctx) {
  const { quote = null, detail = null, financeData = null } = ctx ?? {}
  const spec = FIELD_SPECS[claim.field]
  if (spec?.source === 'quote' || spec?.source === 'detail') return scalarFor(claim.field, quote, detail)
  if (claim.field === 'reportDate') return financeData?.eastmoney?.latest?.reportDate ?? performanceRows(financeData)[0]?.reportDate ?? null
  if (spec?.source === 'finance') return financeSeries(claim.field, financeData)[0]?.value ?? null
  return null
}

function severityRank (s) {
  return { critical: 4, high: 3, medium: 2, low: 1 }[s] ?? 0
}

/**
 * Envelope `source` for a successful result: an object of the evidence kinds
 * that really produced data (`{ quote, valuation, finance, dividend, bars }`),
 * or `'none'` when nothing was fetched.
 */
function sourceOf (sources) {
  const entries = Object.entries(sources).filter(([, value]) => Boolean(value))
  return entries.length ? Object.fromEntries(entries) : 'none'
}

function normalizeVerifyArgs (a, b, c) {
  if (a !== null && typeof a === 'object' && !Array.isArray(a)) return { ...a }
  const rest = c !== null && typeof c === 'object' && !Array.isArray(c) ? c : {}
  return { ...rest, draft: typeof a === 'string' ? a : '', claims: Array.isArray(b) ? b : [] }
}

/** Unknown fields and malformed claims are argument errors, not soft warnings. */
function assertClaims (claims) {
  if (!Array.isArray(claims)) throw new BridgeError('INVALID_ARGS', 'claims 必须是数组。', {
    remediation: 'claims 传数组，每项为 { code, field, value }；没有结构化 claim 时可省略该参数。',
  })
  for (const claim of claims) {
    if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
      throw new BridgeError('INVALID_ARGS', 'claims 的每一项必须是 { code, field, value } 对象。', {
        remediation: '每项写成 { "code": "600519", "field": "price", "value": 1485 }。',
      })
    }
    const code = cleanCode(claim.code)
    if (!code) {
      throw new BridgeError('INVALID_ARGS', `claim 缺少有效的 6 位证券代码：${JSON.stringify(claim)}`, {
        remediation: 'code 写成 6 位数字（如 600519）或带市场前缀（如 SH000001）。',
      })
    }
    if (!CLAIM_FIELDS.includes(claim.field)) {
      throw new BridgeError('INVALID_ARGS', `claim 字段不支持：${String(claim.field)}。`, {
        remediation: `可用字段：${CLAIM_FIELDS.join(', ')}。`,
      })
    }
    const numeric = typeof claim.value === 'number' && Number.isFinite(claim.value)
    const textual = typeof claim.value === 'string' && claim.value.trim() !== ''
    if (!numeric && !textual) {
      throw new BridgeError('INVALID_ARGS', `claim ${code} ${claim.field} 的 value 必须是有限数字或非空字符串。`, {
        remediation: 'value 传数字（1485）或带单位的字符串（"1485.00 元"、"44.04亿"）。',
      })
    }
    if (claim.tolerance !== undefined && !(Number.isFinite(claim.tolerance) && claim.tolerance >= 0)) {
      throw new BridgeError('INVALID_ARGS', `claim ${code} ${claim.field} 的 tolerance 必须是非负有限数字。`, {
        remediation: 'tolerance 传非负数字，或省略以使用该字段的默认容差。',
      })
    }
  }
}

/** Injected evidence: array, `code → value` object or `market:code` map, keyed by subject. */
function indexEvidence (source) {
  const out = new Map()
  if (!source) return out
  const put = (code, market, value) => {
    const cleaned = cleanCode(code)
    if (!cleaned || value === null || value === undefined) return
    const resolved = resolveMarket(cleaned, market)
    if (resolved === null) return
    out.set(subjectKey(cleaned, resolved), { ...value, code: cleaned, market: resolved })
  }
  const split = key => {
    const text = String(key)
    return text.includes(':') ? text.split(':') : [null, text]
  }
  if (source instanceof Map) {
    for (const [key, value] of source) {
      const [market, code] = split(key)
      put(code, market === null ? value?.market : Number(market), value)
    }
  } else if (Array.isArray(source)) {
    for (const value of source) put(value?.code, value?.market, value)
  } else if (typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) {
      const [market, code] = split(key)
      put(code, market === null ? value?.market : Number(market), value)
    }
  }
  return out
}

async function fetchDividendPlans (code, { signal } = {}) {
  const cacheKey = `verify:dividend:${code}`
  const hit = memoryCache.get(cacheKey)
  if (hit) return hit
  const url = `${DIVIDEND_URL}?reportName=RPT_SHAREBONUS_DET&columns=ALL&filter=(SECURITY_CODE%3D%22${encodeURIComponent(code)}%22)`
    + '&pageNumber=1&pageSize=8&sortTypes=-1&sortColumns=REPORT_DATE'
  const json = await httpJson(url, { headers: { Referer: 'https://data.eastmoney.com/' }, timeoutMs: 20_000, retries: 1, signal })
  const rows = json?.result?.data
  if (!Array.isArray(rows)) throw new BridgeError('EASTMONEY_DIVIDEND_EMPTY', `东方财富分红方案为空：${code}`)
  const plans = rows.map(row => ({
    reportDate: rowDate(row),
    cashPer10: num(row.PRETAX_BONUS_RMB),
    bonusPer10: num(row.BONUS_RATIO),
    transferPer10: num(row.IT_RATIO),
    profile: row.IMPL_PLAN_PROFILE ?? null,
    progress: row.ASSIGN_PROGRESS ?? null,
    exDate: row.EX_DIVIDEND_DATE ? String(row.EX_DIVIDEND_DATE).slice(0, 10) : null,
  })).filter(plan => plan.reportDate)
  // A cancelled fetch must never leave a result behind.
  if (!signal?.aborted) memoryCache.set(cacheKey, plans, 10 * 60_000)
  return plans
}

function detailLacks (detail, fields) {
  for (const field of fields) {
    if (!DETAIL_FIELDS.has(field)) continue
    if (!Number.isFinite(scalarFor(field, null, detail))) return true
  }
  return false
}

function mergeDetail (current, xq) {
  const merged = { ...current }
  for (const key of ['name', 'price', 'peTtm', 'peForecast', 'pb', 'marketCap', 'floatMarketCap', 'turnover', 'dividendYield', 'eps', 'bps', 'amount']) {
    if (merged[key] === null || merged[key] === undefined || merged[key] === '') {
      const value = xq[key]
      if (value !== null && value !== undefined && value !== '') merged[key] = value
    }
  }
  if (!Number.isFinite(merged.pe) && Number.isFinite(xq.peForecast)) merged.pe = xq.peForecast
  return merged
}

function formatActual (field, value) {
  const spec = FIELD_SPECS[field]
  if (spec?.kind === 'money') return formatMoney(value)
  if (spec?.kind === 'percent') return `${round(value, 2)}%`
  const rounded = round(value, 4)
  return rounded === null ? String(value) : String(rounded)
}

function periodText (period) {
  const text = `${period?.reportYear ?? ''}${period?.reportKind ?? ''}`
  return text || '最新报告期'
}

function observedDateOf (item, currentYear) {
  const date = item.period?.observedDate
  if (!date) return null
  const year = date.year ?? currentYear
  return `${year}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`
}

function quoteDateOf (quote) {
  if (!quote?.asOf) return null
  const parsed = new Date(quote.asOf)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
}

/**
 * Pre-delivery gate. Accepts both `verifyDraft({ draft, claims, strict, … })`
 * (tool layer) and `verifyDraft(draft, claims, { strict, evidence, now })`.
 *
 * `evidence` injects frozen evidence for deterministic tests:
 * `{ quotes, financials, valuations, dividends, nameMap }`. Each kind may be an
 * array, a `code → value` object or a `market:code` Map; anything absent is
 * treated as "no evidence of that kind" (never a network fallback). Injected
 * runs write no evidence records and use `now` as the clock.
 */
export async function verifyDraft (draftOrOptions, maybeClaims, maybeOptions) {
  const options = normalizeVerifyArgs(draftOrOptions, maybeClaims, maybeOptions)
  const {
    draft = '', claims = [], strict = false, config, home, signal, maxCodes = 20,
    evidence: injected = null, now = null,
  } = options
  if (!draft && !claims.length) throw new BridgeError('INVALID_ARGS', '需要 draft 或 claims 才能自检。', {
    remediation: '把要核对的正文原文放进 draft；只有结构化 claim 时可省略 draft。',
  })
  const clock = now ? new Date(now) : new Date()
  if (Number.isNaN(clock.getTime())) throw new BridgeError('INVALID_ARGS', `now 不是合法时间：${String(now)}`, {
    remediation: 'now 传 ISO 时间字符串或 Date；一般不需要传该参数。',
  })
  const today = shanghaiDateKey(clock)
  const currentYear = Number(today.slice(0, 4))
  assertClaims(claims)

  const parsed = extractClaims(draft)
  const names = buildNameIndex(injected ? injected.nameMap : await stockNameMap())
  const extracted = extractCodes(draft, claims, names)
  const subjects = new Map()
  for (const item of extracted.slice(0, maxCodes)) {
    subjects.set(subjectKey(item.code, item.market), { ...item, key: subjectKey(item.code, item.market) })
  }
  const codes = [...new Set([...subjects.values()].map(item => item.code))]
  const issues = []
  const warnings = []
  const add = (level, code, message, detail = null) => issues.push({ level, code, message, ...(detail ? { detail } : {}) })
  const evidenceIds = []
  const quoteMap = new Map()
  const detailMap = new Map()
  const financeMap = new Map()
  const dividendMap = new Map()
  const barMap = new Map()
  let quoteSource = null
  let quoteDegraded = false
  // Envelope `source`: only the evidence kinds that actually produced data.
  const sources = {}
  const detailSources = new Set()
  const barSources = new Set()

  const needed = new Set()
  for (const fact of parsed.facts) needed.add(fact.field)
  for (const claim of claims) needed.add(claim.field)
  const needsDetail = [...needed].some(field => DETAIL_FIELDS.has(field)) || VALUATION_WORDS.test(draft)
  const needsFinance = [...needed].some(field => FINANCE_FIELDS.has(field)) || FINANCIAL_WORDS.test(draft)
  const needsDividend = [...needed].some(field => DIVIDEND_FIELDS.has(field)) || DIVIDEND_WORDS.test(draft)
  const needsBars = parsed.changes.some(change => change.period?.observedDate)
  const sortBars = list => [...list].filter(bar => bar?.date && Number.isFinite(bar.close)).sort((a, b) => String(a.date).localeCompare(String(b.date)))

  if (injected) {
    for (const [key, quote] of indexEvidence(injected.quotes)) quoteMap.set(key, quote)
    for (const [key, value] of indexEvidence(injected.financials)) {
      financeMap.set(key, value?.eastmoney ? value : { ...value, eastmoney: value })
    }
    for (const [key, detail] of indexEvidence(injected.valuations)) detailMap.set(key, detail)
    const plans = injected.dividends
    if (plans instanceof Map || (plans && typeof plans === 'object' && !Array.isArray(plans))) {
      for (const [key, value] of plans instanceof Map ? plans : Object.entries(plans)) {
        const [market, code] = String(key).includes(':') ? String(key).split(':') : [null, String(key)]
        const cleaned = cleanCode(code)
        const resolved = cleaned ? resolveMarket(cleaned, market === null ? undefined : Number(market)) : null
        if (resolved === null) continue
        dividendMap.set(subjectKey(cleaned, resolved), Array.isArray(value) ? value : value?.plans ?? [])
      }
    } else if (Array.isArray(plans)) {
      for (const entry of plans) {
        const cleaned = cleanCode(entry?.code)
        const resolved = cleaned ? resolveMarket(cleaned, entry?.market) : null
        if (resolved === null) continue
        dividendMap.set(subjectKey(cleaned, resolved), Array.isArray(entry?.plans) ? entry.plans : [])
      }
    }
    const barSource = injected.bars
    if (barSource instanceof Map || (barSource && typeof barSource === 'object' && !Array.isArray(barSource))) {
      for (const [key, value] of barSource instanceof Map ? barSource : Object.entries(barSource)) {
        const [market, code] = String(key).includes(':') ? String(key).split(':') : [null, String(key)]
        const cleaned = cleanCode(code)
        const resolved = cleaned ? resolveMarket(cleaned, market === null ? undefined : Number(market)) : null
        if (resolved === null) continue
        barMap.set(subjectKey(cleaned, resolved), sortBars(Array.isArray(value) ? value : value?.bars ?? []))
      }
    }
    quoteDegraded = injected.degraded === true
  } else {
    const symbols = [...subjects.values()].map(item => ({ code: item.code, market: item.market }))
    const quoteResult = symbols.length
      ? await quotes(symbols, { config, home, signal }).catch(error => {
        // A cancelled run has no verdict: never turn it into "no evidence".
        if (signal?.aborted) throw error
        warnings.push(`行情校验失败：${error.message}`)
        return { quotes: [], warnings: [error.message] }
      })
      : { quotes: [], warnings: [] }
    for (const q of quoteResult.quotes ?? []) quoteMap.set(subjectKey(q.code, q.market ?? marketOf(q.code)), q)
    warnings.push(...(quoteResult.warnings ?? []))
    quoteSource = quoteResult.source ?? null
    quoteDegraded = Boolean(quoteResult.degraded)
    if (quoteMap.size) {
      sources.quote = [...new Set([...quoteMap.values()].map(q => q.source).filter(Boolean))].join('+') || quoteSource || 'unknown'
    }
    if (quoteResult.quotes?.length) {
      evidenceIds.push(evidence.record({
        tool: 'tdx_verify', kind: 'quote-batch', codes: quoteResult.quotes.map(q => q.code),
        source: quoteResult.source, asOf: quoteResult.asOf,
        summary: `校验行情快照 ${quoteResult.quotes.length} 只`,
        payload: { quotes: quoteResult.quotes.map(q => ({ code: q.code, name: q.name, price: q.price, pct: q.pct, lastClose: q.lastClose, high: q.high, low: q.low, amount: q.amount, source: q.source })) },
      }).id)
    }

    const scoped = [...subjects.values()]
    // A cancelled run has no verdict: never turn a cancellation into "no evidence".
    const noteFailure = (label, error) => {
      if (signal?.aborted) throw error
      warnings.push(`${label}：${error.message}`)
    }
    if (needsDetail && scoped.length) {
      const targets = scoped.slice(0, 10)
      await Promise.all(targets.map(async subject => {
        try {
          detailMap.set(subject.key, await stockDetail({ code: subject.code, market: subject.market, signal }))
          detailSources.add('eastmoney')
        } catch (error) { noteFailure(`估值校验失败 ${subject.code}`, error) }
      }))
      // Xueqiu fills only what Eastmoney does not carry (dividend yield,
      // forecast PE) — and stands in completely when Eastmoney is down.
      const lacking = targets.filter(subject => detailLacks(detailMap.get(subject.key), needed))
      if (lacking.length) {
        try {
          const { xueqiuQuote } = await import('../providers/xueqiu.js')
          for (const subject of lacking) {
            try {
              const xq = await xueqiuQuote(subject.code, { market: subject.market, signal })
              if (!xq) continue
              detailSources.add('xueqiu')
              const current = detailMap.get(subject.key)
              if (!current) {
                detailMap.set(subject.key, mergeDetail({ code: subject.code, market: subject.market, valuationSource: 'xueqiu' }, xq))
                warnings.push(`${subject.code} 估值快照改用雪球（东财不可用）。`)
              } else {
                detailMap.set(subject.key, mergeDetail(current, xq))
              }
            } catch (error) { noteFailure(`雪球估值校验失败 ${subject.code}`, error) }
          }
        } catch (error) { warnings.push(`雪球估值兜底不可用：${error.message}`) }
      }
      if (detailMap.size) {
        sources.valuation = [...detailSources].join('+') || 'unknown'
        evidenceIds.push(evidence.record({
          tool: 'tdx_verify', kind: 'valuation-batch', codes: [...detailMap.values()].map(d => d.code),
          source: [...new Set([...detailMap.values()].map(d => d.valuationSource ?? 'eastmoney'))].join('+'),
          asOf: clock.toISOString(), summary: `校验估值快照 ${detailMap.size} 只`,
          payload: { rows: [...detailMap.values()].map(d => ({ code: d.code, name: d.name, peTtm: d.peTtm, pb: d.pb, marketCap: d.marketCap, source: d.valuationSource ?? 'eastmoney' })) },
        }).id)
      }
    }

    if (needsFinance && scoped.length) {
      for (const subject of scoped.slice(0, 5)) {
        try {
          const f = await finance({ code: subject.code, market: subject.market }, { config, home, limit: 8, includeStatements: true, signal })
          financeMap.set(subject.key, f)
        } catch (error) { noteFailure(`财务校验失败 ${subject.code}`, error) }
      }
      if (financeMap.size) {
        sources.finance = [...new Set([...financeMap.values()].map(f => f.source).filter(Boolean))].join('+') || 'unknown'
        evidenceIds.push(evidence.record({
          tool: 'tdx_verify', kind: 'finance-batch', codes: [...financeMap.values()].map(f => f.code),
          source: [...financeMap.values()].map(f => f.source).join('+'), asOf: clock.toISOString(),
          summary: `校验财务快照 ${financeMap.size} 只`,
          payload: { rows: [...financeMap.values()].map(f => ({ code: f.code, latest: f.latest, checks: f.checks })) },
        }).id)
      }
    }

    if (needsDividend && scoped.length) {
      for (const subject of scoped.slice(0, 5)) {
        try {
          dividendMap.set(subject.key, await fetchDividendPlans(subject.code, { signal }))
        } catch (error) { noteFailure(`分红校验失败 ${subject.code}`, error) }
      }
      if (dividendMap.size) sources.dividend = 'eastmoney'
    }

    if (needsBars && scoped.length) {
      for (const subject of scoped.slice(0, 5)) {
        try {
          const result = await bars({ code: subject.code, market: subject.market }, { config, home, count: 12, adjust: 'none', signal })
          barMap.set(subject.key, sortBars(result.bars ?? []))
          barSources.add(result.source ?? 'unknown')
        } catch (error) { noteFailure(`日线校验失败 ${subject.code}`, error) }
      }
      if (barMap.size) sources.bars = [...barSources].join('+')
    }
  }

  const quoteOf = subject => quoteMap.get(subject.key) ?? null
  const detailOf = subject => detailMap.get(subject.key) ?? null
  const financeOf = subject => financeMap.get(subject.key) ?? null

  /** Daily change of one subject on `date`, from that day's close and the previous close. */
  function barPctFor (subject, date) {
    const list = barMap.get(subject.key)
    if (!list?.length) return null
    const at = list.findIndex(bar => bar.date === date)
    if (at <= 0) return null
    const previous = list[at - 1]
    if (!(previous.close > 0)) return null
    return (list[at].close / previous.close - 1) * 100
  }

  function missingFinance (field, fin) {
    const alt = ALT_CALIBER[field]
    if (alt && financeSeries(alt, fin).length) return { values: [], missing: 'caliber', alt }
    const nativeKey = NATIVE_KEYS[field]
    if (nativeKey && Number.isFinite(num(fin?.native?.[nativeKey]))) return { values: [], missing: 'caliber', alt: null, native: true }
    return { values: [], missing: 'source' }
  }

  function dividendEvidence (subject, period, fact) {
    const plans = dividendMap.get(subject.key) ?? []
    if (!plans.length) return { values: [], missing: 'source' }
    let rows = plans
    if (period?.reportYear) rows = rows.filter(plan => plan.reportDate.startsWith(String(period.reportYear)))
    if (period?.reportKind) {
      const mmdd = REPORT_KIND_MMDD[period.reportKind]
      if (mmdd) rows = rows.filter(plan => plan.reportDate.endsWith(mmdd))
    }
    if (!rows.length) return { values: [], missing: 'period' }
    const key = fact?.dividendKind === 'bonus' ? 'bonusPer10' : fact?.dividendKind === 'transfer' ? 'transferPer10' : 'cashPer10'
    const values = rows.filter(plan => Number.isFinite(plan[key])).map(plan => ({ value: plan[key], label: plan.reportDate }))
    return values.length ? { values, missing: null } : { values: [], missing: 'source' }
  }

  /**
   * Candidate evidence values of one field for one subject, in its own caliber.
   * `mode` selects the comparison basis: absolute value, year-on-year (ratio or
   * difference) or quarter-on-quarter. A missing caliber is reported, never
   * substituted.
   */
  function fieldEvidence (field, subject, { period = null, mode = 'value', fact = null } = {}) {
    const spec = FIELD_SPECS[field]
    if (spec?.source === 'none') return { values: [], missing: 'unsupported' }
    if (field === 'reportDate') {
      const fin = financeOf(subject)
      const latest = fin?.eastmoney?.latest?.reportDate ?? performanceRows(fin)[0]?.reportDate ?? null
      return latest ? { values: [{ value: latest, label: null }], missing: null } : { values: [], missing: 'source' }
    }
    if (spec?.source === 'quote' || spec?.source === 'detail') {
      const value = scalarFor(field, quoteOf(subject), detailOf(subject))
      if (Number.isFinite(value)) return { values: [{ value, label: null }], missing: null }
      const alt = ALT_CALIBER[field]
      const altValue = alt ? scalarFor(alt, quoteOf(subject), detailOf(subject)) : null
      return { values: [], missing: Number.isFinite(altValue) ? 'caliber' : 'source', alt: Number.isFinite(altValue) ? alt : null }
    }
    if (spec?.source === 'dividend') return dividendEvidence(subject, period, fact)
    const fin = financeOf(subject)
    const series = financeSeries(field, fin)
    if (!series.length) return missingFinance(field, fin)
    if (mode === 'value') {
      const rows = selectRows(series, period, field)
      return rows.length ? { values: rows.map(row => ({ value: row.value, label: row.date, note: row.note ?? null })), missing: null } : { values: [], missing: 'period' }
    }
    if (mode === 'qoq') {
      const singles = singleQuarterSeries(series, field)
      const rows = selectRows(singles, period, field)
      const values = []
      for (const row of rows) {
        const prev = singles.find(item => item.date === previousQuarterDate(row.date))
        if (!prev || prev.value === 0) continue
        values.push({ value: (row.value - prev.value) / Math.abs(prev.value) * 100, label: row.date })
      }
      return values.length ? { values, missing: null } : { values: [], missing: 'period' }
    }
    const rows = selectRows(series, period, field)
    const values = []
    for (const row of rows) {
      const prev = series.find(item => item.date === previousYearDate(row.date))
      if (!prev || prev.value === 0) continue
      values.push(mode === 'yoyAbs'
        ? { value: row.value - prev.value, label: row.date }
        : { value: (row.value - prev.value) / Math.abs(prev.value) * 100, label: row.date })
    }
    return values.length ? { values, missing: null } : { values: [], missing: 'period' }
  }

  /** YoY ratios: the performance table carries them for revenue and profit. */
  function fieldYoy (field, subject, period) {
    const direct = YOY_PERF_FIELD[field]
    if (!direct) return fieldEvidence(field, subject, { period, mode: 'yoy' })
    const fin = financeOf(subject)
    if (!fin) return { values: [], missing: 'source' }
    const rows = resolveFinanceRow(fin, period)
    const values = rows.map(row => ({ value: num(row[direct]), label: rowDate(row), caliber: '业绩表' })).filter(item => Number.isFinite(item.value))
    if (values.length) return { values, missing: null }
    return { values: [], missing: performanceRows(fin).length ? 'period' : 'source' }
  }

  /**
   * Union of a bare term's two calibers, each candidate labelled. Equal values
   * for the same report date collapse into one candidate.
   */
  function mergeCalibers (field, twin, lookup) {
    const own = lookup(field)
    const other = lookup(twin)
    const values = []
    const seen = new Set()
    for (const [key, ev] of [[field, own], [twin, other]]) {
      for (const value of ev.values) {
        const id = `${value.label}|${value.value}`
        if (seen.has(id)) continue
        seen.add(id)
        values.push({ ...value, caliber: value.caliber ?? FIELD_SPECS[key]?.label ?? key })
      }
    }
    if (values.length) return { values, missing: null }
    // Neither caliber has a value. The native snapshot only proves that both
    // are missing; an absent report period is a period problem, not a caliber one.
    if ((own.missing === 'caliber' && own.native) || (other.missing === 'caliber' && other.native)) return { values: [], missing: 'caliber', alt: null, native: true }
    if (own.missing === 'period' || other.missing === 'period') return { values: [], missing: 'period' }
    if (own.missing === 'unsupported' || other.missing === 'unsupported') return { values: [], missing: 'unsupported' }
    return { values: [], missing: 'source' }
  }

  /** Evidence to compare against: one caliber, or both for an ambiguous bare term. */
  function evidenceFor (field, subject, options = {}) {
    const twin = FIELD_SPECS[field]?.ambiguousWith
    if (!twin) return fieldEvidence(field, subject, options)
    return mergeCalibers(field, twin, key => fieldEvidence(key, subject, options))
  }

  function yoyEvidence (field, subject, period) {
    const twin = FIELD_SPECS[field]?.ambiguousWith
    if (!twin) return fieldYoy(field, subject, period)
    return mergeCalibers(field, twin, key => fieldYoy(key, subject, period))
  }

  // ── name / code existence / date sanity ────────────────────────────────────
  const knownNames = new Map(names.byKey)
  for (const [key, q] of quoteMap) if (q.name) knownNames.set(key, q.name)
  for (const [key, d] of detailMap) if (d.name) knownNames.set(key, d.name)
  for (const mention of extractNameMentions(draft)) {
    // Descriptive labels ("白酒龙头（600519）", "定增（123456）") are not names to
    // verify against the security master.
    if (NON_SECURITY_NAME.test(mention.name)) continue
    const actualName = knownNames.get(subjectKey(mention.code, marketOf(mention.code)))
    if (actualName && actualName !== mention.name && !actualName.includes(mention.name) && !mention.name.includes(actualName)) {
      add('high', 'NAME_MISMATCH', `名称与代码不匹配：${mention.name}（${mention.code}），实际为「${actualName}」。`, { expected: actualName, got: mention.name })
    }
  }
  for (const subject of subjects.values()) {
    if (!quoteMap.has(subject.key) && !detailMap.has(subject.key)) {
      add(subject.contextual ? 'high' : 'low', 'UNKNOWN_CODE', `代码 ${subject.code} 未取得有效证券信息（可能停牌/退市，或该数字并非证券代码）。`, { code: subject.code, contextual: subject.contextual })
    }
  }
  const dates = extractDates(draft, currentYear)
  for (const date of dates) {
    if (date > today) add('high', 'FUTURE_DATE', `文本包含未来日期：${date}`)
  }

  // ── attribution ────────────────────────────────────────────────────────────
  const mentions = []
  const pushMention = (code, market, index, len, kind) => {
    const resolved = resolveMarket(code, market)
    if (resolved === null) return
    mentions.push({ key: subjectKey(code, resolved), code, market: resolved, index, len, kind })
  }
  // `名称（代码）`: the code is explicit; the name only disambiguates its market
  // when the security master knows that exact name for that exact code.
  const pairMarket = (rawName, code) => {
    const label = String(rawName ?? '')
    for (let start = 0; start < label.length; start++) {
      const entry = names.byName.get(label.slice(start))
      if (entry?.some(item => item.code === code)) return entry.find(item => item.code === code).market
    }
    return null
  }
  for (const m of draft.matchAll(/\b(?:SH|SZ|BJ)[.]?(\d{6})\b/gi)) {
    pushMention(m[1], { SH: 1, SZ: 0, BJ: 2 }[m[0].slice(0, 2).toUpperCase()], m.index, m[0].length, 'explicit')
  }
  for (const m of draft.matchAll(/\b([012])[.](\d{6})\b/g)) pushMention(m[2], Number(m[1]), m.index, m[0].length, 'explicit')
  for (const m of draft.matchAll(/([\u4e00-\u9fa5A-Za-z*]{2,12})\s*[（(]\s*(\d{6})\s*[)）]/g)) {
    if (!['stock', 'index'].includes(assetTypeOf(m[2], marketOf(m[2])))) continue
    pushMention(m[2], pairMarket(m[1], m[2]), m.index + m[0].indexOf(m[2]), 6, 'explicit')
  }
  for (const m of draft.matchAll(/(\d{6})\s*[（(]\s*[\u4e00-\u9fa5A-Za-z*]{2,12}\s*[)）]/g)) pushMention(m[1], null, m.index, 6, 'explicit')
  for (const m of draft.matchAll(/(?:代码|股票|证券|指数)\s*[：: ]?\s*(\d{6})\b/g)) pushMention(m[1], null, m.index + m[0].indexOf(m[1]), 6, 'explicit')
  for (const alias of INDEX_ALIASES) {
    for (const m of draft.matchAll(new RegExp(alias.re.source, 'g'))) pushMention(alias.code, alias.market, m.index, m[0].length, 'alias')
  }
  for (const m of draft.matchAll(/(?<![\d.])(\d{6})(?![\d.])/g)) {
    if (isYearMonth(m[1])) continue
    const before = draft[m.index - 1] ?? ''
    const after = draft[m.index + m[0].length] ?? ''
    if (/[（(]/.test(before) || /[)）]/.test(after)) continue
    if (!subjects.has(subjectKey(m[1], marketOf(m[1])))) continue
    pushMention(m[1], null, m.index, 6, 'bare')
  }
  for (const hit of findNameMentions(draft, names)) {
    const entry = hit.entries[0]
    pushMention(entry.code, entry.market, hit.index, hit.len, 'name')
  }
  mentions.sort((a, b) => a.index - b.index || (MENTION_RANK[b.kind] ?? 0) - (MENTION_RANK[a.kind] ?? 0))

  /** Distinct subjects mentioned in `[start, end)`, in order of first appearance. */
  const orderedSubjects = (start, end) => {
    const out = []
    for (const m of mentions) {
      if (m.index < start || m.index >= end) continue
      if (!out.some(item => item.key === m.key)) out.push(m)
    }
    return out
  }
  const nearestBefore = (index, from) => {
    let best = null
    for (const m of mentions) {
      if (m.index < from || m.index >= index) continue
      if (!best || m.index > best.index || (m.index === best.index && (MENTION_RANK[m.kind] ?? 0) > (MENTION_RANK[best.kind] ?? 0))) best = m
    }
    return best
  }
  const subjectOf = (code, market) => {
    const resolved = resolveMarket(code, market)
    if (resolved === null) return null
    const key = subjectKey(code, resolved)
    return subjects.get(key) ?? { key, code, market: resolved, contextual: true, inScope: false }
  }
  const resolveHint = hint => {
    const text = String(hint ?? '').trim()
    const prefixed = /^(SH|SZ|BJ)[.:]?(\d{6})$/i.exec(text)
    if (prefixed) return subjectOf(prefixed[2], { SH: 1, SZ: 0, BJ: 2 }[prefixed[1].toUpperCase()])
    if (/^\d{6}$/.test(text)) return subjectOf(text, null)
    const entry = names.byName.get(text)
    if (entry) return subjectOf(entry[0].code, entry[0].market)
    const pair = /([\u4e00-\u9fa5A-Za-z*]{2,12})\s*[（(]\s*(\d{6})\s*[)）]/.exec(text)
    if (pair) return subjectOf(pair[2], pairMarket(pair[1], pair[2]))
    return null
  }
  /** Who a number belongs to: a table cell hint, an enumeration slot, or the nearest mention. */
  const attribute = item => {
    if (item.subjectHint) {
      const subject = resolveHint(item.subjectHint)
      return subject ? { explicit: subject, candidates: [subject] } : { explicit: null, candidates: [] }
    }
    const inSentence = orderedSubjects(item.sentence.start, item.index)
    if (item.enumOrdinal !== null && item.enumOrdinal !== undefined) {
      const slot = inSentence[item.enumOrdinal]
      if (slot) return { explicit: slot, candidates: [slot] }
    }
    const nearest = nearestBefore(item.index, item.sentence.start)
    if (nearest) return { explicit: nearest, candidates: [nearest] }
    return { explicit: null, candidates: [...subjects.values()] }
  }

  const caliberMessage = (field, missing, label) => {
    const twin = FIELD_SPECS[field]?.ambiguousWith
    const what = twin ? `${label}或${FIELD_SPECS[twin]?.label ?? twin}` : label
    if (missing?.native) {
      return `缺少 ${what} 口径的证据：通达信原生财务快照的「营收/净利」是单一口径，无法判定是否等于${what}，未能校验（不跨口径比对）。`
    }
    const alt = missing?.alt ? FIELD_SPECS[missing.alt]?.label ?? missing.alt : null
    return `缺少 ${what} 口径的证据${alt ? `（现有 ${alt}，按口径规则不能跨口径比对）` : ''}，未能校验。`
  }

  // Which caliber an ambiguous bare term was finally matched against.
  const caliberNotes = []

  // ── facts (market cap / PE / PB / revenue / profit / price …) ──────────────
  for (const fact of parsed.facts) {
    const field = fact.field
    const label = FIELD_SPECS[field]?.label ?? field
    const stated = fact.range ? `${fact.value}–${fact.high}` : `${fact.value}`
    const shown = `「${fact.metricWord} ${stated}${fact.unit ?? ''}${fact.percent ? '%' : ''}」`
    const attr = attribute(fact)
    const candidates = attr.candidates.filter(subject => subjects.has(subject.key))
    if (!attr.candidates.length) {
      add('low', 'UNATTRIBUTED_FACT', `文本${shown}没有可归属的证券代码，未能校验。`, { field })
      continue
    }
    if (!candidates.length) {
      add('low', 'CODE_LIMIT', `文本${shown}涉及的证券超过本次校验上限（${maxCodes} 只），未能校验。`, { field })
      continue
    }
    const mode = fact.yoyLink && !fact.percent ? 'yoyAbs' : 'value'
    let matched = null
    let first = null
    let firstSubject = null
    let all = []
    let missing = null
    for (const subject of candidates) {
      const ev = evidenceFor(field, subject, { period: fact.period, mode, fact })
      if (!all.length && ev.values.length) { all = ev.values; firstSubject = subject }
      for (const value of ev.values) {
        if (!first) first = value
        if (factMatches(fact, value.value)) { matched = value; break }
      }
      if (matched) break
      if (ev.missing === 'caliber') missing = ev
      else if (!missing) missing = ev
    }
    if (matched) {
      if (FIELD_SPECS[field]?.ambiguousWith && matched.caliber) {
        caliberNotes.push(`文本${shown}按${matched.caliber}口径核对通过${matched.label ? `（${matched.label}）` : ''}。`)
      }
      continue
    }
    if (!first) {
      if (missing?.missing === 'caliber') {
        // A missing caliber can only be a warning: failing here would punish a
        // number for the evidence's wording, not for being wrong.
        add('medium', 'CALIBER_NO_EVIDENCE', `文本${shown}${caliberMessage(field, missing, label)}`, { field })
      } else if (missing?.missing === 'unsupported') {
        add(strict ? 'high' : 'medium', 'UNSUPPORTED_TARGET', `文本${shown}是预测/目标值，无法用行情或财报证据核对，请标明为预测并给出依据。`, { field })
      } else if (missing?.missing === 'period') {
        add(strict ? 'high' : 'low', 'PERIOD_UNRESOLVED', `文本${shown}的报告期（${periodText(fact.period)}）不在已取得的财报快照中，未能校验。`, { field, period: fact.period })
      } else {
        add(strict ? 'high' : 'medium', 'UNVERIFIED_FACT', `文本${shown}缺少可核对的 ${label} 数据，未能校验。`, { field })
      }
      continue
    }
    const target = attr.explicit?.code ?? nearestBefore(fact.index, 0)?.code ?? firstSubject.code
    // Every candidate with its caliber and report date: for a bare 营业收入 /
    // 净利润 the author must see what both calibers say before rewriting.
    const describe = value => {
      const parts = [value.caliber, value.label, value.note].filter(Boolean)
      return `${formatActual(field, value.value)}${parts.length ? `（${parts.join('，')}）` : ''}`
    }
    add('high', 'FACT_MISMATCH',
      `${target} 的 ${label} 与文本不符：文本${shown}，证据 ${all.map(describe).join('；')}。`,
      { field, code: target, stated: fact.value, unit: fact.unit, actual: first.value, reportDate: first.label ?? null, candidates: all.map(value => ({ value: value.value, caliber: value.caliber ?? null, reportDate: value.label ?? null })) })
  }

  // ── percentage changes ─────────────────────────────────────────────────────
  const pctMismatches = []
  for (const change of parsed.changes) {
    const shown = `「${change.keyword} ${change.raw}%」`
    const attr = attribute(change)
    const candidates = attr.candidates.filter(subject => subjects.has(subject.key))
    if (!candidates.length) {
      add('low', 'UNATTRIBUTED_CHANGE', `文本${shown}没有可归属的证券，未能校验。`)
      continue
    }
    if (change.basis) {
      const basisLabel = change.basis === 'qoq' ? '环比' : '同比'
      if (!change.metric) {
        add(strict ? 'high' : 'low', 'PERIOD_UNRESOLVED', `文本${shown}是${basisLabel}变动，但没有可对应的指标，无法核对。`)
        continue
      }
      const label = FIELD_SPECS[change.metric]?.label ?? change.metric
      let matched = null
      let first = null
      let firstSubject = null
      let all = []
      let missing = null
      const bases = change.basisInferred ? ['yoy', 'qoq'] : [change.basis]
      const seen = []
      for (const basis of bases) {
        for (const subject of candidates) {
          const ev = basis === 'qoq'
            ? evidenceFor(change.metric, subject, { period: change.period, mode: 'qoq' })
            : yoyEvidence(change.metric, subject, change.period)
          if (!all.length && ev.values.length) { all = ev.values; firstSubject = subject }
          for (const value of ev.values) {
            if (!first) first = value
            seen.push({ basis, value: value.value, label: value.label })
            if (pctMatches(change.pct, value.value, { decimals: change.decimals })) { matched = { ...value, basis }; break }
          }
          if (matched) break
          if (ev.missing === 'caliber') missing = ev
          else if (!missing) missing = ev
        }
        if (matched) break
      }
      if (matched) {
        if (FIELD_SPECS[change.metric]?.ambiguousWith && matched.caliber) {
          caliberNotes.push(`文本${shown}按${matched.caliber}口径核对通过（${matched.label}）。`)
        }
        continue
      }
      if (first && change.basisInferred) {
        // "净利润增长 20%" without 同比/环比: the basis was assumed, so a
        // mismatch is a wording problem, not a proven wrong number.
        const show = basis => {
          const hit = seen.find(item => item.basis === basis)
          return hit ? `${round(hit.value, 2)}%` : '无'
        }
        add('medium', 'GROWTH_BASIS_UNRESOLVED',
          `文本${shown}未注明同比/环比：按同比口径证据 ${show('yoy')}，按环比口径证据 ${show('qoq')}，均不符，请注明口径。`,
          { field: change.metric, stated: change.pct })
        continue
      }
      if (first) {
        const describe = value => `${round(value.value, 2)}%（${[value.caliber, value.label].filter(Boolean).join('，')}）`
        add('high', 'FACT_MISMATCH',
          `${firstSubject.code} 的 ${label}${basisLabel}与文本不符：文本 ${change.pct}%，证据 ${all.map(describe).join('；')}。`,
          { field: change.metric, code: firstSubject.code, stated: change.pct, actual: first.value, basis: change.basis, candidates: all.map(value => ({ value: value.value, caliber: value.caliber ?? null, reportDate: value.label ?? null })) })
        continue
      }
      if (missing?.missing === 'caliber') {
        add('medium', 'CALIBER_NO_EVIDENCE', `文本${shown}${caliberMessage(change.metric, missing, label)}`, { field: change.metric })
      } else {
        add(strict ? 'high' : 'low', 'PERIOD_UNRESOLVED', `文本${shown}的${basisLabel}（${periodText(change.period)}）无法用已取得的财报快照核对，未能校验。`, { field: change.metric })
      }
      continue
    }
    if (change.period?.window || (change.period?.reportKind && !change.period?.date)) {
      add(strict ? 'high' : 'low', 'WINDOW_SKIPPED', `文本${shown}是区间涨跌幅，现有证据只有当日涨跌幅，无法核对（未静默通过）。`, { window: true })
      continue
    }
    if (change.period?.yearOnly) {
      // "2025年涨幅 +5%": a past year cannot be checked against today's quote,
      // and even in the current year a bare 涨幅 may mean year-to-date.
      if (change.period.reportYear !== currentYear) {
        add(strict ? 'high' : 'low', 'PERIOD_UNRESOLVED', `文本${shown}限定在 ${change.period.reportYear} 年，现有证据只有当日行情，无法核对（未静默通过）。`, { window: true, year: change.period.reportYear })
        continue
      }
      if (!/涨跌幅/.test(String(change.keyword ?? ''))) {
        add(strict ? 'high' : 'low', 'WINDOW_SKIPPED', `文本${shown}的「${change.period.reportYear}年${change.keyword ?? '涨幅'}」可能是年初至今涨幅，现有证据只有当日涨跌幅，无法核对（未静默通过）。`, { window: true })
        continue
      }
    }
    const observed = observedDateOf(change, currentYear)
    const target = attr.explicit ?? nearestBefore(change.index, 0) ?? candidates[0]
    let matched = false
    let dateMismatch = null
    let noPct = false
    let mismatch = null
    for (const subject of candidates) {
      const quote = quoteOf(subject)
      const quoteDate = quoteDateOf(quote)
      const otherDay = Boolean(observed && quoteDate && observed !== quoteDate)
      let actual = Number.isFinite(quote?.pct) ? quote.pct : null
      if (otherDay) {
        // The change is about another trading day: verify it against that day's
        // close, never against today's snapshot.
        actual = barPctFor(subject, observed)
        if (actual === null) { dateMismatch = { code: subject.code, quoteDate, hasBars: barMap.has(subject.key) }; continue }
      } else if (actual === null) {
        noPct = true
        continue
      }
      if (pctMatches(change.pct, actual, { decimals: change.decimals, cap: FIELD_SPECS.pct.cap })) { matched = true; break }
      if (!mismatch || subject.key === target.key) mismatch = { code: subject.code, stated: change.pct, actual: round(actual, 2), raw: change.raw, date: otherDay ? observed : null }
    }
    if (matched) continue
    if (!mismatch && dateMismatch) {
      add('medium', 'CHANGE_DATE_MISMATCH', `文本${shown}的观察日期 ${observed} 没有可用的日线（${dateMismatch.hasBars ? '该日可能不是交易日' : '未取得该证券日线'}），无法核对。`, { stated: observed, quoteDate: dateMismatch.quoteDate })
      continue
    }
    if (!mismatch) {
      add('low', 'UNVERIFIED_CHANGE', `文本${shown}没有可核对的当日涨跌幅证据${noPct ? '（该证券没有涨跌幅数据，可能停牌）' : ''}，未能校验。`)
      continue
    }
    pctMismatches.push(mismatch)
  }
  // One finding per draft, not per sentence: two wrong changes used to produce
  // two high issues and double the score penalty for a single mistake pattern.
  if (pctMismatches.length) {
    const detail = pctMismatches.map(m => `${m.code} 文本 ${m.stated}% / 实际 ${m.actual}%${m.date ? `（${m.date}）` : ''}`).join('；')
    add('high', 'PCT_MISMATCH', `文本涨跌幅与行情不符：${detail}。`, { mismatches: pctMismatches })
  }

  // ── structured claims ──────────────────────────────────────────────────────
  const structured = []
  for (const claim of claims) {
    const code = cleanCode(claim.code)
    const subject = subjectOf(code, claim.market ?? null)
    const label = FIELD_SPECS[claim.field]?.label ?? claim.field
    if (!subject) {
      add('high', 'BAD_CLAIM', `claim ${code} 无法确定所属市场。`, { code, field: claim.field })
      structured.push({ code, field: claim.field, expected: claim.value, actual: null, ok: false })
      continue
    }
    const ev = evidenceFor(claim.field, subject, { period: null })
    if (!ev.values.length) {
      const caliber = ev.missing === 'caliber'
      add(caliber ? 'medium' : strict ? 'high' : 'medium', caliber ? 'CALIBER_NO_EVIDENCE' : 'NO_EVIDENCE',
        caliber ? `${code} 的 ${label}（claim=${claim.value}）${caliberMessage(claim.field, ev, label)}` : `${code} 的 ${label} 无可用证据（claim=${claim.value}）。`,
        { code, field: claim.field })
      structured.push({ code, field: claim.field, expected: claim.value, actual: null, ok: false })
      continue
    }
    const compare = value => (claim.field === 'reportDate'
      ? compareValue(value, claim.value, 0.02, 'reportDate')
      : claim.tolerance !== undefined
        ? compareValue(value, claim.value, claimTolerance(claim), claim.field)
        : compareStated(claim.field, value, claim.value))
    let hit = null
    let miss = null
    for (const value of ev.values) {
      const cmp = compare(value.value)
      if (cmp.ok) { hit = { value, cmp }; break }
      if (!miss) miss = { value, cmp }
    }
    const chosen = hit ?? miss
    const ambiguous = Boolean(FIELD_SPECS[claim.field]?.ambiguousWith)
    const matchedCaliber = ambiguous && chosen.value.caliber ? chosen.value.caliber : null
    structured.push({
      code, field: claim.field, expected: claim.value, actual: chosen.cmp.actual, ok: chosen.cmp.ok, diff: chosen.cmp,
      ...(matchedCaliber ? { matchedCaliber } : {}),
    })
    if (chosen.cmp.ok) {
      if (matchedCaliber) caliberNotes.push(`${code} ${label} claim=${claim.value} 按${matchedCaliber}口径核对通过。`)
      continue
    }
    const delta = chosen.cmp.relDiff !== undefined ? `相对偏差 ${chosen.cmp.relDiff}%` : (chosen.cmp.absDiff !== undefined ? `绝对偏差 ${chosen.cmp.absDiff}` : String(chosen.cmp.reason ?? '无法比较'))
    const listed = ev.values.map(value => {
      const parts = [value.caliber, value.label].filter(Boolean)
      return `${formatActual(claim.field, compare(value.value).actual)}${parts.length ? `（${parts.join('，')}）` : ''}`
    }).join('；')
    add('high', 'CLAIM_MISMATCH', `${code} ${label} 不符：文本 ${claim.value}，证据 ${listed}（${delta}）。`,
      { ...chosen.cmp, candidates: ev.values.map(value => ({ value: value.value, caliber: value.caliber ?? null, reportDate: value.label ?? null })) })
  }

  // ── compliance wording ─────────────────────────────────────────────────────
  for (const item of parsed.compliance) {
    if (issues.some(issue => issue.code === 'COMPLIANCE_WORDING' && issue.detail?.snippet === item.phrase)) continue
    add(item.level, 'COMPLIANCE_WORDING', `出现「${item.phrase}」这类绝对化/收益保证表述，应改为条件式、概率化表述。`, { snippet: item.phrase })
  }
  // ── coverage: numbers present but nothing checked ──────────────────────────
  const metricWords = /(市值|PE|PB|营收|营业收入|营业总收入|净利|净利润|归母|涨跌幅|涨幅|跌幅|换手率|ROE|现价|收盘|毛利率|EPS|股息率|成交额)/
  if (parsed.numbers > 0 && !parsed.facts.length && !parsed.changes.length && !claims.length && metricWords.test(draft)) {
    add('low', 'NO_CHECKABLE_CLAIMS', '文本包含与指标相关的数字，但没有一个能被识别为可核对的事实或涨跌幅，请检查字段名与数字是否相邻。')
  }
  for (const item of parsed.unresolved) {
    add(strict ? 'high' : 'low', 'PERIOD_UNRESOLVED', `文本「${item.raw}%」是增长率，但没有可对应的指标或口径，无法核对。`)
  }
  const percents = extractPercents(draft)
  if (percents.length && !claims.length && !parsed.changes.length && /(涨跌幅|涨幅|跌幅|涨跌)/.test(draft)) {
    const pctValues = [...quoteMap.values()].map(q => q.pct).filter(Number.isFinite)
    const unmatched = percents.filter(p => !pctValues.some(v => Math.abs(v - p) <= 0.15))
    if (unmatched.length) add(strict ? 'high' : 'low', 'UNVERIFIED_PERCENT', `文本中有 ${unmatched.length} 个百分比无法对应到已校验行情：${unmatched.slice(0, 8).join(', ')}%。`)
  }

  // ── staleness of the stated data date ──────────────────────────────────────
  const firstQuote = [...quoteMap.values()].find(q => q.asOf)
  const quoteDate = quoteDateOf(firstQuote)
  if (quoteDate) {
    for (const date of dates) {
      if (date === quoteDate) continue
      const diffDays = Math.abs(Date.parse(date) - Date.parse(quoteDate)) / 86_400_000
      if (diffDays > 1) {
        add('medium', 'STALE_DATE', `文本日期 ${date} 与行情日期 ${quoteDate} 不一致（相差 ${Math.round(diffDays)} 天），请核对数据时效。`, { stated: date, quoteDate })
        break
      }
    }
  }
  // A draft without any security and without any number (a bare disclaimer)
  // has nothing to attribute.
  if (!codes.length && draft.trim() && /\d/.test(draft)) add('medium', 'NO_CODES', '文本未识别到证券代码或名称，无法做逐项数据核验。')
  if (draft && !/(免责|不构成投资建议|风险自担)/.test(draft)) {
    add(strict ? 'high' : 'low', 'NO_DISCLAIMER', strict ? 'strict 模式：未包含“不构成投资建议”的风险声明，判定为不通过。' : '未包含“不构成投资建议”的风险声明。')
  }
  if (quoteSource === 'eastmoney' && quoteDegraded) add('low', 'DEGRADED_SOURCE', '行情来自降级备源（东方财富），请核对时效。')
  if (injected && injected.degraded === true) add('low', 'DEGRADED_SOURCE', '行情来自降级备源（东方财富），请核对时效。')
  if (!injected && /板块|block|自选股/i.test(draft)) {
    const blockJournal = recentJournal(30).filter(x => ['committed', 'failed', 'restore_failed'].includes(x.phase))
    if (blockJournal.length === 0) add('low', 'BLOCK_NO_JOURNAL', '文本提到板块操作，但没有近期的板块写入日志。')
  }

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
    dividends: dividendMap.size,
    bars: barMap.size,
    structuredClaims: structured.length,
    facts: parsed.facts.length,
    changes: parsed.changes.length,
    dates,
  }
  if (!injected) {
    const record = evidence.record({
      tool: 'tdx_verify', kind: 'verification', codes,
      source: 'tdx+em', asOf: clock.toISOString(),
      summary: `自检 ${verdict.toUpperCase()}，${issues.length} 个问题，评分 ${score}`,
      payload: { verdict, score, issues: issues.slice(0, 100), checked, evidenceIds },
    })
    evidenceIds.push(record.id)
  }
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
    caliberNotes: [...new Set(caliberNotes)],
    // Envelope source: what this run really read. Injected evidence is labelled
    // as such; a run that fetched nothing usable reports 'none'.
    source: injected ? 'injected' : sourceOf(sources),
    evidenceIds: [...new Set(evidenceIds)],
    warnings: [...new Set(warnings)],
    asOf: clock.toISOString(),
  }
}

export const __test = {
  extractCodes, extractNameMentions, extractDates, extractPercents, extractStatedChanges, extractFactClaims,
  compareValue, compareStated, claimValue, claimTolerance, parseClaimValue, resolveFinanceRow, financeSeries,
  buildNameIndex, scalarFor, operatingRevenue, sourceOf,
}
