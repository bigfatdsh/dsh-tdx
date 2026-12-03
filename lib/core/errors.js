/** Typed, user-actionable bridge failures. */

export class BridgeError extends Error {
  /**
   * @param {string} code stable machine code
   * @param {string} message concise Chinese message
   * @param {{remediation?: string, retryable?: boolean, details?: unknown, cause?: unknown}} [options]
   */
  constructor (code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'BridgeError'
    this.code = code
    this.remediation = options.remediation ?? ''
    this.retryable = options.retryable ?? false
    this.details = options.details
  }

  toJSON () {
    return {
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details }),
    }
  }
}

export function asBridgeError (error, fallbackCode = 'TDX_UNEXPECTED') {
  if (error instanceof BridgeError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new BridgeError(fallbackCode, message, { cause: error })
}

/**
 * Convert any failure into the common public result shape. No failure is
 * swallowed: the code, remediation, and retryability reach the model.
 */
export function failureResult (error, extra = {}) {
  const e = asBridgeError(error)
  return {
    ok: false,
    error: e.toJSON(),
    warnings: [],
    ...extra,
  }
}
