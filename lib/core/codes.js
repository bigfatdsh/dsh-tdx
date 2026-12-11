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
  // Only the affixes above are "explained". Whatever is left must be exactly
  // six digits, or the 7-digit TDX form (`market + 6 digits`). Stripping every
  // non-digit used to turn `600519abc` into a real stock instead of a typo.
  if (/^\d{7}$/.test(s)) {
    const market = Number(s[0])
    const rest = s.slice(1)
    return marketOf(rest) === market ? rest : null
  }
  return /^\d{6}$/.test(s) ? s : null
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
  // the Shanghai composite. The other CSI indices in INDEX_MARKETS (1000 / 500 /
  // 800 / all-share) have no Shenzhen stock either, so a bare code must not be
  // routed to Shenzhen and then classified as a stock.
  if (code === '000300' || code === '999999') return 1
  if (code === '000852' || code === '000905' || code === '000906' || code === '000985') return 1
  // 932000 (CSI 2000) is a Shanghai index despite the 9 prefix.
  if (code === '932000') return 1
  if (code.startsWith('920') || code.startsWith('921')) return 2
  // TDX board/sector indices are stored in the Shanghai tree (sh880xxx: 655
  // files, sh881xxx: 467) and 999xxx is the Shanghai alias series. The generic
  // `8`/`4` rule below sent a bare `880001` to Beijing, where nothing answers.
  if (/^88[01]\d{3}$/.test(code)) return 1
  if (/^999\d{3}$/.test(code)) return 1
  if (code.startsWith('4') || code.startsWith('8')) return 2
  // Convertible bonds live on both exchanges and start with "1" like Shenzhen
  // stocks, so they need their own prefixes before the generic fallback.
  if (/^11[0138]\d{3}$/.test(code)) return 1
  if (/^12[3-8]\d{3}$/.test(code)) return 0
  // Shanghai treasury bonds (019xxx) and the GC repo series (201xxx–207xxx)
  // share their first digit with Shenzhen instruments.
  if (/^0[12]\d{4}$/.test(code)) return 1
  if (code.startsWith('900')) return 1
  if (code.startsWith('200')) return 0
  if (/^20[1-7]\d{3}$/.test(code)) return 1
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

/** How a rejected argument is quoted back to the caller. */
function showArg (value) {
  return typeof value === 'string' ? `"${value}"` : String(value)
}

/**
 * Integer argument contract shared by the tools.
 *
 * An out-of-range or non-integer value is rejected with the legal range instead
 * of being clamped: a silent `count: 0 → 250` makes the caller believe a
 * different request was honoured. `undefined`/`null` means "not provided".
 */
export function assertIntArg (name, value, { min, max, unit = '' } = {}) {
  if (value === undefined || value === null) return
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BridgeError('INVALID_ARGS', `${name} 必须是 ${min}–${max} 的整数，收到 ${showArg(value)}。`, {
      remediation: `请传 ${min}–${max} 之间的整数${unit ? `（${unit}）` : ''}；不传则使用工具默认值。`,
    })
  }
}

const HINT_NAMES = { SH: 1, SSE: 1, SZ: 0, SZSE: 0, BJ: 2, BSE: 2 }

/** `undefined`/`null` → no hint; anything that is not a market is an argument error. */
function normalizeMarketHint (hint) {
  if (hint === undefined || hint === null) return null
  if (hint === 0 || hint === 1 || hint === 2) return hint
  if (typeof hint === 'string') {
    const name = hint.trim().toUpperCase()
    if (Object.prototype.hasOwnProperty.call(HINT_NAMES, name)) return HINT_NAMES[name]
  }
  throw new BridgeError('INVALID_ARGS', `market 必须是 0（深）/1（沪）/2（京），收到 ${String(hint)}。`, {
    remediation: '去掉 market 参数即可由代码自动判断；沪市也可写 1 或 SH。',
  })
}

/**
 * Markets that can legitimately host a 6-digit code.
 *
 * One "natural" market is not enough to judge an explicit `market` hint:
 * `000001` is 平安银行 on Shenzhen and the composite index on Shanghai, and TDX
 * board indices (`880xxx`) are stored beside Shanghai stocks but quoted without
 * an exchange prefix.
 */
export function marketsOf (code) {
  const c = String(code ?? '')
  if (!/^\d{6}$/.test(c)) return []
  const natural = marketOf(c)
  if (natural === null) return []
  const markets = new Set([natural])
  // `000xxx` is a Shenzhen stock and a Shanghai index at the same time; the
  // Shanghai-only ones are already special-cased in `marketOf`.
  if (natural === 0 && /^000\d{3}$/.test(c)) markets.add(1)
  if (isBoardIndex(c)) { markets.add(0); markets.add(1); markets.add(2) }
  return [...markets].sort()
}

export function parseSymbol (input, hint) {
  const raw = String(input ?? '').trim().toUpperCase()
  let marketHint = normalizeMarketHint(hint)
  if (/^SH[.:_-]?\d{6}$/.test(raw)) marketHint = 1
  else if (/^SZ[.:_-]?\d{6}$/.test(raw)) marketHint = 0
  else if (/^BJ[.:_-]?\d{6}$/.test(raw)) marketHint = 2
  else if (/^[012][.:]\d{6}$/.test(raw)) marketHint = Number(raw[0])
  else if (/^\d{6}[.](SH|SZ|BJ)$/.test(raw)) marketHint = raw.endsWith('SH') ? 1 : raw.endsWith('SZ') ? 0 : 2
  const code = cleanCode(raw)
  if (!code) {
    throw new BridgeError('INVALID_CODE', `无法识别证券代码：${input}`, { remediation: '使用 6 位代码，例如 600000、000001、920001；指数可写 SH000001。' })
  }
  // A market that cannot host the code is a caller mistake. Without this check
  // every data source simply failed ("所有 K 线源均不可用：600000") and the user
  // never learned that 600000 is not a Shenzhen security. Funds, bonds, repo
  // and B-shares are out of scope anyway: the tools refuse them by asset class,
  // so a guessed market must not turn that into a misleading mismatch.
  const hintedType = marketHint === null ? null : assetTypeOf(code, marketHint)
  if (marketHint !== null && (hintedType === 'stock' || hintedType === 'index') && !marketsOf(code).includes(marketHint)) {
    const natural = marketOf(code)
    throw new BridgeError('INVALID_CODE',
      `市场与代码不匹配：${input} 属于${marketName(natural)}（${prefixedSymbol(code, natural)}），不是${marketName(marketHint)}（market=${marketHint}）。`, {
        remediation: `去掉 market 参数让插件按代码判断，或改用 ${prefixedSymbol(code, natural)} / market=${natural}。`,
        details: { kind: 'market-mismatch', code, market: marketHint, natural },
      })
  }
  return { code, market: marketOf(code, marketHint ?? undefined) }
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

/**
 * Asset class of a 6-digit code.
 *
 * The prefix decides the class; `market` only matters for index detection.
 * The market-scoped version of this function classified `019547` (a Shanghai
 * treasury bond) and a bare `204001` (a Shanghai repo) as stocks whenever the
 * market was guessed from the code, so the scope guard let them through.
 */
export function assetTypeOf (code, market) {
  if (isIndex(code, market) || isBoardIndex(code)) return 'index'
  const c = String(code ?? '')
  // B-shares: Shanghai 900xxx, Shenzhen 200xxx.
  if (/^(900|200)\d{3}$/.test(c)) return 'b-share'
  // Repo: Shanghai GC series 201xxx–207xxx, Shenzhen R series 131xxx.
  if (/^20[1-7]\d{3}$/.test(c) || /^131\d{3}$/.test(c)) return 'repo'
  // Funds / ETFs: Shanghai 5xxxxx (500/501–508/510–518/520/530/551/560–563/588…),
  // Shenzhen 15/16/18xxxx. No A-share stock starts with these prefixes.
  if (/^(5\d{5}|1[568]\d{4})$/.test(c)) return 'fund'
  // Bonds: treasury 01/02 (SH) and 10 (SZ), convertible and corporate bonds
  // 11–19 on both exchanges. No A-share stock starts with these prefixes.
  if (/^(0[12]|10|1[1-9])\d{4}$/.test(c)) return 'bond'
  return 'stock'
}

const ASSET_LABELS = {
  stock: 'A 股股票',
  index: '指数',
  fund: 'ETF/基金',
  bond: '债券/可转债',
  repo: '国债逆回购',
  'b-share': 'B 股',
}

export function assetTypeLabel (type) {
  return ASSET_LABELS[type] ?? String(type ?? '未知品种')
}

/** Product scope, quoted verbatim in every rejection message. */
export const ASSET_SCOPE_NOTE = '本插件仅适配 A 股股票，指数仅作市场环境引用；ETF/基金、可转债、债券、回购、B 股不在适配范围。'

const STOCK_HINT = '请改用 A 股股票代码（沪 600/601/603/605/688，深 000/001/002/003/300/301，京 4/8/920）；指数可写 SH000001。'

/**
 * Symbols a tool must refuse, annotated with their asset class.
 *
 * `allowIndex: false` is for the tools that need financial statements
 * (`tdx_analyze`); quote / kline / chart keep indices for market context.
 */
export function unsupportedAssets (symbols, { allowIndex = true } = {}) {
  return (symbols ?? [])
    .map(symbol => ({ ...symbol, assetType: assetTypeOf(symbol.code, symbol.market) }))
    .filter(symbol => symbol.assetType !== 'stock' && !(allowIndex && symbol.assetType === 'index'))
}

/** Throw `INVALID_CODE` listing every out-of-scope symbol of a batch. */
export function assertSupportedAssets (symbols, { allowIndex = true, tool = '' } = {}) {
  const unsupported = unsupportedAssets(symbols, { allowIndex })
  if (!unsupported.length) return
  const prefix = tool ? `${tool} ` : ''
  const list = unsupported
    .map(symbol => `${prefixedSymbol(symbol.code, symbol.market ?? marketOf(symbol.code))}（${assetTypeLabel(symbol.assetType)}）`)
    .join('、')
  const indexOnly = unsupported.every(symbol => symbol.assetType === 'index')
  throw new BridgeError('INVALID_CODE',
    indexOnly
      ? `${prefix}不支持指数：${list} 没有财务报表，无法生成个股研究快照。${ASSET_SCOPE_NOTE}`
      : `${prefix}不支持的品种：${list}。${ASSET_SCOPE_NOTE}`, {
      remediation: indexOnly
        ? '指数请用 tdx_quote / tdx_kline / tdx_chart 查看市场环境；个股分析请传 A 股股票代码。'
        : STOCK_HINT,
      details: { unsupported: unsupported.map(symbol => ({ code: symbol.code, market: symbol.market, assetType: symbol.assetType })) },
    })
}

/** Single-symbol form of `assertSupportedAssets`. */
export function assertSupportedAsset (code, market, options = {}) {
  assertSupportedAssets([{ code, market }], options)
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

/** `SH600000` / `SZ000001` / `BJ920001` — the form every tool accepts as input. */
export function prefixedSymbol (code, market = marketOf(code)) {
  return `${market === 1 ? 'SH' : market === 2 ? 'BJ' : 'SZ'}${code}`
}

export function sortCodes (inputs) {
  return [...inputs].sort((a, b) => `${a.market}:${a.code}`.localeCompare(`${b.market}:${b.code}`))
}
