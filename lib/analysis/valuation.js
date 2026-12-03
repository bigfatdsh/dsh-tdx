/**
 * Single source of truth for PE semantics.
 *
 * Why this module exists: the plugin reports three different PE numbers that
 * all look interchangeable to a reader — TTM (f164), dynamic/annualised (f162)
 * and static (f114). Every past incident in this repository came from one of
 * them being labelled "PE(TTM)": the analysis snapshot, the valuation score and
 * the industry-peer comparison each picked a different field, so the same stock
 * produced two different verdicts depending on which code path ran.
 *
 * Rule enforced here: a PE value never travels without its kind. Consumers must
 * compare like with like, and a missing TTM is rendered as missing — never
 * silently substituted with the dynamic value under the TTM label.
 */

export const PE_KIND = Object.freeze({ TTM: 'ttm', DYNAMIC: 'dynamic', STATIC: 'static' })

export const PE_LABEL = Object.freeze({
  [PE_KIND.TTM]: 'PE(TTM)',
  [PE_KIND.DYNAMIC]: 'PE(动态)',
  [PE_KIND.STATIC]: 'PE(静态)',
})

import { num } from '../core/util.js'

function positive (value) {
  const numeric = num(value)
  return numeric !== null && numeric > 0 ? numeric : null
}

function finiteOrNull (value) {
  // `Number(null)` is 0, which made a missing PE look like a real zero multiple
  // and made the "PE <= 0" branches unreachable for genuinely loss-making stocks.
  return num(value)
}

/**
 * Resolve every PE variant available for one security.
 * `primary` is the best available value *and* carries its own kind, so callers
 * can never print it under the wrong label.
 */
export function peProfile (detail) {
  const ttm = positive(detail?.peTtm)
  const dynamic = positive(detail?.pe)
  const staticPe = positive(detail?.peStatic)
  const primary = ttm !== null
    ? { value: ttm, kind: PE_KIND.TTM }
    : dynamic !== null
      ? { value: dynamic, kind: PE_KIND.DYNAMIC }
      : staticPe !== null
        ? { value: staticPe, kind: PE_KIND.STATIC }
        : null
  return {
    ttm,
    dynamic,
    static: staticPe,
    // Unfiltered values, for callers that must see an invalid (<= 0) multiple
    // instead of a missing one — e.g. the "PE 为负，估值失真" risk flag.
    rawTtm: finiteOrNull(detail?.peTtm),
    rawDynamic: finiteOrNull(detail?.pe),
    rawStatic: finiteOrNull(detail?.peStatic),
    // A negative multiple is a real signal (losses), not a missing value.
    // `null <= 0` is true in JS, so the null case must be excluded explicitly.
    lossMaking: (() => {
      const raw = finiteOrNull(detail?.peTtm) ?? finiteOrNull(detail?.pe) ?? finiteOrNull(detail?.peStatic)
      return raw !== null && raw <= 0
    })(),
    primary,
    primaryKind: primary?.kind ?? null,
    primaryLabel: primary ? PE_LABEL[primary.kind] : 'PE',
    ttmAvailable: ttm !== null,
    // A TTM value that also has a dynamic sibling is the only case where the
    // "6.60（动态 6.32）" two-number form is truthful.
    dynamicDiffers: ttm !== null && dynamic !== null && dynamic !== ttm,
  }
}

/**
 * Median PE for a peer group, kept per-kind. Callers must pass the same kind
 * they intend to compare against; `best` exists only for display.
 */
export function peerPeStats (peers) {
  const ttm = []
  const dynamic = []
  for (const peer of peers ?? []) {
    const t = positive(peer?.peTtm)
    if (t !== null) ttm.push(t)
    const d = positive(peer?.pe)
    if (d !== null) dynamic.push(d)
  }
  return {
    ttm: ttm.length ? median(ttm) : null,
    dynamic: dynamic.length ? median(dynamic) : null,
    ttmCoverage: ttm.length,
    dynamicCoverage: dynamic.length,
  }
}

/**
 * Compare a security's PE against a peer median **of the same kind**.
 * Returns null instead of comparing TTM against dynamic — that mismatch is the
 * bug this module was written to prevent.
 */
export function comparablePe (selfProfile, peerStats) {
  if (!selfProfile) return null
  if (selfProfile.ttm !== null && peerStats?.ttm !== null && peerStats?.ttm !== undefined) {
    return { self: selfProfile.ttm, peer: peerStats.ttm, kind: PE_KIND.TTM }
  }
  if (selfProfile.dynamic !== null && peerStats?.dynamic !== null && peerStats?.dynamic !== undefined) {
    return { self: selfProfile.dynamic, peer: peerStats.dynamic, kind: PE_KIND.DYNAMIC }
  }
  return null
}

function median (values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
