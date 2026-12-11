import { BridgeError } from '../core/errors.js'
import { isST, isIndex, marketOf, parseSymbol } from '../core/codes.js'
import { num, pctChange, round, formatMoney, formatPct, formatNumber, median, nowIso } from '../core/util.js'
import { computeTechnical, supportResistance, atrStops } from './indicators.js'
import { peProfile, peerPeStats, comparablePe, PE_KIND, PE_LABEL } from './valuation.js'
import { totalLiabilities, debtRatio } from './balance.js'
import { quotes, bars, finance, marketOverview, KLINE } from '../tdx/provider.js'
import { stockDetail, allASnapshot, industryPeers } from '../providers/eastmoney.js'
import { failureText } from '../providers/datacenter.js'
import { xueqiuQuote } from '../providers/xueqiu.js'

function safeDiv (a, b) {
  const x = num(a)
  const y = num(b)
  return x !== null && y !== null && y !== 0 ? x / y : null
}

function scoreFrom (value, thresholds) {
  if (!Number.isFinite(value)) return null
  let score = 0
  for (const [limit, points] of thresholds) {
    if (value >= limit) { score = points; break }
  }
  return score
}

function valuationScore ({ pe, peKind, pb, peerPe, peerPeKind, peerPb, industry, lossMaking = false }) {
  const isFinancial = /银行|保险|证券|多元金融/.test(industry ?? '')
  let score = 50
  let loss = lossMaking
  if (Number.isFinite(pe) && pe > 0) {
    score = pe < 8 ? 85 : pe < 12 ? 75 : pe < 18 ? 65 : pe < 25 ? 55 : pe < 40 ? 40 : pe < 70 ? 25 : 15
    // Peer adjustment is only meaningful for the same PE flavour: comparing a
    // TTM multiple with a dynamic median flips the conclusion for any stock
    // whose annualisation differs from its trailing figure.
    if (Number.isFinite(peerPe) && peerPe > 0 && peKind && peerPeKind === peKind) {
      score += Math.max(-15, Math.min(15, (peerPe / pe - 1) * 25))
    }
  } else if (Number.isFinite(pe) && pe <= 0) {
    score = 20
    loss = true
  }
  if (Number.isFinite(pb) && pb > 0) {
    const pbScore = pb < 0.8 ? 85 : pb < 1.2 ? 75 : pb < 2 ? 65 : pb < 3 ? 55 : pb < 5 ? 40 : 25
    score = score * 0.7 + pbScore * 0.3
    if (Number.isFinite(peerPb) && peerPb > 0) score += Math.max(-10, Math.min(10, (peerPb / pb - 1) * 15))
  }
  // A low PB must not lift a loss-making stock back to "neutral".
  if (loss) score = Math.min(score, 35)
  // The financial-sector bonus is about interpreting *available* valuation data;
  // without any PE/PB it must not push a blank valuation above neutral.
  if (isFinancial && (Number.isFinite(pe) || Number.isFinite(pb))) score += 3
  return Math.max(0, Math.min(100, Math.round(score)))
}

function qualityScore ({ roe, netMargin, grossMargin, opCashToProfit, debtRatio, industry }) {
  const isFinancial = /银行|保险|证券|多元金融/.test(industry ?? '')
  let score = 50
  if (Number.isFinite(roe)) score += Math.max(-20, Math.min(25, (roe - 8) * 1.6))
  if (Number.isFinite(netMargin)) score += Math.max(-15, Math.min(15, (netMargin - 8) * 0.6))
  if (Number.isFinite(grossMargin) && grossMargin > 0) score += Math.max(-10, Math.min(10, (grossMargin - 25) * 0.2))
  if (Number.isFinite(opCashToProfit)) score += Math.max(-15, Math.min(15, (opCashToProfit - 0.8) * 15))
  if (Number.isFinite(debtRatio) && !isFinancial) score += debtRatio > 75 ? -18 : debtRatio > 60 ? -8 : debtRatio < 40 ? 8 : 0
  return Math.max(0, Math.min(100, Math.round(score)))
}

function growthScore ({ revenueYoY, profitYoY }) {
  let score = 50
  if (Number.isFinite(revenueYoY)) score += Math.max(-25, Math.min(25, revenueYoY * 0.8))
  if (Number.isFinite(profitYoY)) score += Math.max(-25, Math.min(25, profitYoY * 0.6))
  return Math.max(0, Math.min(100, Math.round(score)))
}

function riskScore ({ technical, debtRatio, industry, netProfit, pe, opCashToProfit }) {
  const isFinancial = /银行|保险|证券|多元金融/.test(industry ?? '')
  let score = 80
  if (technical?.volatility) score -= Math.min(25, technical.volatility * 0.3)
  if (technical?.maxDrawdown) score += Math.max(-20, technical.maxDrawdown * 0.25)
  if (Number.isFinite(netProfit) && netProfit < 0) score -= 20
  if (Number.isFinite(pe) && pe < 0) score -= 10
  if (Number.isFinite(debtRatio) && !isFinancial) score -= debtRatio > 75 ? 20 : debtRatio > 60 ? 10 : 0
  if (Number.isFinite(opCashToProfit) && opCashToProfit < 0.3) score -= 10
  return Math.max(0, Math.min(100, Math.round(score)))
}

function riskFlags ({ name, detail, technical, latest, balance, cashflow, industry }) {
  const flags = []
  const add = (level, code, text) => flags.push({ level, code, text })
  if (isST(name)) add('high', 'ST', '风险警示/退市相关标识')
  if (num(latest?.netProfit) !== null && latest.netProfit < 0) add('high', 'LOSS', '最新报告期归母净利润为负')
  const peFlag = peProfile(detail)
  const negativePe = peFlag.rawTtm ?? peFlag.rawDynamic
  if (negativePe !== null && negativePe < 0) {
    const label = peFlag.rawTtm !== null ? 'PE(TTM)' : 'PE(动态)'
    add('medium', 'NEG_PE', `${label} 为负，估值指标失真`)
  }
  const isFinancial = /银行|保险|证券|多元金融/.test(industry ?? '')
  if (num(detail?.debtRatio) !== null && !isFinancial && detail.debtRatio > 75) add('high', 'DEBT', `资产负债率 ${detail.debtRatio.toFixed(1)}%`)
  else if (num(detail?.debtRatio) !== null && !isFinancial && detail.debtRatio > 60) add('medium', 'DEBT', `资产负债率 ${detail.debtRatio.toFixed(1)}%`)
  if (technical?.volatility && technical.volatility > 55) add('medium', 'VOL', `年化波动率 ${technical.volatility}%`)
  if (technical?.maxDrawdown && technical.maxDrawdown < -35) {
    const window = technical.maxDrawdownWindow ?? technical.bars
    const scope = technical.maxDrawdownComplete === false ? `样本内（仅 ${window} 根）` : `近 ${window} 日`
    add('medium', 'DD', `${scope}最大回撤 ${technical.maxDrawdown}%`)
  }
  if (technical?.range?.drawdownFromHigh && technical.range.drawdownFromHigh < -30) add('medium', 'NEAR_LOW', `距 52 周高点 ${technical.range.drawdownFromHigh}%`)
  if (technical?.volume?.vol5 && technical?.volume?.vol20 && technical.volume.vol5 < technical.volume.vol20 * 0.5) add('low', 'LIQ', '近 5 日成交量显著低于 20 日均量')
  const goodwill = num(balance?.GOODWILL)
  const equity = num(balance?.TOTAL_EQUITY)
  if (goodwill && equity && goodwill / equity > 0.2) add('medium', 'GOODWILL', `商誉/净资产 ${(goodwill / equity * 100).toFixed(1)}%`)
  const opCash = num(cashflow?.NETCASH_OPERATE)
  if (opCash !== null && opCash < 0) add('medium', 'CASH', '最新报告期经营现金流为负')
  return flags
}

function fundamentalMetrics (fin, detail) {
  const latest = fin?.eastmoney?.latest ?? null
  const balance = fin?.eastmoney?.statements?.balance?.[0] ?? null
  const income = fin?.eastmoney?.statements?.income?.[0] ?? null
  const cashflow = fin?.eastmoney?.statements?.cashflow?.[0] ?? null
  const revenuePerf = num(latest?.revenue)
  const revenueIncome = num(income?.TOTAL_OPERATE_INCOME)
  const revenue = revenuePerf ?? revenueIncome ?? num(fin?.native?.zhuyingshouru)
  const profitPerf = num(latest?.netProfit)
  const profitIncome = num(income?.PARENT_NETPROFIT)
  const netProfit = profitPerf ?? profitIncome ?? num(fin?.native?.jinglirun)
  // The TDX snapshot carries one undifferentiated caliber; the Eastmoney rows
  // are 营业总收入 / 归母净利润. The label has to say which one a number is, or
  // `tdx_verify` (which compares per caliber) would reject this tool's own text.
  const revenueCaliber = revenuePerf !== null || revenueIncome !== null ? 'totalRevenue' : 'undifferentiated'
  const netProfitCaliber = profitPerf !== null || profitIncome !== null ? 'parentNetProfit' : 'undifferentiated'
  const assets = num(balance?.TOTAL_ASSETS) ?? num(fin?.native?.zongzichan)
  const liab = totalLiabilities({ balance, native: fin?.native })
  const equity = num(balance?.TOTAL_EQUITY) ?? num(fin?.native?.jingzichan)
  const opCash = num(cashflow?.NETCASH_OPERATE) ?? num(fin?.native?.jingyingxianjinliu)
  const currentAssets = num(balance?.TOTAL_CURRENT_ASSETS)
  const currentLiabilities = num(balance?.TOTAL_CURRENT_LIAB)
  return {
    revenue,
    netProfit,
    revenueCaliber,
    netProfitCaliber,
    eps: num(latest?.eps),
    bps: num(latest?.bps),
    roe: num(latest?.roe),
    grossMargin: num(latest?.grossMargin),
    revenueYoY: num(latest?.revenueYoY),
    profitYoY: num(latest?.profitYoY),
    netMargin: safeDiv(netProfit, revenue) === null ? null : round(safeDiv(netProfit, revenue) * 100, 2),
    assets,
    liabilities: liab.value,
    liabilitiesSource: liab.source,
    liabilitiesApproximate: liab.approximate,
    equity,
    debtRatio: num(detail?.debtRatio) ?? debtRatio({ balance, native: fin?.native, liabilities: liab.value }),
    currentRatio: safeDiv(currentAssets, currentLiabilities),
    opCash,
    opCashToProfit: safeDiv(opCash, netProfit),
    reportDate: latest?.reportDate ?? null,
    reportType: latest?.reportType ?? null,
    balance, income, cashflow,
  }
}

function peerSnapshot (industry, code, all) {
  if (!industry || !all?.rows?.length) return null
  const peers = all.rows.filter(r => r.industry === industry && r.code !== code && r.price > 0)
  if (!peers.length) return null
  // Keep TTM and dynamic medians separate. Merging them (the old
  // `candidate.peTtm ?? candidate.pe`) made the "industry median PE" a mixture
  // of two incompatible numbers.
  const peStats = peerPeStats(peers)
  const pb = peers.map(p => p.pb).filter(v => Number.isFinite(v) && v > 0)
  const medianPe = peStats.ttm ?? peStats.dynamic
  const medianPeKind = peStats.ttm !== null ? PE_KIND.TTM : peStats.dynamic !== null ? PE_KIND.DYNAMIC : null
  return {
    industry,
    count: peers.length,
    medianPe,
    medianPeKind,
    medianPeTtm: peStats.ttm === null ? null : round(peStats.ttm, 2),
    medianPeDynamic: peStats.dynamic === null ? null : round(peStats.dynamic, 2),
    peCoverage: { ttm: peStats.ttmCoverage, dynamic: peStats.dynamicCoverage },
    medianPb: pb.length ? round(median(pb), 2) : null,
    topPeers: peers.sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0)).slice(0, 5)
      .map(p => ({ code: p.code, name: p.name, peTtm: p.peTtm ?? null, peDynamic: p.pe ?? null, pb: p.pb, marketCap: p.marketCap })),
  }
}

/**
 * Caliber-accurate labels for the two headline fundamentals.
 *
 * The Eastmoney rows are 营业总收入 / 归母净利润, while the TDX snapshot is one
 * undifferentiated caliber. Printing "营收" for a 营业总收入 number made the
 * tool's own prose fail `tdx_verify`, which compares per caliber.
 */
function revenueLabel (metrics) {
  return metrics?.revenueCaliber === 'undifferentiated' ? '营收（口径未细分）' : '营业总收入'
}

function profitLabel (metrics) {
  return metrics?.netProfitCaliber === 'undifferentiated' ? '净利（口径未细分）' : '归母净利润'
}

function buildSignals ({ technical, detail, metrics, peer }) {
  const signals = []
  const add = (side, label, detailText, strength = 'medium') => signals.push({ side, label, detail: detailText, strength })
  if (technical?.alignment === 'bull') add('bullish', '均线多头排列', '价格位于 MA20 上方且 MA20>MA60>MA120>MA250', 'high')
  else if (technical?.alignment === 'bear') add('bearish', '均线空头排列', '价格位于 MA20 下方且 MA20<MA60', 'high')
  if (technical?.macd?.hist !== null && technical?.macd?.hist > 0) add('bullish', 'MACD 红柱', 'DIF 在 DEA 上方，动能偏强')
  else if (technical?.macd?.hist !== null) add('bearish', 'MACD 绿柱', 'DIF 在 DEA 下方，动能偏弱')
  if (technical?.rsi?.rsi14 !== null) {
    if (technical.rsi.rsi14 > 75) add('bearish', 'RSI 超买', `RSI14=${technical.rsi.rsi14.toFixed(1)}`, 'low')
    else if (technical.rsi.rsi14 < 30) add('bullish', 'RSI 超卖', `RSI14=${technical.rsi.rsi14.toFixed(1)}`, 'low')
  }
  if (technical?.adx?.adx !== null && technical.adx.adx > 25 && technical.adx.plusDI > technical.adx.minusDI) add('bullish', '趋势强度', `ADX=${technical.adx.adx.toFixed(1)}，+DI 占优`)
  if (technical?.volume?.ratio5to20 !== null && technical.volume.ratio5to20 > 1.3) add('bullish', '量能放大', `5/20 日均量比 ${technical.volume.ratio5to20}`)
  const selfPe = peProfile(detail)
  const comparison = comparablePe(selfPe, peer ? { ttm: peer.medianPeTtm, dynamic: peer.medianPeDynamic } : null)
  if (comparison) {
    const label = PE_LABEL[comparison.kind]
    if (comparison.self < comparison.peer * 0.8) add('bullish', '估值折价', `${label} ${comparison.self.toFixed(1)} vs 行业中位 ${comparison.peer}`, 'low')
    else if (comparison.self > comparison.peer * 1.5) add('bearish', '估值溢价', `${label} ${comparison.self.toFixed(1)} vs 行业中位 ${comparison.peer}`, 'low')
  }
  if (metrics?.roe !== null && metrics.roe >= 12) add('bullish', 'ROE 较高', `加权 ROE ${metrics.roe}%（报告期累计）`, 'low')
  if (metrics?.revenueYoY !== null && metrics.profitYoY !== null && metrics.revenueYoY > 0 && metrics.profitYoY > 0) add('bullish', '业绩双增', `${revenueLabel(metrics)} +${metrics.revenueYoY.toFixed(1)}% / ${profitLabel(metrics)} +${metrics.profitYoY.toFixed(1)}%`, 'low')
  if (metrics?.opCashToProfit !== null && metrics.opCashToProfit < 0.5) add('bearish', '现金含量弱', `经营现金流/${profitLabel(metrics)} ${metrics.opCashToProfit.toFixed(2)}`, 'low')
  return signals
}

const SIGNAL_WEIGHT = { high: 2, medium: 1, low: 0.5 }

/**
 * Resolve contradictory signals into one stance.
 *
 * Before this existed the report could print "偏空｜MACD 绿柱" and
 * "偏多｜业绩双增" side by side with no verdict, leaving the reader to
 * reconcile them (and to notice that they were weighted equally). Signals now
 * carry strength, so the net stance is explicit and conflicts are counted.
 */
export function adjudicateSignals (signals) {
  const list = signals ?? []
  const weight = signal => SIGNAL_WEIGHT[signal.strength] ?? 1
  let bull = 0
  let bear = 0
  for (const signal of list) {
    if (signal.side === 'bullish') bull += weight(signal)
    else if (signal.side === 'bearish') bear += weight(signal)
  }
  const net = round(bull - bear, 2)
  const total = bull + bear
  const conflicts = Math.min(
    list.filter(s => s.side === 'bullish').length,
    list.filter(s => s.side === 'bearish').length,
  )
  const label = net > 0 ? '偏多' : net < 0 ? '偏空' : '中性'
  const ratio = total === 0 ? 0 : Math.abs(net) / total
  return {
    label,
    net,
    bull: round(bull, 2),
    bear: round(bear, 2),
    conflicts,
    strength: total === 0 ? 'none' : ratio > 0.5 ? 'strong' : ratio > 0.2 ? 'moderate' : 'weak',
    summary: total === 0
      ? '无有效信号'
      : `${label}｜多方权重 ${round(bull, 2)} / 空方权重 ${round(bear, 2)}，净分 ${net > 0 ? '+' : ''}${net}${conflicts > 0 ? `（${conflicts} 组多空冲突已按权重裁决）` : ''}`,
  }
}

export function buildReport ({ code, market, quote, detail, technical, metrics, peer, financeResult, flags, signals, adjudication, horizon, marketContext }) {
  const name = quote?.name || detail?.name || code
  const price = quote?.price ?? detail?.price
  const pct = quote?.pct ?? detail?.pct
  const levels = supportResistance(technical, price)
  const stops = atrStops(technical, price)
  const support = levels.filter(l => l.price < price).slice(-3).reverse()
  const resistance = levels.filter(l => l.price > price).slice(0, 3)
  const fmt = v => Number.isFinite(v) ? v.toFixed(2) : '—'
  const pctfmt = v => Number.isFinite(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}%` : '—'
  // PE semantics live in `analysis/valuation.js`: a dynamic/annualised value is
  // never printed under the "PE(TTM)" label, even when TTM is missing.
  const pe = peProfile(detail)
  const fmtPe = value => Number.isFinite(value) ? value.toFixed(2) : '—'
  // When the Eastmoney snapshot failed and Xueqiu supplied the multiple, say so
  // inline: a PE borrowed from another source must not look identical.
  const peSource = detail?.valuationSource === 'xueqiu' ? '（雪球）' : ''
  const peText = pe.ttm !== null
    ? `PE(TTM)：${fmtPe(pe.ttm)}${peSource}${pe.dynamicDiffers ? `（动态 ${fmtPe(pe.dynamic)}）` : ''}`
    : pe.dynamic !== null
      ? `PE(动态)：${fmtPe(pe.dynamic)}${peSource}（TTM 缺失，未按 TTM 标注）`
      : 'PE：—（无可用口径）'
  const lines = []
  lines.push(`# ${name}（${code}）研究快照`)
  lines.push('')
  lines.push(`- 数据时间：${quote?.asOf ?? technical?.lastDate ?? '—'}；行情源：${quote?.source ?? detail?.source ?? '—'}；财务源：${financeResult?.source ?? '—'}`)
  lines.push(`- 最新价：${fmt(price)}（${pctfmt(pct)}）；总市值：${formatMoney(detail?.marketCap)}；${peText}；PB：${fmt(detail?.pb)}`)
  lines.push(`- 行业：${detail?.industry ?? metrics?.industry ?? '—'}；报告期：${metrics?.reportDate ?? '—'}${metrics?.reportType ? `（${metrics.reportType}）` : ''}`)
  lines.push('')
  lines.push('## 趋势与动量')
  lines.push(`- 均线：MA5 ${fmt(technical?.ma?.['5'])} / MA20 ${fmt(technical?.ma?.['20'])} / MA60 ${fmt(technical?.ma?.['60'])} / MA120 ${fmt(technical?.ma?.['120'])}；排列：${technical?.alignment ?? '—'}`)
  lines.push(`- MACD：DIF ${fmt(technical?.macd?.dif)} / DEA ${fmt(technical?.macd?.dea)} / 柱 ${fmt(technical?.macd?.hist)}；RSI14 ${fmt(technical?.rsi?.rsi14)}；ADX ${fmt(technical?.adx?.adx)}`)
  lines.push(`- 区间收益：5日 ${pctfmt(technical?.returns?.d5)} / 20日 ${pctfmt(technical?.returns?.d20)} / 60日 ${pctfmt(technical?.returns?.d60)}；相对沪深300（60日）${pctfmt(technical?.relativeStrength?.d60)}`)
  const rangeLabel = technical?.range?.high252Complete === false
    ? `近 ${technical.range.rangeBars} 日区间`
    : '52周区间'
  lines.push(`- ${rangeLabel}：${fmt(technical?.range?.low252)} – ${fmt(technical?.range?.high252)}；距高点 ${pctfmt(technical?.range?.drawdownFromHigh)}；年化波动率 ${fmt(technical?.volatility)}%（${technical?.volatilityWindow ?? 0} 日窗口）`)
  lines.push('')
  if (marketContext?.breadth) {
    const b = marketContext.breadth
    const idx = marketContext.indices?.[0]
    lines.push('## 市场环境')
    lines.push(`- 全市场涨跌：${b.up} 涨 / ${b.down} 跌 / ${b.flat} 平；涨停 ${b.limitUp}；中位涨幅 ${pctfmt(b.medianPct)}；成交额 ${formatMoney(b.totalAmount)}`)
    if (idx) lines.push(`- 上证指数：${fmt(idx.price)}（${pctfmt(idx.pct)}）`)
    lines.push('')
  }
  lines.push('## 基本面与估值')
  lines.push(`- ${revenueLabel(metrics)}：${formatMoney(metrics?.revenue)}；${profitLabel(metrics)}：${formatMoney(metrics?.netProfit)}；净利率（${profitLabel(metrics)}/${revenueLabel(metrics)}）：${fmt(metrics?.netMargin)}%；ROE（报告期累计）：${fmt(metrics?.roe)}%`)
  lines.push(`- ${revenueLabel(metrics)}同比：${pctfmt(metrics?.revenueYoY)}；${profitLabel(metrics)}同比：${pctfmt(metrics?.profitYoY)}；经营现金流/${profitLabel(metrics)}：${fmt(metrics?.opCashToProfit)}`)
  const peerPeText = peer?.medianPe ? `；行业中位 ${PE_LABEL[peer.medianPeKind] ?? 'PE'} ${peer.medianPe}` : ''
  lines.push(`- 资产负债率：${fmt(metrics?.debtRatio)}%；${peText}；PB ${fmt(detail?.pb)}${peerPeText}`)
  lines.push('')
  lines.push('## 关键价位与风险')
  if (support.length) lines.push(`- 支撑参考：${support.map(l => `${fmt(l.price)}（${l.source}）`).join('、')}`)
  if (resistance.length) lines.push(`- 阻力参考：${resistance.map(l => `${fmt(l.price)}（${l.source}）`).join('、')}`)
  if (stops) lines.push(`- ATR(14) ${stops.atr}；1×ATR 止损参考 ${stops.stop1x}，2×ATR 止损参考 ${stops.stop2x}`)
  if (flags.length) {
    const LEVEL = { critical: '严重', high: '高', medium: '中', low: '低' }
    lines.push(`- 风险标记：${flags.map(f => `${f.text}（${LEVEL[f.level] ?? f.level}）`).join('；')}`)
  }
  else lines.push('- 风险标记：未触发主要量化风险项')
  lines.push('')
  lines.push('## 信号与研判')
  lines.push(...signals.slice(0, 8).map(s => `- ${s.side === 'bullish' ? '偏多' : s.side === 'bearish' ? '偏空' : '中性'}｜${s.label}：${s.detail}`))
  if (adjudication) lines.push(`- **综合研判：${adjudication.summary}**（强度 ${adjudication.strength}）`)
  lines.push('')
  lines.push('## 情景框架（条件式，不是预测）')
  const high20 = technical?.range?.high20
  const low20 = technical?.range?.low20
  // The breakout level must sit below the level we point at, otherwise the text
  // reads "突破 10.89 后关注 10.44 压力".
  const breakoutLevel = Number.isFinite(high20) ? high20 : price
  const nextResistance = resistance
    .map(level => level.price)
    .filter(value => Number.isFinite(value) && value > breakoutLevel)
    .sort((a, b) => a - b)[0]
  const nextSupport = support
    .map(level => level.price)
    .filter(value => Number.isFinite(value) && Number.isFinite(low20) && value < low20)
    .sort((a, b) => b - a)[0]
  lines.push(`- 上行确认：有效突破 ${fmt(breakoutLevel)} 且量能高于 20 日均量${nextResistance ? `，上方观察 ${fmt(nextResistance)} 附近压力` : '，上方暂无近期结构压力'}。`)
  lines.push(`- 中枢震荡：价格维持 ${fmt(low20)} – ${fmt(high20)} 区间，等待方向选择。`)
  lines.push(`- 下行风险：跌破 ${fmt(low20)}${nextSupport ? `（下方支撑 ${fmt(nextSupport)}）` : ''} 或 1×ATR 止损位，趋势转弱概率上升。`)
  lines.push('')
  lines.push(`> 研究参考，不构成投资建议。数据存在来源差异与延迟，交易前请以通达信/交易所最新数据复核。`)
  return lines.join('\n')
}

export async function analyze (symbol, {
  config, home, horizon = 'medium', includePeers = true, includeXueqiu = true, signal,
} = {}) {
  const { code, market } = typeof symbol === 'string' ? parseSymbol(symbol) : symbol
  if (isIndex(code, market)) {
    throw new BridgeError('TDX_INDEX_NO_ANALYSIS', `指数不支持个股基本面分析：${code}`, {
      remediation: '指数请看 tdx_market / tdx_quote / tdx_kline；个股分析请改用具体股票代码（上证指数写作 SH000001，平安银行写作 000001）。',
    })
  }
  if (!['short', 'medium', 'long'].includes(horizon)) throw new BridgeError('INVALID_ARGS', 'horizon 必须是 short/medium/long。')
  const warnings = []
  const [quoteResult, barResult, financeResult, detailResult, indexResult, xqResult, marketResult] = await Promise.allSettled([
    quotes([{ code, market }], { config, home, signal }),
    bars({ code, market }, { config, home, count: 420, category: KLINE.DAY, adjust: 'qfq', signal }),
    finance({ code, market }, { config, home, limit: 4, signal }),
    stockDetail({ code, market, signal }),
    bars({ code: '000300', market: 1 }, { config, home, count: 420, category: KLINE.DAY, adjust: 'none', includeLocal: false, signal }),
    includeXueqiu ? xueqiuQuote(code, { market, signal }) : Promise.resolve(null),
    marketOverview({ config, home, signal }),
  ])
  const quote = quoteResult.status === 'fulfilled' ? quoteResult.value.quotes?.[0] : null
  if (quoteResult.status === 'rejected') warnings.push(`行情：${quoteResult.reason?.message ?? quoteResult.reason}`)
  const barData = barResult.status === 'fulfilled' ? barResult.value : null
  if (barResult.status === 'rejected') warnings.push(`K线：${barResult.reason?.message ?? barResult.reason}`)
  if (barData?.warnings) warnings.push(...barData.warnings)
  if (!barData?.bars?.length) throw new BridgeError('ANALYSIS_NO_BARS', `无法分析 ${code}：缺少 K 线。`, { details: { warnings } })
  const financeData = financeResult.status === 'fulfilled' ? financeResult.value : null
  if (financeResult.status === 'rejected') warnings.push(`财务：${financeResult.reason?.message ?? financeResult.reason}`)
  if (financeData?.warnings) warnings.push(...financeData.warnings)
  let detail = detailResult.status === 'fulfilled' ? detailResult.value : null
  if (detailResult.status === 'rejected') warnings.push(`估值快照：${detailResult.reason?.message ?? detailResult.reason}`)
  const indexBars = indexResult.status === 'fulfilled' ? indexResult.value.bars : null
  const xq = xqResult.status === 'fulfilled' ? xqResult.value : null
  if (xqResult.status === 'rejected') warnings.push(`雪球：${xqResult.reason?.message ?? xqResult.reason}`)
  // When Eastmoney's quote endpoint is down, PE/PB showed as "—" while Xueqiu
  // had them all along. Fall back explicitly, and say which source was used.
  const detailHasPe = detail != null && (Number.isFinite(detail.peTtm) || Number.isFinite(detail.pe))
  if (xq && (!detail || (!detailHasPe && detail.pb == null))) {
    detail = {
      ...(detail ?? { code, market, name: quote?.name ?? xq.name ?? '' }),
      peTtm: detail?.peTtm ?? xq.peTtm ?? null,
      pb: detail?.pb ?? xq.pb ?? null,
      marketCap: detail?.marketCap ?? xq.marketCap ?? null,
      turnover: detail?.turnover ?? xq.turnover ?? null,
      valuationSource: 'xueqiu',
    }
    if (xq.peTtm != null || xq.pb != null) warnings.push('东方财富估值快照不可用，PE/PB 已回退为雪球口径（PE 为 TTM）。')
  }
  const marketContext = marketResult.status === 'fulfilled'
    ? { indices: marketResult.value.indices, breadth: marketResult.value.breadth }
    : null
  if (marketResult.status === 'rejected') warnings.push(`市场环境：${marketResult.reason?.message ?? marketResult.reason}`)

  const technical = computeTechnical(barData.bars, { indexBars })
  const metrics = fundamentalMetrics(financeData, detail)
  metrics.industry = detail?.industry ?? financeData?.eastmoney?.latest?.industry ?? null
  let peer = null
  if (includePeers) {
    try {
      const boardCode = financeData?.eastmoney?.latest?.boardCode
      if (boardCode) {
        const peers = await industryPeers({ boardCode, signal })
        peer = peerSnapshot(metrics.industry, code, peers)
      } else {
        const all = await allASnapshot({ signal })
        peer = peerSnapshot(metrics.industry, code, all)
        if (all.warnings?.length) warnings.push(...all.warnings)
      }
    } catch (error) {
      warnings.push(`行业对比失败：${failureText(error)}`)
    }
    if (!peer) warnings.push('行业对比不可用（缺少行业分类或同行数据），估值维度仅基于自身 PE/PB，数据完整度已下调。')
  }
  const flags = riskFlags({ name: quote?.name ?? detail?.name ?? '', detail, technical, latest: financeData?.eastmoney?.latest, balance: metrics.balance, cashflow: metrics.cashflow, industry: metrics.industry })
  const signals = buildSignals({ technical, detail, metrics, peer })
  const adjudication = adjudicateSignals(signals)
  // One PE object for the whole report: scoring, signals and the rendered text
  // all read from it, so they can never disagree about the PE flavour.
  const pe = peProfile(detail)
  const peerPeComparable = Boolean(peer?.medianPeKind && pe.primaryKind && peer.medianPeKind === pe.primaryKind)
  const valuationBasis = peerPeComparable ? 'peer-median' : 'self-only'
  if (peer && !peerPeComparable && pe.primaryKind) {
    warnings.push(`行业 PE 口径不一致（个股 ${PE_LABEL[pe.primaryKind]}／行业中位 ${peer.medianPeKind ? PE_LABEL[peer.medianPeKind] : '缺失'}），估值分的 PE 部分未做同行校正`)
  }
  const valuation = valuationScore({
    pe: pe.primary?.value ?? null,
    peKind: pe.primaryKind,
    // Loss-makers must not look "neutral": a negative multiple is a real signal.
    lossMaking: pe.lossMaking,
    pb: detail?.pb,
    peerPe: peer?.medianPe,
    peerPeKind: peer?.medianPeKind,
    peerPb: peer?.medianPb,
    industry: metrics.industry,
  })
  const quality = qualityScore({ roe: metrics.roe, netMargin: metrics.netMargin, grossMargin: metrics.grossMargin, opCashToProfit: metrics.opCashToProfit, debtRatio: metrics.debtRatio, industry: metrics.industry })
  const growth = growthScore({ revenueYoY: metrics.revenueYoY, profitYoY: metrics.profitYoY })
  const risk = riskScore({ technical, debtRatio: metrics.debtRatio, industry: metrics.industry, netProfit: metrics.netProfit, pe: detail?.pe, opCashToProfit: metrics.opCashToProfit })
  const weights = horizon === 'short'
    ? { trend: 0.4, momentum: 0.25, quality: 0.15, valuation: 0.1, growth: 0.1, risk: 0.0 }
    : horizon === 'long'
      ? { trend: 0.15, momentum: 0.05, quality: 0.35, valuation: 0.3, growth: 0.1, risk: 0.05 }
      : { trend: 0.25, momentum: 0.15, quality: 0.25, valuation: 0.2, growth: 0.1, risk: 0.05 }
  const composite = round(
    (technical.trendScore ?? 50) * weights.trend
    + (technical.momentumScore ?? 50) * weights.momentum
    + quality * weights.quality
    + valuation * weights.valuation
    + growth * weights.growth
    + risk * weights.risk, 1)
  const scores = { trend: technical.trendScore, momentum: technical.momentumScore, valuation, quality, growth, risk, composite, valuationBasis }
  // Evidence completeness: how much of the required input set actually exists.
  // (The old formula counted warnings, so a stock with *no* valuation data could
  // score 95 while a fully covered one scored 91.)
  const hasPe = detail != null && (Number.isFinite(detail.peTtm) || Number.isFinite(detail.pe) || Number.isFinite(detail.pb))
  const evidence = [
    { key: 'quote', have: Boolean(quote), weight: 2 },
    { key: 'bars', have: Boolean(barData?.bars?.length >= 120), weight: 2 },
    { key: 'valuation', have: hasPe, weight: 2 },
    { key: 'finance', have: Boolean(financeData?.eastmoney?.latest ?? financeData?.native), weight: 2 },
    { key: 'peers', have: Boolean(peer) || !includePeers, weight: 1 },
    { key: 'xueqiu', have: Boolean(xq), weight: 1 },
  ]
  const totalWeight = evidence.reduce((sum, item) => sum + item.weight, 0)
  const haveWeight = evidence.reduce((sum, item) => sum + (item.have ? item.weight : 0), 0)
  const completeness = Math.round((haveWeight / totalWeight) * 100)
  const missingEvidence = evidence.filter(item => !item.have).map(item => item.key)
  if (missingEvidence.length) warnings.push(`证据缺口：${missingEvidence.join('、')}；完整度 ${completeness}/100。`)
  const confidence = completeness
  const name = quote?.name || detail?.name || code
  const report = buildReport({
    code, market, quote: { ...quote, name, source: quote?.source ?? detail?.source }, detail,
    technical, metrics, peer, financeResult: financeData, flags, signals, adjudication, horizon, marketContext,
  })
  return {
    ok: true,
    code,
    market,
    name,
    horizon,
    scores,
    confidence,
    quote: quote ?? detail,
    technical,
    metrics,
    peer,
    pe,
    adjudication,
    // `market` is the numeric exchange; the breadth snapshot used to be written
    // to the same key and silently overwrote it.
    marketContext,
    flags,
    signals,
    levels: supportResistance(technical, quote?.price ?? detail?.price),
    atrStops: atrStops(technical, quote?.price ?? detail?.price),
    finance: {
      source: financeData?.source ?? null,
      latest: financeData?.eastmoney?.latest ?? null,
      native: financeData?.native ?? null,
      checks: financeData?.checks ?? [],
      reportDate: metrics.reportDate,
      reportType: metrics.reportType,
    },
    xueqiu: xq ? { peTtm: xq.peTtm, pb: xq.pb, dividendYield: xq.dividendYield, high52w: xq.high52w, low52w: xq.low52w, marketStatus: xq.marketStatus, route: xq.route } : null,
    warnings: [...new Set(warnings)],
    source: { quote: quote?.source ?? null, bars: barData.source, finance: financeData?.source ?? null, peers: peer ? 'eastmoney' : null, market: marketContext ? 'tdx' : null, xueqiu: xq ? 'xueqiu' : null },
    asOf: nowIso(),
    report,
  }
}

export { fundamentalMetrics, peerSnapshot, riskFlags, buildSignals, valuationScore }
