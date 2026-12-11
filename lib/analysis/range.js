/**
 * Historical-window statistics over local daily bars.
 *
 * This is the piece the snapshot screener could not provide: for an arbitrary
 * date window it answers "where is the price inside its own 2020–2022 range",
 * "how deep was the drawdown", "how much did it return" — for the entire
 * universe, from the local files, without a per-stock tool call.
 */
import { BridgeError } from '../core/errors.js'
import { num, round } from '../core/util.js'

/** Numeric row fields usable in `criteria`. */
export const RANGE_FIELDS = Object.freeze([
  'price', 'localClose', 'high', 'low', 'rangePct', 'returnPct', 'drawdownPct',
  'positionPct', 'maxDrawdownPct', 'avgAmount', 'bars', 'volatilityPct',
])

/** Text row fields usable in `criteria` (eq / in only). */
export const TEXT_FIELDS = Object.freeze(['code', 'name'])

export const SORT_FIELDS = Object.freeze([
  'returnPct', 'drawdownPct', 'positionPct', 'maxDrawdownPct', 'rangePct',
  'price', 'high', 'low', 'avgAmount', 'bars', 'volatilityPct',
])

export const OPS = Object.freeze(['gt', 'gte', 'lt', 'lte', 'between', 'eq', 'in'])

function pct (value) {
  return Number.isFinite(value) ? round(value, 2) : null
}

/**
 * Compute the window statistics of an ascending bar array.
 *
 * Returns null for an empty window. `positionPct` places the last close inside
 * `[low, high]` (0 = at the window low, 100 = at the window high);
 * `drawdownPct` is the last close relative to the window high (≤ 0);
 * `maxDrawdownPct` is the deepest peak-to-trough move of closes inside the
 * window (≤ 0).
 */
export function windowStats (bars, { price = null } = {}) {
  if (!Array.isArray(bars) || !bars.length) return null
  const first = bars[0]
  const last = bars[bars.length - 1]
  let high = -Infinity
  let low = Infinity
  let highDate = null
  let lowDate = null
  let amountSum = 0
  let amountCount = 0
  let peak = -Infinity
  let maxDrawdown = 0
  let prevClose = null
  let maxJump = 0
  let returnSum = 0
  let returnSqSum = 0
  let returnCount = 0

  for (const bar of bars) {
    const barHigh = Number(bar.high)
    const barLow = Number(bar.low)
    const close = Number(bar.close)
    if (Number.isFinite(barHigh) && barHigh > high) { high = barHigh; highDate = bar.date }
    if (Number.isFinite(barLow) && barLow > 0 && barLow < low) { low = barLow; lowDate = bar.date }
    if (Number.isFinite(bar.amount) && bar.amount > 0) { amountSum += bar.amount; amountCount += 1 }
    if (Number.isFinite(close) && close > 0) {
      if (prevClose > 0) {
        const change = Math.log(close / prevClose)
        returnSum += change
        returnSqSum += change * change
        returnCount += 1
      }
      prevClose = close
      if (close > peak) peak = close
      if (peak > 0) {
        const drawdown = (close / peak - 1) * 100
        if (drawdown < maxDrawdown) maxDrawdown = drawdown
      }
    }
  }
  // A >35% single-day move cannot come from normal A-share limits: it is almost
  // always an ex-rights event, and it makes the raw (unadjusted) series
  // incomparable with the latest price.
  for (let i = 1; i < bars.length; i++) {
    const before = Number(bars[i - 1].close)
    const now = Number(bars[i].close)
    if (!(before > 0) || !(now > 0)) continue
    const jump = Math.abs(now / before - 1) * 100
    if (jump > maxJump) maxJump = jump
  }

  const firstClose = Number(first.close)
  const localClose = Number(last.close)
  const lastPrice = Number.isFinite(price) && price > 0 ? price : localClose
  const span = high > 0 && low > 0 && high > low ? high - low : null
  const volatility = returnCount > 1
    ? Math.sqrt(Math.max(0, returnSqSum / returnCount - (returnSum / returnCount) ** 2)) * Math.sqrt(252) * 100
    : null

  return {
    bars: bars.length,
    firstDate: first.date,
    lastDate: last.date,
    firstClose: pct(firstClose),
    localClose: pct(localClose),
    price: pct(lastPrice),
    high: Number.isFinite(high) ? round(high, 3) : null,
    highDate,
    low: Number.isFinite(low) ? round(low, 3) : null,
    lowDate,
    rangePct: high > 0 && low > 0 ? pct((high / low - 1) * 100) : null,
    returnPct: firstClose > 0 ? pct((lastPrice / firstClose - 1) * 100) : null,
    drawdownPct: high > 0 ? pct((lastPrice / high - 1) * 100) : null,
    positionPct: span ? pct((lastPrice - low) / span * 100) : null,
    positionStatus: span ? (lastPrice < low ? 'below' : lastPrice > high ? 'above' : 'inside') : null,
    maxDrawdownPct: pct(maxDrawdown),
    maxJumpPct: pct(maxJump),
    suspectAdjust: maxJump > 35,
    avgAmount: amountCount ? round(amountSum / amountCount, 2) : null,
    volatilityPct: pct(volatility),
  }
}

/** Recompute price-dependent fields against a fresher price (e.g. a live quote). */
export function withPrice (row, price) {
  const high = Number(row.high)
  const low = Number(row.low)
  const first = Number(row.firstClose)
  const span = high > 0 && low > 0 && high > low ? high - low : null
  return {
    ...row,
    price: pct(price),
    drawdownPct: high > 0 ? pct((price / high - 1) * 100) : null,
    positionPct: span ? pct((price - low) / span * 100) : null,
    positionStatus: span ? (price < low ? 'below' : price > high ? 'above' : 'inside') : null,
    returnPct: first > 0 ? pct((price / first - 1) * 100) : null,
  }
}

/** Evaluate one `{field, op, value}` criterion against a row. */
export function passCriterion (row, criterion) {
  const { field, op = 'gte', value } = criterion ?? {}
  if (!field) throw new BridgeError('INVALID_ARGS', 'criteria 缺少 field')
  if (!OPS.includes(op)) throw new BridgeError('INVALID_ARGS', `criteria op 必须是 ${OPS.join('/')}`)

  if (TEXT_FIELDS.includes(field)) {
    const text = String(row[field] ?? '')
    if (op === 'eq') return text === String(value)
    if (op === 'in') return Array.isArray(value) && value.map(String).includes(text)
    throw new BridgeError('INVALID_ARGS', `${field} 只支持 eq/in`)
  }
  if (!RANGE_FIELDS.includes(field)) {
    throw new BridgeError('INVALID_ARGS', `未知字段 ${field}；可用：${RANGE_FIELDS.join('/')} 或 ${TEXT_FIELDS.join('/')}`)
  }

  const actual = Number(row[field])
  if (!Number.isFinite(actual)) return false
  const target = typeof value === 'object' && value !== null ? value : Number(value)
  switch (op) {
    case 'gt': return actual > Number(target)
    case 'gte': return actual >= Number(target)
    case 'lt': return actual < Number(target)
    case 'lte': return actual <= Number(target)
    case 'eq': return actual === Number(target)
    case 'between': return Array.isArray(target) && actual >= Number(target[0]) && actual <= Number(target[1])
    case 'in': return Array.isArray(target) && target.map(Number).includes(actual)
    default: return false
  }
}

function show (value) {
  return typeof value === 'string' ? `"${value}"` : String(value)
}

const CRITERIA_HINT = `例如 [{"field":"drawdownPct","op":"lt","value":-40}]；字段：${RANGE_FIELDS.join('/')}，另支持 code/name（仅 eq/in）；比较符：${OPS.join('/')}。`

/**
 * Validate `criteria` before any I/O.
 *
 * The checks used to live in `passCriterion`, i.e. they ran once per row and
 * only after the whole universe had been scanned: an unknown field cost a full
 * scan before it was reported, and against an empty pool it was never reported
 * at all.
 */
export function assertCriteria (criteria) {
  if (criteria === undefined || criteria === null) return
  if (!Array.isArray(criteria)) {
    throw new BridgeError('INVALID_ARGS', `criteria 必须是数组，收到 ${show(criteria)}。`, { remediation: CRITERIA_HINT })
  }
  criteria.forEach((criterion, index) => {
    const where = `criteria[${index}]`
    if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion)) {
      throw new BridgeError('INVALID_ARGS', `${where} 必须是 {field, op, value} 对象。`, { remediation: CRITERIA_HINT })
    }
    const { field, op = 'gte', value } = criterion
    if (!RANGE_FIELDS.includes(field) && !TEXT_FIELDS.includes(field)) {
      throw new BridgeError('INVALID_ARGS', `${where} 未知字段 ${show(field)}；可用：${RANGE_FIELDS.join('/')} 或 ${TEXT_FIELDS.join('/')}（仅 eq/in）。`, { remediation: CRITERIA_HINT })
    }
    if (!OPS.includes(op)) {
      throw new BridgeError('INVALID_ARGS', `${where} op 必须是 ${OPS.join('/')}，收到 ${show(op)}。`, { remediation: CRITERIA_HINT })
    }
    if (value === undefined || value === null) {
      throw new BridgeError('INVALID_ARGS', `${where} 缺少 value。`, { remediation: CRITERIA_HINT })
    }
    if (TEXT_FIELDS.includes(field)) {
      if (op === 'in' && !Array.isArray(value)) {
        throw new BridgeError('INVALID_ARGS', `${where} 的 ${field} 用 in 时 value 必须是数组。`, { remediation: CRITERIA_HINT })
      }
      if (op !== 'in' && typeof value !== 'string' && typeof value !== 'number') {
        throw new BridgeError('INVALID_ARGS', `${where} 的 ${field} 只支持 eq/in（字符串或数字）。`, { remediation: CRITERIA_HINT })
      }
      return
    }
    if (op === 'between') {
      if (!Array.isArray(value) || value.length !== 2 || value.some(item => num(item) === null)) {
        throw new BridgeError('INVALID_ARGS', `${where} 的 between 需要 [low, high] 两个数字。`, { remediation: CRITERIA_HINT })
      }
      if (num(value[0]) > num(value[1])) {
        throw new BridgeError('INVALID_ARGS', `${where} 的 between 下界 ${value[0]} 大于上界 ${value[1]}。`, { remediation: CRITERIA_HINT })
      }
      return
    }
    if (op === 'in') {
      if (!Array.isArray(value) || !value.length || value.some(item => num(item) === null)) {
        throw new BridgeError('INVALID_ARGS', `${where} 的 in 需要非空数字数组。`, { remediation: CRITERIA_HINT })
      }
      return
    }
    if (num(value) === null) {
      throw new BridgeError('INVALID_ARGS', `${where} 的 value 必须是数字，收到 ${show(value)}。`, { remediation: CRITERIA_HINT })
    }
  })
}

export function applyCriteria (rows, criteria = []) {
  const list = criteria ?? []
  assertCriteria(list)
  if (!list.length) return rows
  return rows.filter(row => list.every(criterion => passCriterion(row, criterion)))
}

/** Sort by one of SORT_FIELDS; rows without the field always come last. */
export function sortRows (rows, { sortBy = 'returnPct', order = 'desc' } = {}) {
  if (!SORT_FIELDS.includes(sortBy)) {
    throw new BridgeError('INVALID_ARGS', `sortBy 必须是 ${SORT_FIELDS.join('/')}`)
  }
  const direction = order === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const av = Number(a[sortBy])
    const bv = Number(b[sortBy])
    const aOk = Number.isFinite(av)
    const bOk = Number.isFinite(bv)
    if (!aOk && !bOk) return 0
    if (!aOk) return 1
    if (!bOk) return -1
    return (av - bv) * direction
  })
}
