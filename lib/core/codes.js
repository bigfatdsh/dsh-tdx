import { BridgeError } from './errors.js'

const INDEX_MARKETS = new Map([
  ['000001', 1], ['000002', 1], ['000003', 1], ['000016', 1], ['000300', 1], ['000688', 1],
  ['000852', 1], ['000905', 1], ['000906', 1], ['000985', 1], ['399001', 0], ['399005', 0],
  ['399006', 0], ['399300', 0], ['399905', 0], ['399101', 0], ['399106', 0], ['399107', 0],
  ['399108', 0], ['399903', 0], ['932000', 1], ['899050', 2], ['999999', 1],
])

export function cleanCode (input) {
  if (input === null || input === undefined) return null
  let s = String(input).trim().toUpperCase().replaceAll(' ', '')
  s = s.replace(/^(SH|SZ|BJ)[.:_-]?/, '')
  s = s.replace(/[.](SH|SZ|BJ)$/, '')
  s = s.replace(/^(0|1|2)[.]/, '')
  // A 7-digit TDX code is `market + 6 digits`; bare 7-digit input used to be
  // silently truncated to its first six digits.
  const digits = s.replace(/\D/g, '')
  if (digits.length === 7) {
    const market = Number(digits[0])
    const rest = digits.slice(1)
    return marketOf(rest) === market ? rest : null
  }
  if (digits.length !== 6) return null
  return digits
}

export function marketOf (code, hint) {
  if (hint === 0 || hint === 1 || hint === 2) return hint
  if (typeof hint === 'string') {
    const h = hint.toUpperCase()
    if (h === 'SH' || h === 'SSE') return 1
    if (h === 'SZ' || h === 'SZSE') return 0
    if (h === 'BJ' || h === 'BSE') return 2
  }
  if (!code) return null
  // Unambiguous exchange-specific codes first. `000300` (CSI 300) is published
  // by Shanghai and has no Shenzhen stock counterpart; 999999 is a TDX alias for
  // the Shanghai composite.
  if (code === '000300' || code === '999999') return 1
  // 932000 (CSI 2000) is a Shanghai index despite the 9 prefix.
  if (code === '932000') return 1
  if (code.startsWith('920') || code.startsWith('921')) return 2
  if (code.startsWith('4') || code.startsWith('8')) return 2
  // Convertible bonds live on both exchanges and start with "1" like Shenzhen
  // stocks, so they need their own prefixes before the generic fallback.
  if (/^11[0138]\d{3}$/.test(code)) return 1
  if (/^12[3-8]\d{3}$/.test(code)) return 0
  if (code.startsWith('900')) return 1
  if (code.startsWith('200')) return 0
  if (code.startsWith('5') || code.startsWith('6')) return 1
  if (code.startsWith('0') || code.startsWith('1') || code.startsWith('2') || code.startsWith('3')) return 0
  return null
}

export function marketLabel (market) {
  return market === 1 ? '沪' : market === 0 ? '深' : market === 2 ? '京' : '?'
}

export function marketName (market) {
  return market === 1 ? '上海' : market === 0 ? '深圳' : market === 2 ? '北京' : '未知'
}

export function parseSymbol (input, hint) {
  const raw = String(input ?? '').trim().toUpperCase()
  let marketHint = hint
  if (/^SH[.:_-]?\d{6}$/.test(raw)) marketHint = 1
  else if (/^SZ[.:_-]?\d{6}$/.test(raw)) marketHint = 0
  else if (/^BJ[.:_-]?\d{6}$/.test(raw)) marketHint = 2
  else if (/^[012][.:]\d{6}$/.test(raw)) marketHint = Number(raw[0])
  else if (/^\d{6}[.](SH|SZ|BJ)$/.test(raw)) marketHint = raw.endsWith('SH') ? 1 : raw.endsWith('SZ') ? 0 : 2
  const code = cleanCode(raw)
  if (!code) {
    throw new BridgeError('INVALID_CODE', `无法识别证券代码：${input}`, { remediation: '使用 6 位代码，例如 600000、000001、920001；指数可写 SH000001。' })
  }
  return { code, market: marketOf(code, marketHint) }
}

export function normalizeSymbols (inputs, { max = 80, skipInvalid = true } = {}) {
  const raw = Array.isArray(inputs) ? inputs : String(inputs ?? '').split(/[\s,，;；]+/)
  const out = []
  const seen = new Set()
  const invalid = []
  for (const item of raw) {
    if (!item) continue
    let parsed
    try {
      parsed = parseSymbol(item)
    } catch (error) {
      // One bad code must not discard the whole batch.
      if (!skipInvalid) throw error
      invalid.push(String(item))
      continue
    }
    const key = `${parsed.market}:${parsed.code}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(parsed)
    if (out.length >= max) break
  }
  if (!out.length) {
    throw new BridgeError('INVALID_CODE', `没有可识别的证券代码：${invalid.join(', ') || inputs}`, {
      remediation: '使用 6 位代码，例如 600000、000001、920001；指数可写 SH000001。',
    })
  }
  return out
}

export function normalizeSymbolsStrict (inputs, options = {}) {
  return normalizeSymbols(inputs, { ...options, skipInvalid: false })
}

/**
 * Index detection is market-scoped: `000688` is the STAR 50 index on Shanghai
 * and 国城矿业 on Shenzhen; `000016` is the SSE 50 index on Shanghai and
 * *ST康佳A on Shenzhen. A market-blind regex misroutes real stocks into the
 * index K-line layout (which shifts the record by 4 bytes) and silently breaks
 * the native path.
 */
export function isIndex (code, market) {
  if (!code) return false
  const known = INDEX_MARKETS.get(code)
  if (known !== undefined) return known === market
  if (market === 1) return /^000\d{3}$/.test(code) || /^932\d{3}$/.test(code)
  if (market === 0) return /^399\d{3}$/.test(code)
  if (market === 2) return /^899\d{3}$/.test(code)
  return false
}

export function boardOf (code, market) {
  if (market === 2) return '北交所'
  if (code.startsWith('688')) return '科创板'
  if (code.startsWith('300') || code.startsWith('301')) return '创业板'
  if (code.startsWith('8') || code.startsWith('4')) return '北交所'
  return '主板'
}

/**
 * TDX board/industry index files (`sh880xxx.day`, `sh881xxx.day`, `999xxx`)
 * live beside real stocks in the lday directories but are not tradeable
 * securities. Treating them as stocks corrupts universe counts and any ranking.
 */
export function isBoardIndex (code) {
  return /^(880|881|999)\d{3}$/.test(String(code ?? ''))
}

/** Strict A-share code test (main board / GEM / STAR / BSE only). */
export function isAShareCode (code, market = marketOf(code)) {
  if (market === 0) return /^(000|001|002|003|300|301)\d{3}$/.test(code)
  if (market === 1) return /^(600|601|603|605|688)\d{3}$/.test(code)
  if (market === 2) return /^(4|8|9)\d{5}$/.test(code)
  return false
}

/** ST / delisting-pending names (`*ST`, `ST`, `退`). */
export function isSTName (name) {
  return typeof name === 'string' && (/^\*?ST/i.test(name) || /退$/.test(name))
}

/**
 * Daily price limit in percent, by board and ST status.
 * - BSE: 30%
 * - GEM (300/301) / STAR (688): 20% (ST included)
 * - Main board: 10%, ST 5%
 */
export function priceLimitPercent (code, market, name = '') {
  const text = String(code ?? '')
  if (market === 2) return 30
  if (/^(300|301|688)/.test(text)) return 20
  return isSTName(name) ? 5 : 10
}

/** A move counts as limit-up/down when it is within 0.3pp of the board limit. */
export function isLimitHit (pct, code, market, name = '', direction = 'up') {
  if (!Number.isFinite(pct)) return false
  const limit = priceLimitPercent(code, market, name)
  return direction === 'up' ? pct >= limit - 0.3 : pct <= -(limit - 0.3)
}

export function assetTypeOf (code, market) {
  if (isIndex(code, market) || isBoardIndex(code)) return 'index'
  if (market === 1 && code.startsWith('204')) return 'repo'
  if (market === 0 && code.startsWith('1318')) return 'repo'
  if (market === 0 && (code.startsWith('15') || code.startsWith('16') || code.startsWith('18'))) return 'fund'
  if (market === 1 && /^(50|51|52|56|58)\d{4}$/.test(code)) return 'fund'
  if (code.startsWith('11') || code.startsWith('12') || code.startsWith('13')) return 'bond'
  if (market === 0 && (code.startsWith('200'))) return 'b-share'
  if (market === 1 && (code.startsWith('900'))) return 'b-share'
  return 'stock'
}

export function tdxBlockCode (code, market) {
  return `${market}${code}`.slice(0, 7)
}

export function parseTdxBlockCode (value) {
  const s = String(value).trim()
  if (!/^[0-2]\d{6}$/.test(s)) return null
  return { market: Number(s[0]), code: s.slice(1), raw: s }
}

export function emSecid (code, market = marketOf(code)) {
  return `${market === 1 ? 1 : 0}.${code}`
}

export function xueqiuSymbol (code, market = marketOf(code)) {
  const prefix = market === 1 ? 'SH' : market === 2 ? 'BJ' : 'SZ'
  return `${prefix}${code}`
}

export function tdxMarketCode (code, market = marketOf(code)) {
  return `${market}${code}`
}

export function isST (name) {
  return /(?:^|\*)?ST|退市|退/i.test(String(name ?? ''))
}

export function codeKey (code, market) {
  return `${market}:${code}`
}

export function formatSymbol (code, market) {
  return `${marketLabel(market)}${code}`
}

export function sortCodes (inputs) {
  return [...inputs].sort((a, b) => `${a.market}:${a.code}`.localeCompare(`${b.market}:${b.code}`))
}
