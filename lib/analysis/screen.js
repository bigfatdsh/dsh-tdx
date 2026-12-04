import { BridgeError } from '../core/errors.js'
import { boardOf } from '../core/codes.js'
import { UNIVERSE, mapLimit, matchUniverse } from '../core/universe.js'
import { num, round, median, nowIso, pctChange } from '../core/util.js'
import { allASnapshot, latestPerformance } from '../providers/eastmoney.js'
import { bars, KLINE, nativeSnapshot } from '../tdx/provider.js'
import { computeTechnical } from './indicators.js'
import { createBlock, addToBlock } from '../tdx/blocks.js'

const PRESETS = ['momentum', 'breakout', 'oversold', 'value', 'quality', 'custom', 'all']
const TECH_FIELDS = new Set(['ret5', 'ret20', 'ret60', 'rsi14', 'macdHist', 'ma20', 'ma60', 'volRatio5_20', 'closeAboveMa20', 'closeAboveMa60', 'breakout60', 'bollPosition'])
const KNOWN_FIELDS = new Set([
  'price', 'pct', 'amount', 'turnover', 'volumeRatio', 'pe', 'pb', 'marketCap', 'floatMarketCap',
  'change60d', 'changeYtd', 'roe', 'revenue', 'netProfit', 'revenueYoY', 'profitYoY', 'grossMargin',
  'eps', 'bps', 'industry', 'board', 'name', 'code',
  ...TECH_FIELDS,
])

function normalizeRows (snapshot, perf) {
  const perfMap = new Map(perf.rows.map(row => [row.code, row]))
  return snapshot.rows.map(row => {
    const p = perfMap.get(row.code) ?? null
    return {
      ...row,
      roe: row.roe ?? p?.roe ?? null,
      revenue: row.revenue ?? p?.revenue ?? null,
      netProfit: row.netProfit ?? p?.netProfit ?? null,
      revenueYoY: row.revenueYoY ?? p?.revenueYoY ?? null,
      profitYoY: row.profitYoY ?? p?.profitYoY ?? null,
      grossMargin: row.grossMargin ?? p?.grossMargin ?? null,
      eps: row.eps ?? p?.eps ?? null,
      bps: row.bps ?? p?.bps ?? null,
      opCashPerShare: row.opCashPerShare ?? p?.opCashPerShare ?? null,
      reportDate: p?.reportDate ?? null,
      board: boardOf(row.code, row.market),
    }
  })
}

function resolveValue (row, field, value) {
  if (field === 'board') return row.board
  if (field === 'industry') return row.industry
  if (field === 'name') return row.name
  if (field === 'code') return row.code
  if (field === 'closeAboveMa20') return row.ma20 ? row.price > row.ma20 : null
  if (field === 'closeAboveMa60') return row.ma60 ? row.price > row.ma60 : null
  if (field === 'breakout60') return row.priorHigh60 ? row.price > row.priorHigh60 : null
  return num(row[field])
}

function passCriterion (row, criterion) {
  const { field, op = 'gte', value } = criterion ?? {}
  if (!KNOWN_FIELDS.has(field)) throw new BridgeError('INVALID_CRITERIA', `未知筛选字段：${field}`, { details: { allowed: [...KNOWN_FIELDS] } })
  const actual = resolveValue(row, field, value)
  if (actual === null || actual === undefined) return false
  if (typeof actual === 'string') {
    if (op === 'eq') return actual === value
    if (op === 'in') return Array.isArray(value) ? value.includes(actual) : String(value).split(',').includes(actual)
    return actual.includes(String(value))
  }
  const target = num(value)
  if (op === 'between') {
    const [lo, hi] = Array.isArray(value) ? value.map(num) : [null, null]
    return Number.isFinite(lo) && Number.isFinite(hi) && actual >= lo && actual <= hi
  }
  if (!Number.isFinite(target)) return false
  switch (op) {
    case 'gt': return actual > target
    case 'gte': return actual >= target
    case 'lt': return actual < target
    case 'lte': return actual <= target
    case 'eq': return actual === target
    case 'in': return Array.isArray(value) && value.map(num).includes(actual)
    default: throw new BridgeError('INVALID_CRITERIA', `未知比较符：${op}`)
  }
}

function applyPreset (row, preset) {
  const p = row.technicals
  switch (preset) {
    case 'all':
      return true
    case 'value':
      return row.pe !== null && row.pe > 0 && row.pe <= 25
        && row.pb !== null && row.pb > 0 && row.pb <= 3
        && row.marketCap !== null && row.marketCap >= 3e9
        && row.netProfit !== null && row.netProfit > 0
    case 'value-proxy':
      // Fallback when only the financial-report fields are available.
      return (row.roe ?? 0) > 0 && Number(row.revenueYoY ?? 0) > 0
    case 'quality':
      return row.roe !== null && row.roe >= 10
        && (row.grossMargin === null || row.grossMargin >= 20)
        && row.revenueYoY !== null && row.revenueYoY > 0
        && row.profitYoY !== null && row.profitYoY > 0
        && (row.opCashPerShare === null || row.opCashPerShare > 0)
    case 'momentum':
      return Boolean(p) && p.lastClose > p.ma['20'] && p.ma['20'] > p.ma['60']
        && p.returns.d20 > 3 && p.rsi.rsi14 >= 50 && p.rsi.rsi14 <= 80 && p.macd.hist > 0
    case 'breakout':
      // `breakout60` is a top-level row field, not part of `technicals`.
      return Boolean(p) && row.breakout60 === true && p.volume.vol5 > p.volume.vol20 * 1.3 && row.pct > 0
    case 'oversold':
      return Boolean(p) && p.rsi.rsi14 < 35 && p.boll.lower && p.lastClose < p.boll.lower * 1.03
        && p.returns.d60 < -12
    case 'custom':
      return true
    default:
      throw new BridgeError('INVALID_ARGS', `未知筛选预设：${preset}`)
  }
}

function technicalRow (row, technical) {
  if (!technical?.ok) return row
  const priorHigh60 = (() => {
    // range.high60 includes the latest bar; range.priorHigh60 is the prior
    // 60-session high used for a genuine breakout test.
    return technical.range.priorHigh60
  })()
  return {
    ...row,
    technicals: technical,
    ret5: technical.returns.d5,
    ret20: technical.returns.d20,
    ret60: technical.returns.d60,
    rsi14: technical.rsi.rsi14,
    macdHist: technical.macd.hist,
    ma20: technical.ma['20'],
    ma60: technical.ma['60'],
    volRatio5_20: technical.volume.ratio5to20,
    bollPosition: technical.boll.position,
    priorHigh60,
    breakout60: Number.isFinite(technical.range.high60) && technical.lastClose >= technical.range.high60,
  }
}

function scoreRow (row, preset) {
  const p = row.technicals
  const clamp = v => Math.max(0, Math.min(100, v))
  if (preset === 'momentum' && p) {
    return round(clamp(50 + (p.returns.d20 ?? 0) * 1.2 + (p.returns.d60 ?? 0) * 0.3 + (p.rsi.rsi14 - 50) * 0.3 + (p.volume.ratio5to20 ?? 1) * 5), 2)
  }
  if (preset === 'breakout' && p) {
    return round(clamp(60 + (p.volume.ratio5to20 ?? 1) * 12 + (row.pct ?? 0) * 1.5 + (p.returns.d20 ?? 0) * 0.5), 2)
  }
  if (preset === 'oversold' && p) {
    return round(clamp(50 + (35 - p.rsi.rsi14) * 1.5 + Math.min(20, -(p.returns.d60 ?? 0) * 0.5) + (p.boll.position !== null ? (50 - p.boll.position) * 0.3 : 0)), 2)
  }
  if (preset === 'value') {
    return round(clamp(
      50
      + (row.pe ? Math.max(-25, Math.min(25, (20 - row.pe) * 1.2)) : 0)
      + (row.pb ? Math.max(-15, Math.min(15, (2.5 - row.pb) * 8)) : 0)
      + Math.max(-10, Math.min(10, (row.roe ?? 0) * 0.4)),
    ), 2)
  }
  if (preset === 'quality') {
    return round(clamp(50 + (row.roe ?? 0) * 1.5 + (row.grossMargin ?? 0) * 0.2 + (row.revenueYoY ?? 0) * 0.3 + (row.profitYoY ?? 0) * 0.2), 2)
  }
  return round(clamp((row.pct ?? 0) + 50 + (row.roe ?? 0) * 0.2), 2)
}

function normalizeScores (rows) {
  if (!rows.length) return rows
  if (rows.length === 1) { rows[0].score = 100; return rows }
  const sorted = [...rows].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  sorted.forEach((row, index) => {
    row.rawScore = row.score
    row.score = round(100 - (index / (sorted.length - 1)) * 45, 1)
  })
  return rows
}

function reasonTags (row, preset) {
  const tags = []
  if (row.roe !== null && row.roe !== undefined) tags.push(`ROE ${row.roe}%`)
  if (row.revenueYoY !== null && row.revenueYoY !== undefined) tags.push(`营收同比 ${row.revenueYoY.toFixed(1)}%`)
  if (row.pe !== null && row.pe > 0) tags.push(`PE ${round(row.pe, 2)}`)
  if (row.pb !== null && row.pb > 0) tags.push(`PB ${round(row.pb, 2)}`)
  const d20 = row.technicals?.returns?.d20
  if (Number.isFinite(d20)) tags.push(`20日 ${d20.toFixed(1)}%`)
  const rsi = row.technicals?.rsi?.rsi14
  if (Number.isFinite(rsi)) tags.push(`RSI14 ${rsi.toFixed(1)}`)
  if (row.technicals?.volume?.ratio5to20) tags.push(`量比 ${row.technicals.volume.ratio5to20}`)
  return tags.slice(0, 5)
}

export async function screen ({
  preset = 'custom', universe = 'all', criteria = [], sortBy = 'score', limit = 30,
  maxCandidates = 600, blockName = null, blockDryRun = false, config, home, signal, includeTechnical = null,
  dataSource = 'auto',
} = {}) {
  if (!PRESETS.includes(preset)) throw new BridgeError('INVALID_ARGS', `preset 必须是 ${PRESETS.join('/')}`)
  if (!UNIVERSE.includes(universe)) throw new BridgeError('INVALID_ARGS', `universe 必须是 ${UNIVERSE.join('/')}`)
  if (!['auto', 'eastmoney', 'native'].includes(dataSource)) {
    throw new BridgeError('INVALID_ARGS', 'dataSource 必须是 auto/eastmoney/native。')
  }
  // `limit` used to be silently floored (`0` → 30, `-3` → 1). Reject instead.
  const limitValue = Number(limit)
  if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 200) {
    throw new BridgeError('INVALID_ARGS', `limit 必须是 1–200 的整数，收到 ${limit}。`)
  }
  const sortKey = String(sortBy ?? 'score')
  if (!['score', 'amount', 'pct', 'marketCap'].includes(sortKey)) {
    throw new BridgeError('INVALID_ARGS', `sortBy 必须是 score/amount/pct/marketCap，收到 ${sortBy}。`)
  }
  limit = limitValue
  sortBy = sortKey
  const warnings = []
  let snapshot
  let performance
  let usedNative = dataSource === 'native'
  let snapshotError = null
  if (usedNative) {
    snapshot = await nativeSnapshot({ config, home, signal })
    performance = { rows: [], complete: false, warnings: [] }
  } else {
    try {
      ;[snapshot, performance] = await Promise.all([
        allASnapshot({ signal }),
        latestPerformance({ signal }).catch(error => ({ rows: [], complete: false, warnings: [`业绩数据不可用：${error.message}`] })),
      ])
    } catch (error) {
      if (dataSource === 'eastmoney') throw error
      snapshotError = error
      snapshot = await nativeSnapshot({ config, home, signal })
      performance = { rows: [], complete: false, warnings: [`业绩数据不可用：${error.code ?? error.message}`] }
      usedNative = true
      warnings.push(`东方财富全市场列表不可用（${error.code ?? 'HTTP_FAILED'}），已降级为原生行情快照（${snapshot.rows.length} 只）。`)
    }
  }
  if (usedNative && ['value', 'quality'].includes(preset)) {    if (snapshot.fundamentals === 'partial') {
      if (preset === 'quality') {
        warnings.push('原生快照已从财报库补齐 ROE/营收/成长/行业，quality 预设可用；PE/PB/市值仍缺失。')
      } else {
        // value normally needs PE/PB; under the partial snapshot it degrades to a
        // ROE + growth proxy instead of returning an empty page.
        warnings.push('PE/PB/市值不可用（列表接口被阻断），value 预设已降级为「ROE>0 且营收/利润同比为正」的代理筛选。')
      }
    } else {
      warnings.push(`预设 ${preset} 依赖基本面字段，当前无任何基本面数据，请改用 momentum / breakout / oversold 或技术面 custom。`)
    }
  }
  warnings.push(...(snapshot.warnings ?? []), ...(performance.warnings ?? []))
  const snapshotSource = usedNative ? 'tdx-native' : (snapshot.source === 'eastmoney-valuation' ? 'eastmoney-valuation' : 'eastmoney')
  if (snapshotSource === 'eastmoney-valuation') warnings.push('全市场行情来自东方财富 datacenter 估值快照：PE/PB/市值可用，但该报表不含成交额/换手率，相关排序或筛选会失真。')
  // A criterion that cannot be evaluated must fail loudly: silently returning
  // the whole market while the title says "filtered by PE 0-10" is worse than
  // an error. PE/PB/市值/换手 require the Eastmoney list endpoint.
  const LIST_ONLY_FIELDS = new Set(['pe', 'pb', 'marketCap', 'floatMarketCap', 'turnover', 'volumeRatio'])
  if (usedNative && snapshot.fundamentals !== true) {
    const blocked = (criteria ?? []).filter(item => LIST_ONLY_FIELDS.has(item.field))
    if (blocked.length) {
      throw new BridgeError('CRITERIA_UNAVAILABLE',
        `筛选条件 ${blocked.map(item => item.field).join('/')} 需要东方财富列表接口（当前不可用），无法按该条件筛选。`, {
          remediation: '改用 price/pct/amount/ret*/rsi14/ma20 等行情或技术面字段；或等列表接口恢复后用 dataSource=eastmoney。',
        })
    }
  }
  let rows = normalizeRows(snapshot, performance)
  const universeCount = rows.length
  rows = rows.filter(row => matchUniverse(row, universe))
  const beforeCriteria = rows.length
  for (const criterion of criteria) {
    if (TECH_FIELDS.has(criterion.field)) continue
    rows = rows.filter(row => passCriterion(row, criterion))
  }
  rows = rows.filter(row => row.price > 0)
  const fundamentalFiltered = rows.length
  // A partial snapshot has ROE/revenue/growth but no PE/PB/marketCap. Keeping
  // `value` as-is would return an empty page; degrade it to an explicit proxy.
  const presetEffective = (usedNative && snapshot.fundamentals === 'partial' && preset === 'value') ? 'value-proxy' : preset
  const technicalNeeded = includeTechnical === true
    || ['momentum', 'breakout', 'oversold'].includes(preset)
    || criteria.some(c => TECH_FIELDS.has(c.field))
  if (!technicalNeeded) {
    rows = rows.filter(row => applyPreset(row, presetEffective))
    rows = rows.map(row => ({ ...row, score: scoreRow(row, presetEffective), reasons: reasonTags(row, presetEffective) }))
    normalizeScores(rows)
    if (sortBy === 'score') rows.sort((a, b) => b.score - a.score)
    else if (sortBy === 'amount') rows.sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0))
    else if (sortBy === 'marketCap') rows.sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))
    else rows.sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0))
    const top = rows.slice(0, Math.max(1, Math.min(200, limit)))
    // "✅完整" must not be shown when the source silently lacks PE/PB/ROE.
    const hasFundamentals = rows.some(row => Number.isFinite(row.pe) || Number.isFinite(row.roe) || Number.isFinite(row.pb))
    const fundamentalsComplete = usedNative ? snapshot.fundamentals === true : hasFundamentals
    if (!fundamentalsComplete) warnings.push('本次结果缺少 PE/PB/ROE 等基本面字段，完整度按"部分数据"处理。')
    let block = null
    if (blockName && top.length) block = await createOrAddBlock({ home, name: blockName, codes: top.map(x => x.code), dryRun: blockDryRun })
    return {
      ok: true, preset, presetApplied: presetEffective, universe, technical: false, evaluated: 0, candidates: 0, matches: top.length,
      universeCount, beforeCriteria, fundamentalFiltered, rows: top,
      block, warnings: [...new Set(warnings)], asOf: nowIso(), source: snapshotSource,
      dataSource: snapshotSource, fundamentals: usedNative ? snapshot.fundamentals : true,
      complete: snapshot.complete && (performance.complete ?? true) && fundamentalsComplete,
    }
  }
  rows.sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0))
  const selected = maxCandidates > 0 ? rows.slice(0, maxCandidates) : rows
  if (selected.length < rows.length) warnings.push(`技术面计算按成交额优先抽样 ${selected.length}/${rows.length} 只；可通过 maxCandidates=0 扫描全部。`)
  const evaluated = await mapLimit(selected, Math.max(1, Math.min(12, config?.screenConcurrency ?? 6)), async row => {
    try {
      const b = await bars({ code: row.code, market: row.market }, {
        // qfq keeps MA/MACD/breakout signals comparable with tdx_analyze and
        // tdx_chart; unadjusted prices shift every indicator around ex-dates.
        config, home, count: 260, category: KLINE.DAY, adjust: 'qfq', includeLocal: false, signal,
      })
      const tech = computeTechnical(b.bars)
      const withTech = technicalRow(row, tech)
      if (criteria.length) {
        for (const c of criteria) {
          if (TECH_FIELDS.has(c.field)) {
            if (!passCriterion(withTech, c)) return { fetched: true, hit: null }
          }
        }
      }
      if (!applyPreset(withTech, presetEffective)) return { fetched: true, hit: null }
      withTech.score = scoreRow(withTech, presetEffective)
      withTech.reasons = reasonTags(withTech, presetEffective)
      return { fetched: true, hit: withTech }
    } catch (error) {
      // A cancelled screen must not be reported as an empty, successful result.
      if (signal?.aborted) throw error
      return { fetched: false, hit: null }
    }
  })
  const fetched = evaluated.filter(x => x.fetched).length
  const hits = evaluated.map(x => x.hit).filter(Boolean)
  const coverage = selected.length ? round(fetched / selected.length * 100, 1) : 0
  const sampled = selected.length < rows.length
  const universeCoverage = rows.length ? round(selected.length / rows.length * 100, 1) : 0
  if (!hits.length) warnings.push('技术面候选为空；当前参数下没有同时满足条件的证券。')
  hits.sort((a, b) => sortBy === 'pct' ? (b.pct ?? 0) - (a.pct ?? 0) : (b.rawScore ?? b.score ?? 0) - (a.rawScore ?? a.score ?? 0))
  normalizeScores(hits)
  // Sort AFTER normalisation so the requested key wins in every branch.
  if (sortBy === 'score') hits.sort((a, b) => b.score - a.score)
  else if (sortBy === 'amount') hits.sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0))
  else if (sortBy === 'marketCap') hits.sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))
  else hits.sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0))
  const top = hits.slice(0, limit)
  let block = null
  if (blockName && top.length) block = await createOrAddBlock({ home, name: blockName, codes: top.map(x => x.code), dryRun: blockDryRun })
  return {
    ok: true,
    preset,
    presetApplied: presetEffective,
    universe,
    technical: true,
    universeCount,
    beforeCriteria,
    fundamentalFiltered,
    candidates: selected.length,
    evaluated: fetched,
    matches: hits.length,
    coverage,
    sampled,
    universeCoverage,
    complete: snapshot.complete && fetched === selected.length && !sampled
      && selected.some(row => Number.isFinite(row.pe) || Number.isFinite(row.roe) || Number.isFinite(row.pb)),
    rows: top.map(row => ({
      ...row,
      technicals: row.technicals ? {
        lastClose: row.technicals.lastClose,
        ma: row.technicals.ma,
        macd: row.technicals.macd,
        rsi: row.technicals.rsi,
        boll: row.technicals.boll,
        returns: row.technicals.returns,
        volume: row.technicals.volume,
        trendScore: row.technicals.trendScore,
        momentumScore: row.technicals.momentumScore,
        alignment: row.technicals.alignment,
      } : null,
    })),
    block,
    warnings: [...new Set(warnings)],
    asOf: nowIso(),
    source: usedNative ? `${snapshotSource}+tdx` : 'eastmoney+tdx',
    dataSource: snapshotSource,
    fundamentals: usedNative ? snapshot.fundamentals : true,
  }
}

export async function createOrAddBlock ({ home, name, codes, dryRun }) {
  try {
    return await createBlock(home, { name, codes, dryRun })
  } catch (error) {
    if (error.code === 'TDX_BLOCK_EXISTS') {
      return await addToBlock(home, { block: name, codes, dryRun })
    }
    throw error
  }
}

export { PRESETS, UNIVERSE, KNOWN_FIELDS, TECH_FIELDS, applyPreset, scoreRow }
