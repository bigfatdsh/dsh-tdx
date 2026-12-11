/**
 * Claim extraction for `tdx_verify`.
 *
 * Why this module exists: the verifier used to be a pile of per-incident
 * regular expressions (`/([\d.]+)/`, `涨跌幅…%`, a fixed list of compliance
 * words). Every fix added another narrow pattern, so the checker kept failing in
 * both directions — fabricated numbers slipped through (thousands separators,
 * negatives, ranges, full-width ％, "12 月 2 日涨跌幅…") while correct sentences
 * were rejected (同比 percentages, report-period figures, 流通市值, "无风险利率",
 * "不要满仓").
 *
 * The root cause was that nothing modelled *what a number is*: which metric it
 * belongs to, which caliber of that metric, which period it refers to, whether
 * it is negated, and which security it describes. This module does exactly
 * that, once, and returns structured claims. Analysis (in verify.js) then
 * compares each claim against evidence; a claim that cannot be resolved must be
 * reported as unverified, never silently dropped.
 *
 * The field table below is the single source of truth shared by prose
 * extraction and structured `claims[]`: the same field names, the same
 * tolerances and the same period semantics.
 */

// ── field table ─────────────────────────────────────────────────────────────
// `kind` drives the tolerance: prices are compared in yuan with an absolute
// tolerance, ratios / multiples / amounts with a relative one. `source` tells
// verify.js where the evidence lives. Explicitly qualified fields never fall
// back to a neighbour (`营业总收入` is not `营业收入`, `归母净利润` is not
// `净利润`, `PE(TTM)` is not `动态PE`).
//
// `ambiguousWith` marks a bare term that A-share usage applies to two calibers:
// Eastmoney's F10 page shows 营业总收入 as 营业收入 and 归母净利润 as 净利润, while
// the CAS income statement has separate lines for both. Such a field is checked
// against the union of the two calibers (each candidate labelled); the hit is
// recorded, and only a number that matches neither is a mismatch.
export const FIELD_SPECS = {
  price: { label: '现价/收盘价', kind: 'price', source: 'quote' },
  close: { label: '收盘价', kind: 'price', source: 'quote' },
  lastClose: { label: '昨收', kind: 'price', source: 'quote' },
  open: { label: '开盘价', kind: 'price', source: 'quote' },
  high: { label: '最高价', kind: 'price', source: 'quote' },
  low: { label: '最低价', kind: 'price', source: 'quote' },
  indexLevel: { label: '指数点位', kind: 'price', source: 'quote' },
  indexChange: { label: '指数涨跌点数', kind: 'price', source: 'quote' },
  pct: { label: '涨跌幅', kind: 'percent', source: 'quote', cap: 0.1 },
  amount: { label: '成交额', kind: 'money', source: 'quote' },
  volume: { label: '成交量', kind: 'money', source: 'quote' },
  pe: { label: 'PE（未注明口径，按 PE(TTM)）', kind: 'multiple', source: 'detail' },
  peTtm: { label: 'PE(TTM)', kind: 'multiple', source: 'detail' },
  peDynamic: { label: '动态/预测PE', kind: 'multiple', source: 'detail' },
  peStatic: { label: '静态PE', kind: 'multiple', source: 'detail' },
  pb: { label: '市净率', kind: 'multiple', source: 'detail' },
  marketCap: { label: '总市值', kind: 'money', source: 'detail' },
  floatMarketCap: { label: '流通市值', kind: 'money', source: 'detail' },
  turnover: { label: '换手率', kind: 'percent', source: 'detail' },
  dividendYield: { label: '股息率', kind: 'percent', source: 'detail' },
  totalRevenue: { label: '营业总收入', kind: 'money', source: 'finance' },
  revenue: { label: '营业收入', kind: 'money', source: 'finance', ambiguousWith: 'totalRevenue' },
  parentNetProfit: { label: '归母净利润', kind: 'money', source: 'finance' },
  netProfit: { label: '净利润', kind: 'money', source: 'finance', ambiguousWith: 'parentNetProfit' },
  deductedNetProfit: { label: '扣非净利润', kind: 'money', source: 'finance' },
  opProfit: { label: '营业利润', kind: 'money', source: 'finance' },
  totalProfit: { label: '利润总额', kind: 'money', source: 'finance' },
  roe: { label: '净资产收益率', kind: 'percent', source: 'finance' },
  eps: { label: '每股收益', kind: 'share', source: 'finance' },
  bps: { label: '每股净资产', kind: 'share', source: 'finance' },
  opCashPerShare: { label: '每股经营现金流', kind: 'share', source: 'finance' },
  grossMargin: { label: '毛利率', kind: 'percent', source: 'finance' },
  netMargin: { label: '净利率', kind: 'percent', source: 'finance' },
  debtRatio: { label: '资产负债率', kind: 'percent', source: 'finance' },
  assets: { label: '总资产', kind: 'money', source: 'finance' },
  liabilities: { label: '总负债', kind: 'money', source: 'finance' },
  equity: { label: '净资产', kind: 'money', source: 'finance' },
  opCash: { label: '经营现金流净额', kind: 'money', source: 'finance' },
  dividend: { label: '分红方案', kind: 'money', source: 'dividend' },
  targetPrice: { label: '目标价', kind: 'price', source: 'none' },
  reportDate: { label: '报告期', kind: 'date', source: 'finance' },
}
export const CLAIM_FIELDS = Object.freeze(Object.keys(FIELD_SPECS))
export const MONEY_FIELDS = new Set(CLAIM_FIELDS.filter(field => FIELD_SPECS[field].kind === 'money'))

/** Absolute tolerance for prices / index levels, in yuan (or points). */
export const PRICE_ABS_TOLERANCE = 0.01
/** Relative tolerance for ratios, multiples and amounts. */
export const REL_TOLERANCE = 0.01

// Ordered: the first rule that ends at the same offset wins, so the specific
// caliber (`流通市值`, `归母净利润`, `PE(TTM)`) is listed before the plain one.
const METRIC_RULES = [
  { field: 'floatMarketCap', re: /流通市值|流通股本市值/ },
  { field: 'marketCap', re: /总市值|总股本市值|市值/ },
  { field: 'peTtm', re: /(?:PE|市盈率)\s*[（(]\s*(?:TTM|滚动)\s*[)）]/ },
  { field: 'peStatic', re: /(?:PE|市盈率)\s*[（(]\s*(?:静态|静)\s*[)）]|静态\s*(?:PE|市盈率)/ },
  { field: 'peDynamic', re: /(?:PE|市盈率)\s*[（(]\s*(?:动态|动|预测|前瞻)\s*[)）]|(?:动态|预测|前瞻)\s*(?:PE|市盈率)/ },
  { field: 'pe', re: /(?:PE|市盈率)/ },
  { field: 'pb', re: /市净率|PB/ },
  { field: 'totalRevenue', re: /营业总收入/ },
  { field: 'revenue', re: /营业收入|主营业务收入|营收/ },
  { field: 'deductedNetProfit', re: /扣非归母净利润|扣非净利润|扣非净利/ },
  { field: 'parentNetProfit', re: /归属于母公司(?:股东|所有者)的净利润|归母净利润|归母净利/ },
  { field: 'netProfit', re: /净利润|净利/ },
  { field: 'opProfit', re: /营业利润/ },
  { field: 'totalProfit', re: /利润总额/ },
  { field: 'roe', re: /净资产收益率|ROE/ },
  { field: 'eps', re: /每股收益|EPS/ },
  { field: 'bps', re: /每股净资产|BPS|每股账面价值/ },
  { field: 'opCashPerShare', re: /每股(?:经营|经营性)现金流(?:净额)?/ },
  { field: 'grossMargin', re: /销售毛利率|毛利率/ },
  { field: 'netMargin', re: /销售净利率|净利率/ },
  { field: 'debtRatio', re: /资产负债率/ },
  { field: 'assets', re: /总资产|资产总额/ },
  { field: 'liabilities', re: /总负债|负债总额/ },
  { field: 'equity', re: /归母净资产|净资产|股东权益|所有者权益/ },
  { field: 'opCash', re: /经营活动(?:产生的)?现金流量净额|经营现金流净额|经营性现金流净额|经营现金流|经营性现金流/ },
  { field: 'turnover', re: /换手率|换手/ },
  { field: 'dividendYield', re: /股息率|股息收益率|分红率/ },
  { field: 'amount', re: /成交额|成交金额|成交总额/ },
  { field: 'volume', re: /成交量/ },
  { field: 'targetPrice', re: /目标价|目标位/ },
  { field: 'lastClose', re: /昨收|昨日收盘价?|前收盘价?|前收/ },
  { field: 'open', re: /开盘价|今开|开盘/ },
  { field: 'high', re: /最高价|盘中最高/ },
  { field: 'low', re: /最低价|盘中最低/ },
  { field: 'indexLevel', re: /指数点位|点位/ },
  // No bare `报`: it matches the 报 of 三季报/年报/中报 and turned security codes
  // into prices.
  { field: 'price', re: /现价|收盘价|收盘|最新价|股价|报收|收于|收报|成交价/ },
]

// Phrases that appear in "名词（数字）" position but are not security names —
// `定增（123456）`, `公告（202506）`, `白酒龙头（600519）` etc.
const NON_SECURITY_NAME_RE = /(龙头|板块|概念|行业|产业|指数|主题|基金|转债|定增|增发|配股|融资|公告|年报|中报|季报|回购|分红|解禁|增持|减持|质押|激励|发行|申购|中签|询价|中标|合同|订单|策略|组合|仓位|估值|目标价)/

const PRICE_CHANGE_WORDS = /(涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨停|跌停|走高|走低)/
const GROWTH_WORDS = /(增长|增加|下降|下滑|减少|回落|提升|增幅|增速|减亏|扭亏|收窄|扩大)/
const GROWTH_DECLINE = /下降|下滑|减少|回落|减亏|收窄|走低|转亏/
const YOY_WORDS = /(同比|环比)/
const ENUM_WORDS = /(?:分别|依次|各自)(?:为|是|达|约)?|各为/
// A bare calendar year is NOT a return window: "2026年涨跌幅 +5%" is a daily
// change that must be checked, not a range that may be skipped.
const PERIOD_WINDOW = /(年初至今|区间|累计|本周|本月|上周|上月|今年|去年|年内|近\s*\d+\s*(?:个)?(?:交易日|日|天|周|月|年)|过去\s*\d+\s*(?:个)?(?:交易日|日|天|周|月|年)|\d+\s*(?:个)?(?:交易日|日|天|周|月))/
const REPORT_KIND_SOURCE = '前三季度|前三季|第三季度|三季度|三季报|上半年|半年报|中报|第一季度|一季度|一季报|首季|年报|年度|全年|Q[1-4]|单季'
export const REPORT_KIND_MMDD = {
  一季度: '03-31', 一季报: '03-31', 第一季度: '03-31', 首季: '03-31', Q1: '03-31',
  上半年: '06-30', 半年报: '06-30', 中报: '06-30', Q2: '06-30',
  前三季度: '09-30', 前三季: '09-30', 第三季度: '09-30', 三季度: '09-30', 三季报: '09-30', Q3: '09-30',
  年报: '12-31', 年度: '12-31', 全年: '12-31', Q4: '12-31',
  单季: null,
}
const DATE_BEFORE_RE = /(?:(?:20\d{2})\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日\s*$/
const ISO_BEFORE_RE = /(20\d{2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})\s*$/

const COMPLIANCE_RULES = [
  { re: /保证(?:收益|上涨|盈利|翻倍)/, level: 'critical' },
  { re: /稳(?:赚|赢|收益)|稳赚不赔/, level: 'critical' },
  { re: /必(?:涨|跌|翻倍|然上涨|然下跌|然上攻)/, level: 'critical' },
  { re: /(?:一定|确定性?)\s*(?:会)?\s*(?:上涨|下跌|翻倍)/, level: 'critical' },
  { re: /(?:必|将)?\s*(?:翻倍|暴涨|大涨)/, level: 'high' },
  { re: /包赚/, level: 'critical' },
  { re: /100%[^。\n]{0,8}(?:上涨|收益|盈利)/, level: 'critical' },
  { re: /锁(?:定)?收益/, level: 'critical' },
  { re: /(?:满仓|全仓|梭哈)/, level: 'high' },
  { re: /零风险/, level: 'high' },
  { re: /无风险/, level: 'medium', allow: /无风险(?:利率|收益率)/ },
]

const NEGATION = /(?:不|无|没有|勿|别|切勿|避免|严禁|不能|无法|不会|不要|不建议|不承诺|不敢|难以|并非)\s*$/

const CLAUSE_BREAKS = ['，', '。', '；', ';', '\n', '、']
const SENTENCE_BREAKS = '。！？!?；;\n'

/** Split into sentences while keeping offsets. */
export function sentenceAt (text, index) {
  const source = String(text ?? '')
  let start = 0
  for (let i = index - 1; i >= 0; i--) {
    if (SENTENCE_BREAKS.includes(source[i])) { start = i + 1; break }
  }
  let end = source.length
  for (let i = index; i < source.length; i++) {
    if (SENTENCE_BREAKS.includes(source[i])) { end = i; break }
  }
  return { start, end, text: source.slice(start, end) }
}

const NUMBER_RE = /[+-]?\d[\d,]*(?:\.\d+)?/g
const UNIT_SCALE = { 万亿: 1e12, 亿: 1e8, 万: 1e4, 千: 1e3 }
const UNIT_PAREN_RE = /[（(]\s*(?:万亿元|亿元|万元|万亿|亿|万|元|%|％|倍|点|股|手|人民币)\s*[)）]/g

function parseNumber (raw) {
  const n = Number(String(raw).replaceAll(',', ''))
  return Number.isFinite(n) ? n : null
}

/** Decimal places written in a number, used for the rounding floor. */
export function decimalsOf (raw) {
  const m = /\.(\d+)/.exec(String(raw ?? ''))
  return m ? m[1].length : 0
}

/** Half a unit of the last written decimal place: a correctly rounded number never exceeds it. */
export function halfUlp (decimals) {
  return 0.5 * 10 ** -Math.max(0, Number(decimals) || 0)
}

/**
 * Absolute tolerance for one stated value. Prices use yuan; everything else
 * uses a relative tolerance on the stated value, never below the rounding
 * floor of the written precision.
 */
export function toleranceFor (field, stated, { decimals = 2, scale = 1, explicit = null } = {}) {
  const spec = FIELD_SPECS[field] ?? { kind: 'money' }
  if (explicit !== null && Number.isFinite(explicit)) return Math.abs(explicit)
  const floor = halfUlp(decimals) * scale
  if (spec.kind === 'price') return Math.max(PRICE_ABS_TOLERANCE, floor)
  const base = Math.max((spec.rel ?? REL_TOLERANCE) * Math.abs(stated), floor)
  return spec.cap ? Math.max(Math.min(base, spec.cap), floor) : base
}

/** True when the claim's value (after unit scaling) matches `actual`. */
export function factMatches (fact, actual, { abs = null } = {}) {
  if (!Number.isFinite(actual)) return false
  const scale = fact.scale ?? 1
  const stated = fact.range
    ? [fact.value * scale, fact.high * scale]
    : [fact.value * scale]
  const low = Math.min(...stated)
  const high = Math.max(...stated)
  const tolerance = toleranceFor(fact.field, low, { decimals: fact.decimals ?? 2, scale, explicit: abs })
  if (fact.qualifier === 'above') return actual >= low - tolerance
  if (fact.qualifier === 'below') return actual <= low + tolerance
  if (fact.range) return actual >= low - tolerance && actual <= high + tolerance
  return Math.abs(actual - low) <= tolerance
}

/** True when a stated percentage matches `actual` within the graded tolerance. */
export function pctMatches (stated, actual, { decimals = 2, cap = null } = {}) {
  if (!Number.isFinite(actual)) return false
  const floor = halfUlp(decimals)
  const base = Math.max(REL_TOLERANCE * Math.abs(stated), floor)
  const tolerance = cap ? Math.max(Math.min(base, cap), floor) : base
  return Math.abs(actual - stated) <= tolerance
}

function blockedBetween (between, allowDigits) {
  const stripped = between.replace(UNIT_PAREN_RE, '')
  if (/[，。；;、\n\r|]/.test(stripped)) return true
  if (/[（()）]/.test(stripped)) return true
  return !allowDigits && /\d/.test(stripped)
}

/** Metric keyword governing `index` (searched backwards, nearest wins). */
function metricBefore (text, index, { maxBack = 26, allowDigits = false } = {}) {
  const from = Math.max(0, index - maxBack)
  const window = text.slice(from, index)
  let best = null
  for (const rule of METRIC_RULES) {
    const re = new RegExp(rule.re.source, 'g')
    let match
    while ((match = re.exec(window)) !== null) {
      const end = from + match.index + match[0].length
      // Nothing but spaces/punctuation may sit between the metric word and the
      // number; another number, a line break, a table pipe or a bracket means
      // this token is not ours.
      if (blockedBetween(text.slice(end, index), allowDigits)) continue
      if (!best || end > best.end) best = { field: rule.field, end, word: match[0] }
    }
  }
  return best
}

/** Nearest metric word before `index` in the same sentence (ignores punctuation). */
function metricBeforeLoose (text, index, maxBack = 60) {
  const sentence = sentenceAt(text, index)
  const from = Math.max(sentence.start, index - maxBack)
  const window = text.slice(from, index)
  let best = null
  for (const rule of METRIC_RULES) {
    const re = new RegExp(rule.re.source, 'g')
    let match
    while ((match = re.exec(window)) !== null) {
      const end = from + match.index + match[0].length
      if (!best || end > best.end) best = { field: rule.field, end, word: match[0] }
    }
  }
  return best
}

/** First metric word inside a short label such as a table header cell. */
function metricIn (text) {
  const source = String(text ?? '')
  let best = null
  for (const rule of METRIC_RULES) {
    const m = rule.re.exec(source)
    if (m && (!best || m.index < best.index)) best = { field: rule.field, index: m.index, word: m[0] }
  }
  return best
}

function scanReport (region) {
  let reportYear = null
  for (const m of region.matchAll(/(20\d{2})\s*年?/g)) reportYear = Number(m[1])
  let reportKind = null
  for (const m of region.matchAll(new RegExp(`(${REPORT_KIND_SOURCE})`, 'g'))) reportKind = m[1]
  return { reportYear, reportKind, single: /单季/.test(region) }
}

function observedDate (clause) {
  const cn = DATE_BEFORE_RE.exec(clause)
  if (cn) {
    const parts = /(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*$/.exec(cn[0])
    const year = /(20\d{2})\s*年/.exec(cn[0])
    return { year: year ? Number(year[1]) : null, month: Number(parts[1]), day: Number(parts[2]) }
  }
  const iso = ISO_BEFORE_RE.exec(clause)
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) }
  return null
}

/** Period qualifier: report date, yoy, window return, observation date, or current. */
function periodBefore (text, anchor) {
  const sentence = sentenceAt(text, anchor)
  const near = text.slice(Math.max(sentence.start, anchor - 30), anchor)
  // Only the current clause counts: "近5日上涨 3%，今日涨跌幅 +0.29%" must not
  // mark the second (daily) change as a window return.
  const cut = Math.max(...CLAUSE_BREAKS.map(ch => near.lastIndexOf(ch)))
  const clause = near.slice(cut + 1)
  const windowMatch = PERIOD_WINDOW.exec(clause)
  // A full date immediately before the keyword (e.g. "12 月 2 日涨跌幅") is the
  // observation date, not a return window.
  const date = observedDate(clause)
  let report = scanReport(clause)
  if (!report.reportYear && !report.reportKind) report = scanReport(text.slice(sentence.start, anchor))
  return {
    yoy: YOY_WORDS.test(clause),
    reportYear: report.reportYear,
    reportKind: report.reportKind,
    single: report.single,
    window: Boolean(windowMatch) && !date,
    date: Boolean(date),
    observedDate: date,
    // A bare calendar year with no report kind ("2025年涨幅") is neither a
    // window nor an observation date. Comparing it with today's quote would
    // fail a statement that was never about today.
    yearOnly: Boolean(report.reportYear) && !report.reportKind && !date && !windowMatch,
  }
}

/** "约 / 超 / 不足" and friends: what the draft claims about the number. */
function qualifierBefore (text, index) {
  const tail = text.slice(Math.max(0, index - 4), index)
  const negated = /不(?:超过|高于|多于|低于|少于|到)/.test(tail)
  let qualifier = null
  if (/超(?:过)?|高于|多于|突破|逾/.test(tail)) qualifier = 'above'
  else if (/不足|低于|不到|少于|未及/.test(tail)) qualifier = 'below'
  else if (/约|大约|近|左右|上下/.test(tail)) qualifier = 'approx'
  if (!qualifier || qualifier === 'approx') return qualifier
  if (!negated) return qualifier
  return qualifier === 'above' ? 'below' : 'above'
}

function countNumbers (source, from, to) {
  const re = new RegExp(NUMBER_RE.source, 'g')
  let count = 0
  for (const _ of source.slice(from, to).matchAll(re)) count += 1
  return count
}

function lastMatch (re, text) {
  let last = null
  for (const m of text.matchAll(new RegExp(re.source, 'g'))) last = { index: m.index, word: m[0] }
  return last
}

/** Parse the number in a table cell, with its range / unit / percent suffix. */
function parseCellNumber (source, start, end) {
  const cell = source.slice(start, end)
  const m = new RegExp(NUMBER_RE.source).exec(cell)
  if (!m) return null
  const value = parseNumber(m[0])
  if (value === null) return null
  const index = start + m.index
  const after = source.slice(index + m[0].length, end)
  let rangeHigh = null
  const range = /^\s*[-–—~至]\s*([+-]?\d[\d,]*(?:\.\d+)?)/.exec(after)
  if (range) rangeHigh = parseNumber(range[1])
  let rest = range ? after.slice(range[0].length) : after
  const magnitude = /^\s*(万亿|亿|万|千)/.exec(rest)
  if (magnitude) rest = rest.slice(magnitude[0].length)
  const base = /^\s*(手|股|元|点)/.exec(rest)
  if (base) rest = rest.slice(base[0].length)
  const percent = /^\s*[%％]/.test(rest)
  return {
    raw: m[0], value, rangeHigh, index,
    unit: magnitude ? magnitude[1] : null,
    baseUnit: base ? base[1] : null,
    percent,
    decimals: decimalsOf(m[0]),
  }
}

function splitCells (line, offset) {
  const cells = []
  let start = 0
  const trimmed = line.trim()
  const lead = line.indexOf(trimmed)
  start = lead < 0 ? 0 : lead
  const text = line.slice(start)
  const pieces = text.split('|')
  let cursor = 0
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]
    if (i === 0 && piece.trim() === '') { cursor += piece.length + 1; continue }
    if (i === pieces.length - 1 && piece.trim() === '') break
    const inner = piece.trim()
    const at = piece.indexOf(inner)
    cells.push({ text: inner, start: offset + start + cursor + at, end: offset + start + cursor + piece.length })
    cursor += piece.length + 1
  }
  return cells
}

function emptyPeriod (region) {
  const report = scanReport(region)
  return { yoy: false, reportYear: report.reportYear, reportKind: report.reportKind, single: report.single, window: false, date: false, observedDate: null }
}

function columnKind (cell) {
  const text = cell.trim()
  if (!text) return null
  if (/^(?:股票|代码|证券代码|名称|证券|简称|标的)$/.test(text) || /(?:SH|SZ|BJ)?\d{6}/.test(text)) return { type: 'subject' }
  if (PRICE_CHANGE_WORDS.test(text)) return { type: 'change', word: lastMatch(PRICE_CHANGE_WORDS, text)?.word ?? '涨跌幅' }
  const metric = metricIn(text)
  if (metric) return { type: 'fact', field: metric.field, word: metric.word }
  return null
}

function isSeparatorRow (cells) {
  return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/.test(cell.text))
}

function subjectCellText (cells, columns) {
  const byColumn = cells.find((cell, i) => columns[i]?.type === 'subject' && cell.text)
  if (byColumn) return byColumn.text
  const code = cells.find(cell => /(?:SH|SZ|BJ)?\d{6}/.test(cell.text))
  if (code) return code.text
  return null
}

/**
 * Markdown tables: the header names the metric of each column, the row names
 * the security. Without this the generic extractor either skipped every cell
 * (the header is two lines up) or mistook the code cell for a price.
 */
function extractTableClaims (source, facts, changes, ranges) {
  const lines = source.split('\n')
  const offsets = []
  let offset = 0
  for (const line of lines) { offsets.push(offset); offset += line.length + 1 }
  let i = 0
  while (i < lines.length) {
    if (!/^\s*\|/.test(lines[i])) { i += 1; continue }
    let j = i
    while (j < lines.length && /^\s*\|/.test(lines[j])) j += 1
    if (j - i >= 2) {
      const block = lines.slice(i, j).map((line, k) => ({ line, offset: offsets[i + k], cells: splitCells(line, offsets[i + k]) }))
      const header = block[0]
      const columns = header.cells.map(cell => columnKind(cell.text))
      const typed = columns.some(column => column && column.type !== 'subject')
      const dataRows = block.slice(1).filter(row => !isSeparatorRow(row.cells))
      for (const row of dataRows) {
        const sentence = { start: row.offset, end: row.offset + row.line.length, text: row.line }
        const period = emptyPeriod(row.line)
        const subjectHint = subjectCellText(row.cells, columns)
        const emit = (cell, column) => {
          const num = parseCellNumber(source, cell.start, cell.end)
          if (!num) return
          const scale = (num.unit ? UNIT_SCALE[num.unit] : 1) * (num.baseUnit === '手' ? 100 : 1)
          const base = {
            value: num.rangeHigh === null ? num.value : Math.min(num.value, num.rangeHigh),
            high: num.rangeHigh === null ? null : Math.max(num.value, num.rangeHigh),
            range: num.rangeHigh !== null,
            unit: num.unit, baseUnit: num.baseUnit, scale, percent: num.percent,
            raw: num.raw, decimals: num.decimals, index: num.index,
            sentence, period, qualifier: null, enumOrdinal: null,
            subjectHint, origin: 'table', prefix: source.slice(0, num.index),
          }
          if (column.type === 'change') {
            const decline = /跌/.test(column.word) && !/涨/.test(column.word)
            changes.push({
              ...base,
              pct: decline && num.value > 0 && !/^[+-]/.test(num.raw) ? -num.value : num.value,
              keyword: column.word, basis: null, basisInferred: false, metric: null, metricWord: null,
            })
          } else {
            facts.push({ ...base, field: column.field, metricWord: column.word })
          }
        }
        if (typed) {
          row.cells.forEach((cell, c) => { if (columns[c] && columns[c].type !== 'subject') emit(cell, columns[c]) })
          continue
        }
        // Key/value rows: "| 换手率 | 0.24% |" — the metric sits in its own cell.
        for (let c = 0; c < row.cells.length - 1; c++) {
          const label = row.cells[c].text
          const change = lastMatch(PRICE_CHANGE_WORDS, label)
          const metric = metricIn(label)
          if (change) emit(row.cells[c + 1], { type: 'change', word: change.word })
          else if (metric) emit(row.cells[c + 1], { type: 'fact', field: metric.field, word: metric.word })
        }
      }
    }
    ranges.push([offsets[i], offsets[j - 1] + lines[j - 1].length])
    i = j
  }
}

/** `10派23.9元` / `每10股送3股` / `每股派息2.39元` — the plan is per 10 shares. */
function extractDividendClaims (source, facts, ranges) {
  const patterns = [
    { re: /(?:每\s*)?(\d{1,2})\s*股?\s*(派|派息|送|送股|转|转增)\s*([+-]?\d[\d,]*(?:\.\d+)?)\s*(元|股)?/g, kindOf: m => (/送/.test(m[2]) ? 'bonus' : /转/.test(m[2]) ? 'transfer' : 'cash') },
    { re: /每股(?:派息|分红|现金分红|派发)\s*([+-]?\d[\d,]*(?:\.\d+)?)\s*元?/g, kindOf: () => 'cash', perShare: true },
  ]
  for (const pattern of patterns) {
    for (const m of source.matchAll(pattern.re)) {
      const kind = pattern.kindOf(m)
      const raw = pattern.perShare ? m[1] : m[3]
      const value = parseNumber(raw)
      if (value === null) continue
      const base = pattern.perShare ? 1 : Number(m[1])
      const index = m.index + m[0].lastIndexOf(raw)
      const sentence = sentenceAt(source, index)
      facts.push({
        field: 'dividend', dividendKind: kind, perBase: base,
        value, high: null, range: false, unit: null, baseUnit: null, scale: 10 / base,
        percent: false, raw, decimals: decimalsOf(raw), index,
        metricWord: pattern.perShare ? '每股派息' : `${base}${m[2]}`,
        sentence, period: periodBefore(source, index), qualifier: null, enumOrdinal: null,
        subjectHint: null, origin: 'dividend', prefix: source.slice(0, index),
      })
      ranges.push([m.index, m.index + m[0].length])
    }
  }
}

/**
 * Extract structured claims: facts (metric + number), change percentages and
 * compliance phrases. `numbers` counts every numeric literal so callers can
 * detect "the draft had numbers but none were checkable"; `unresolved` lists
 * percentages that looked like claims but could not be tied to a metric.
 */
export function extractClaims (text) {
  const source = String(text ?? '')
  const facts = []
  const changes = []
  const compliance = []
  const unresolved = []
  let numbers = 0

  const ranges = []
  extractTableClaims(source, facts, changes, ranges)
  extractDividendClaims(source, facts, ranges)
  const inRanges = index => ranges.some(([a, b]) => index >= a && index < b)

  const priceChangeBefore = new RegExp(`(?:${PRICE_CHANGE_WORDS.source})[^，。；;、\\n|\\d%％]{0,8}$`)
  const growthBefore = new RegExp(`(?:${GROWTH_WORDS.source})[^，。；;、\\n|\\d%％]{0,8}$`)

  NUMBER_RE.lastIndex = 0
  let match
  let consumedUntil = -1
  let sentenceStart = -1
  while ((match = NUMBER_RE.exec(source)) !== null) {
    if (match.index < consumedUntil) continue
    if (inRanges(match.index)) continue
    const rawNumber = match[0]
    const value = parseNumber(rawNumber)
    if (value === null) continue
    const index = match.index
    const after = source.slice(index + rawNumber.length)
    const sentence = sentenceAt(source, index)
    if (sentence.start !== sentenceStart) sentenceStart = sentence.start

    // Range form: `9999-10000 亿元`, `9999–10000`. The upper bound is part of
    // this claim, not a second one.
    let rangeHigh = null
    const range = /^\s*[-–—~至]\s*([+-]?\d[\d,]*(?:\.\d+)?)/.exec(after)
    if (range) {
      rangeHigh = parseNumber(range[1])
      consumedUntil = index + rawNumber.length + range[0].length
    }

    let rest = range ? after.slice(range[0].length) : after
    const magnitude = /^\s*(万亿|亿|万|千)/.exec(rest)
    if (magnitude) rest = rest.slice(magnitude[0].length)
    const base = /^\s*(手|股|元|点)/.exec(rest)
    if (base) rest = rest.slice(base[0].length)
    const percent = /^\s*[%％]/.test(rest)
    const unit = magnitude ? magnitude[1] : null
    const baseUnit = base ? base[1] : null
    const scale = (magnitude ? UNIT_SCALE[magnitude[1]] : 1) * (baseUnit === '手' ? 100 : 1)
    const decimals = decimalsOf(rawNumber)
    const explicitSign = /^[+-]/.test(rawNumber)
    const inSentence = source.slice(sentence.start, index)

    // "分别为 A 和 B": the i-th number after the marker belongs to the i-th
    // security mentioned in the sentence.
    const marker = lastMatch(ENUM_WORDS, inSentence)
    const markerEnd = marker ? sentence.start + marker.index + marker.word.length : -1
    const ordinal = markerEnd >= 0 ? countNumbers(source, markerEnd, index) : null

    const pushChange = ({ keyword = null, linkStart, inferred = false, metric = null }) => {
      const link = source.slice(linkStart, index)
      const basis = /环比/.test(link) ? 'qoq' : /同比/.test(link) ? 'yoy' : null
      const bound = metric ?? (basis ? metricBeforeLoose(source, linkStart) : null)
      const decline = keyword
        ? (/跌/.test(keyword) && !/涨/.test(keyword)) || GROWTH_DECLINE.test(keyword)
        // "净利润同比下跌 0.25%": the yoy path has no keyword, and the link text
        // carries the direction. Without this the stated +0.25% was compared
        // against an evidence value of -0.25% and failed a correct sentence.
        : (/跌/.test(link) && !/涨/.test(link)) || GROWTH_DECLINE.test(link)
      const period = periodBefore(source, linkStart)
      // 同比/环比 sits between the metric word and the number, i.e. after the
      // anchor the clause scan looks at.
      if (basis) period.yoy = true
      changes.push({
        pct: decline && value > 0 && !explicitSign ? -value : value,
        keyword: keyword ?? (basis === 'qoq' ? '环比' : basis === 'yoy' ? '同比' : ''),
        index, raw: rawNumber, decimals, sentence,
        period,
        basis: basis ?? (inferred ? 'yoy' : null),
        basisInferred: inferred && !basis,
        metric: bound?.field ?? null,
        metricWord: bound?.word ?? null,
        enumOrdinal: ordinal,
        prefix: source.slice(0, index),
      })
    }

    if (percent) {
      // (1) 同比 / 环比 directly before the number — independent of any
      // rise/fall word, and bound to the nearest metric word before it.
      const tail = source.slice(Math.max(0, index - 16), index)
      const yoyDirect = /(同比|环比)([^\d，。；;、\n|]{0,8})$/.exec(tail)
      if (yoyDirect) {
        pushChange({ linkStart: index - yoyDirect[0].length })
        continue
      }
      // (2) A price-change word directly before the number. A metric word in
      // between ("上涨，换手率 0.31%") means the number is that metric's.
      const priceChange = priceChangeBefore.exec(inSentence)
      if (priceChange) {
        const keywordStart = sentence.start + priceChange.index
        const inside = metricBefore(source, index)
        if (!(inside && inside.end > keywordStart)) {
          pushChange({ keyword: priceChange[1], linkStart: keywordStart })
          continue
        }
      }
      // (3) A growth word without 同比/环比: checkable only when a metric
      // governs it; the basis is then assumed to be year-on-year.
      const growth = growthBefore.exec(inSentence)
      if (growth) {
        const keywordStart = sentence.start + growth.index
        const inside = metricBefore(source, index)
        if (!(inside && inside.end > keywordStart)) {
          const bound = metricBeforeLoose(source, keywordStart)
          if (bound && FIELD_SPECS[bound.field]?.source === 'finance') {
            pushChange({ keyword: growth[1], linkStart: keywordStart, inferred: true, metric: bound })
          } else {
            unresolved.push({ raw: rawNumber, index, reason: 'growth-without-metric', sentence })
            numbers += 1
          }
          continue
        }
      }
      // (4) Enumerated values: "涨跌幅分别为 +0.22% 和 -0.08%".
      if (ordinal !== null) {
        const region = source.slice(sentence.start, index)
        const word = lastMatch(PRICE_CHANGE_WORDS, region) ?? lastMatch(GROWTH_WORDS, region)
        const yoyWord = lastMatch(YOY_WORDS, region)
        if (word || yoyWord) {
          pushChange({ keyword: word?.word ?? null, linkStart: word ? sentence.start + word.index : sentence.start + (yoyWord?.index ?? 0) })
          continue
        }
      }
    }

    const metric = ordinal !== null
      ? metricBefore(source, index, { maxBack: Math.min(80, index - sentence.start), allowDigits: true })
      : metricBefore(source, index)
    let field = metric?.field ?? null
    let metricWord = metric?.word ?? null
    let signed = value
    if (!metric && baseUnit === '点') {
      // "上证指数 3664.02 点" is a level; "上证指数上涨 3.74 点" is a change.
      const changeWord = priceChangeBefore.exec(inSentence)
      if (changeWord) {
        field = 'indexChange'
        metricWord = changeWord[1]
        const decline = /跌/.test(changeWord[1]) && !/涨/.test(changeWord[1])
        if (decline && value > 0 && !explicitSign) signed = -value
      } else {
        field = 'indexLevel'
        metricWord = '点'
      }
    }
    // Count only numbers that could be a checkable claim: a bare `600519` is a
    // security code, not a number the verifier should demand evidence for.
    if (percent || unit || baseUnit || metric) numbers += 1
    if (!field) continue
    facts.push({
      field,
      value: rangeHigh === null ? signed : (value <= rangeHigh ? value : rangeHigh),
      high: rangeHigh === null ? null : (value <= rangeHigh ? rangeHigh : value),
      range: rangeHigh !== null,
      unit,
      baseUnit,
      scale,
      percent,
      raw: rawNumber,
      decimals,
      index,
      metricWord,
      sentence,
      period: periodBefore(source, metric?.end ?? index),
      // 同比/环比 between the metric word and the number ("营业收入同比增加 133 亿元")
      // makes the number a year-on-year difference, not the level itself.
      yoyLink: YOY_WORDS.test(source.slice(metric?.end ?? index, index)),
      qualifier: qualifierBefore(source, index),
      enumOrdinal: ordinal,
      subjectHint: null,
      origin: 'prose',
      prefix: source.slice(0, index),
    })
  }

  for (const rule of COMPLIANCE_RULES) {
    const re = new RegExp(rule.re.source, 'g')
    let m
    while ((m = re.exec(source)) !== null) {
      const before = source.slice(Math.max(0, m.index - 6), m.index)
      const sentence = sentenceAt(source, m.index)
      if (NEGATION.test(before)) continue
      if (rule.allow && rule.allow.test(source.slice(m.index, m.index + 12))) continue
      if (rule.allow && rule.allow.test(sentence.text)) continue
      compliance.push({ phrase: m[0].slice(0, 20), index: m.index, level: rule.level, sentence })
    }
  }
  return { facts, changes, compliance, numbers, unresolved }
}

export const NON_SECURITY_NAME = NON_SECURITY_NAME_RE
export const __test = { metricBefore, metricBeforeLoose, periodBefore, parseNumber, MONEY_FIELDS, NON_SECURITY_NAME, metricIn }
