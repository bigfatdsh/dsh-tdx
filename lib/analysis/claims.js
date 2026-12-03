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
 * belongs to, which period it refers to, whether it is negated, and which
 * security it describes. This module does exactly that, once, and returns
 * structured claims. Analysis (in verify.js) then compares each claim against
 * evidence; a claim that cannot be resolved must be reported as unverified,
 * never silently dropped.
 */

const METRIC_RULES = [
  // Longest/most specific first: `流通市值` must win over `市值`, `归母净利润`
  // over `净利润`, `营业总收入` over `营收`.
  { field: 'floatMarketCap', re: /流通市值|流通股本市值/ },
  { field: 'marketCap', re: /总市值|总股本市值/ },
  { field: 'marketCap', re: /市值/ },
  { field: 'revenue', re: /营业总收入|营业收入|营收/ },
  { field: 'netProfit', re: /归母净利润|归属于母公司股东的净利润|归母净利|净利润|净利/ },
  { field: 'roe', re: /净资产收益率|ROE/ },
  { field: 'peTtm', re: /(?:PE|市盈率)\s*[（(]\s*TTM\s*[)）]/ },
  { field: 'pe', re: /(?:PE|市盈率)/ },
  { field: 'pb', re: /市净率|PB/ },
  { field: 'turnover', re: /换手率/ },
  { field: 'dividendYield', re: /股息率/ },
  { field: 'price', re: /现价|收盘价|收盘|最新价|股价|报收?/ },
]

// Phrases that appear in "名词（数字）" position but are not security names —
// `定增（123456）`, `公告（202506）`, `白酒龙头（600519）` etc.
const NON_SECURITY_NAME_RE = /(龙头|板块|概念|行业|产业|指数|主题|基金|转债|定增|增发|配股|融资|公告|年报|中报|季报|回购|分红|解禁|增持|减持|质押|激励|发行|申购|中签|询价|中标|合同|订单|策略|组合|仓位|估值|目标价)/

const CHANGE_WORDS = /(涨跌幅|涨幅|跌幅|涨跌|上涨|下跌)/
const PERIOD_YOY = /(同比|环比)/
const PERIOD_WINDOW = /(年初至今|区间|累计|近\s*\d+|过去\s*\d+|\d+\s*(?:日|周|月|年))/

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

/** Split into sentences while keeping offsets. */
export function sentenceAt (text, index) {
  const source = String(text ?? '')
  let start = 0
  for (let i = index - 1; i >= 0; i--) {
    if ('。！？!?；;\n'.includes(source[i])) { start = i + 1; break }
  }
  let end = source.length
  for (let i = index; i < source.length; i++) {
    if ('。！？!?；;\n'.includes(source[i])) { end = i; break }
  }
  return { start, end, text: source.slice(start, end) }
}

const NUMBER_RE = /[+-]?\d[\d,]*(?:\.\d+)?/g
const UNIT_SCALE = { 万亿: 1e12, 亿: 1e8, 万: 1e4, 千: 1e3 }
const MONEY_FIELDS = new Set(['marketCap', 'floatMarketCap', 'revenue', 'netProfit'])

function parseNumber (raw) {
  const n = Number(String(raw).replaceAll(',', ''))
  return Number.isFinite(n) ? n : null
}

/** Metric keyword immediately governing `index` (searched backwards). */
function metricBefore (text, index) {
  const from = Math.max(0, index - 26)
  const window = text.slice(from, index)
  let best = null
  for (const rule of METRIC_RULES) {
    const re = new RegExp(rule.re.source, 'g')
    let match
    while ((match = re.exec(window)) !== null) {
      const end = from + match.index + match[0].length
      // Nothing but spaces/punctuation may sit between the metric word and the
      // number; another metric word in between means this token is not ours.
      const between = text.slice(end, index)
      if (/[，。；;、:：]/.test(between)) continue
      if (!best || end > best.end) best = { field: rule.field, end, word: match[0] }
    }
  }
  return best
}

/** Period qualifier: report date, yoy, window return, or current. */
function periodBefore (text, metricEnd, changeWordStart) {
  const anchor = changeWordStart ?? metricEnd
  const from = Math.max(0, anchor - 30)
  const window = text.slice(from, anchor)
  // Only the current clause counts: "近5日上涨 3%，今日涨跌幅 +0.29%" must not
  // mark the second (daily) change as a window return.
  const clauseStart = Math.max(...['，', '。', '；', ';', '\n', '、'].map(ch => window.lastIndexOf(ch)))
  const clause = window.slice(clauseStart + 1)
  const yoy = PERIOD_YOY.exec(clause)
  const report = /(20\d{2})\s*(?:年|年度)?\s*(中报|半年报|三季报|一季报|年报|Q[1-4])?/g
  let reportMatch = null
  let m
  while ((m = report.exec(clause)) !== null) reportMatch = m
  const windowMatch = PERIOD_WINDOW.exec(clause)
  // A full date immediately before the keyword (e.g. "12 月 2 日涨跌幅") is the
  // observation date, not a return window.
  const isDate = /\d{1,2}\s*月\s*\d{1,2}\s*日\s*$/.test(window)
  const periodWindow = Boolean(windowMatch) && !isDate
  return {
    yoy: Boolean(yoy),
    reportYear: reportMatch ? Number(reportMatch[1]) : null,
    reportKind: reportMatch ? (reportMatch[2] ?? null) : null,
    window: periodWindow,
    date: isDate,
  }
}

/**
 * Extract structured claims: facts (metric + number), change percentages and
 * compliance phrases. `numbers` counts every numeric literal so callers can
 * detect "the draft had numbers but none were checkable".
 */
export function extractClaims (text) {
  const source = String(text ?? '')
  const facts = []
  const changes = []
  const compliance = []
  let numbers = 0

  NUMBER_RE.lastIndex = 0
  let match
  let consumedUntil = -1
  while ((match = NUMBER_RE.exec(source)) !== null) {
    if (match.index < consumedUntil) continue
    const rawNumber = match[0]
    const value = parseNumber(rawNumber)
    if (value === null) continue
    const index = match.index
    const after = source.slice(index + rawNumber.length)

    // Range form: `9999-10000 亿元`, `9999–10000`. The upper bound is part of
    // this claim, not a second one.
    let rangeHigh = null
    const range = /^\s*[-–—~至]\s*([+-]?\d[\d,]*(?:\.\d+)?)/.exec(after)
    if (range) {
      rangeHigh = parseNumber(range[1])
      consumedUntil = index + rawNumber.length + range[0].length
    }

    let rest = after
    if (range) rest = rest.slice(range[0].length)
    const unitMatch = /^\s*(万亿|亿|万|千)/.exec(rest)
    const unit = unitMatch ? unitMatch[1] : null
    if (unitMatch) rest = rest.slice(unitMatch[0].length)
    const percentMatch = /^\s*([%％])/.exec(rest)
    const percent = Boolean(percentMatch)
    if (percentMatch) rest = rest.slice(percentMatch[0].length)

    const sentence = sentenceAt(source, index)
    const inSentence = source.slice(sentence.start, index)

    // Percentage changes: the percentage must directly follow its keyword; a
    // metric word, punctuation or another number in between disqualifies it
    // ("上涨，换手率 0.31%" is a turnover rate, not a price change).
    if (percent) {
      const change = /(涨跌幅|涨幅|跌幅|涨跌|上涨|下跌)[^，。；;、\n]{0,8}$/.exec(inSentence)
      if (change) {
        const between = inSentence.slice(change.index + change[0].length)
        const metricInside = /换手率|市盈率|PE|PB|市净率|股息率|ROE/.test(between)
        if (!metricInside) {
          // "下跌 3.2%" states a negative change even without a minus sign;
          // "涨跌幅 -3.2%" already carries its own sign.
          const decline = /跌/.test(change[1]) && !/涨/.test(change[1])
          const signed = decline && value > 0 ? -value : value
          const changeStart = sentence.start + change.index
          const period = periodBefore(source, changeStart, changeStart)
          changes.push({
            pct: signed,
            keyword: change[1],
            index,
            raw: match[0],
            sentence,
            period,
            prefix: source.slice(0, index),
          })
          continue
        }
      }
    }

    const metric = metricBefore(source, index)
    // Count only numbers that could be a checkable claim: a bare `600519` is a
    // security code, not a number the verifier should demand evidence for.
    if (percent || unit || metric) numbers += 1
    if (!metric) continue
    const period = periodBefore(source, metric.end, null)
    facts.push({
      field: metric.field,
      value: rangeHigh === null ? value : (value <= rangeHigh ? value : rangeHigh),
      high: rangeHigh === null ? null : (value <= rangeHigh ? rangeHigh : value),
      range: rangeHigh !== null,
      unit,
      scale: unit ? UNIT_SCALE[unit] ?? 1 : 1,
      percent,
      raw: match[0],
      index,
      metricWord: metric.word,
      sentence,
      period,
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

  return { facts, changes, compliance, numbers }
}

/** True when the claim's value (after unit scaling) matches `actual`. */
export function factMatches (fact, actual, { abs = null, rel = 0.01 } = {}) {
  if (!Number.isFinite(actual)) return false
  const stated = fact.range
    ? [fact.value * fact.scale, fact.high * fact.scale]
    : [fact.value * fact.scale]
  const low = Math.min(...stated)
  const high = Math.max(...stated)
  if (abs !== null) {
    if (fact.range) return actual >= low - abs && actual <= high + abs
    return Math.abs(actual - low) <= abs
  }
  if (fact.range) return actual >= low * (1 - rel) && actual <= high * (1 + rel)
  return Math.abs(actual - low) <= Math.abs(low) * rel
}


export const NON_SECURITY_NAME = NON_SECURITY_NAME_RE
export const __test = { metricBefore, periodBefore, parseNumber, MONEY_FIELDS, NON_SECURITY_NAME }
