/**
 * Lossless-JSON normalisation for tool results.
 *
 * DSH rejects a tool result that is not lossless JSON — `undefined`, `NaN`,
 * `Infinity`, functions, symbols and cycles have no JSON representation, and the
 * whole result is refused with "value is not lossless JSON". The classic cause
 * is an optional field written as `field: condition ? value : undefined`, which
 * is invisible until the condition flips. `tdx_doctor` failed exactly that way
 * once the local daily data turned fresh (`stale=false` → `remediation:
 * undefined`), i.e. the healthier the system, the more broken the health check.
 *
 * Normalise once at the tool boundary instead of policing every object literal.
 */
export function toLossless (value, seen = new WeakSet()) {
  const normalised = normalise(value, seen)
  // Belt and braces: a JSON round trip is by definition lossless JSON. It also
  // normalises `-0` (JSON.stringify(-0) === "0") and fills array holes with
  // null, which DSH rejects even though Number.isFinite(-0) is true.
  try {
    return JSON.parse(JSON.stringify(normalised))
  } catch {
    return normalised
  }
}

function normalise (value, seen) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (type === 'bigint') return Number(value)
  if (type !== 'object') return undefined // undefined / function / symbol
  if (value instanceof Date) return value.toISOString()
  if (seen.has(value)) return undefined // cycle
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      // `map` skips holes; DSH compares ownKeys.length with length+1, so every
      // index must be materialised.
      return Array.from({ length: value.length }, (_unused, index) => {
        const item = normalise(value[index], seen)
        return item === undefined ? null : item
      })
    }
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const result = normalise(item, seen)
      if (result !== undefined) out[key] = result
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * Strict check mirroring the DSH rule: no `-0`, no sparse arrays, no undefined,
 * no non-finite numbers, no cycles.
 */
export function isStrictJson (value, seen = new WeakSet()) {
  if (value === null) return true
  const type = typeof value
  if (type === 'string' || type === 'boolean') return true
  if (type === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (type !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length) return false
      return value.every(item => isStrictJson(item, seen))
    }
    return Object.values(value).every(item => isStrictJson(item, seen))
  } finally {
    seen.delete(value)
  }
}

/** True when `value` survives a JSON round trip unchanged in shape. */
export function isLossless (value) {
  try {
    JSON.stringify(value)
    return true
  } catch {
    return false
  }
}
