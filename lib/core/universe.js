/**
 * Shared universe and concurrency primitives.
 *
 * Both screening paths (`tdx_screen` on a live snapshot, `tdx_range` on local
 * files) must answer "what counts as SH / SZ / main board / GEM / STAR / ST"
 * identically. Before this module existed each tool carried its own copy, and
 * the snapshot copy compared `row.board` — a field the Eastmoney rows do not
 * carry — so `universe: "main"` silently matched nothing. One implementation,
 * one semantic.
 */
import { boardOf, isSTName } from './codes.js'
import { BridgeError } from './errors.js'

export { isSTName }

export const UNIVERSE = Object.freeze(['all', 'sh', 'sz', 'bj', 'main', 'gem', 'star', 'excludeST'])

export function assertUniverse (universe) {
  if (!UNIVERSE.includes(universe)) {
    throw new BridgeError('INVALID_ARGS', `universe 必须是 ${UNIVERSE.join('/')}`)
  }
  return universe
}

/** ST / delisting-pending names (`*ST`, `ST`, `退`). */
/**
 * Match one row against a universe filter.
 * Works for snapshot rows (which may carry `board`) and native/local rows
 * (which only carry `code`/`market`) by deriving the board when needed.
 */
export function matchUniverse (row, universe) {
  if (!universe || universe === 'all') return true
  if (universe === 'excludeST') return !isSTName(row?.name)
  const market = row?.market
  const code = String(row?.code ?? '')
  const board = row?.board || boardOf(code, market)
  switch (universe) {
    case 'sh': return market === 1
    case 'sz': return market === 0
    case 'bj': return market === 2
    case 'main': return board === '主板'
    case 'gem': return board === '创业板'
    case 'star': return board === '科创板'
    default: return true
  }
}

/**
 * Bounded-concurrency map. Returns results in input order; the first thrown
 * error aborts the remaining work through the returned rejection.
 */
export async function mapLimit (items, limit, fn) {
  const out = new Array(items.length)
  // A NaN/Infinity limit (hand-edited config) used to spawn zero workers and
  // return an array full of holes.
  const numeric = Number(limit)
  const workerCount = Number.isFinite(numeric) ? Math.max(1, Math.min(Math.floor(numeric), items.length)) : Math.min(6, items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, workerCount) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}
