/**
 * Deadline and cancellation primitives shared by every layer of the bridge.
 *
 * Why this module exists
 * ----------------------
 * DSH enforces tool timeouts *cooperatively*: the tool-call timeout policy sets
 * a deadline and maps it to `TOOL_TIMEOUT` only after the tool itself returns.
 * It never races or abandons the tool promise. A tool that waits forever — in a
 * pool queue, on a socket, or on a cached promise — therefore never returns, and
 * no outer deadline can rescue it: the only recovery is restarting the host.
 *
 * The rule this module encodes: every wait the plugin performs is bounded, and a
 * bound must *abort the underlying work*, not merely stop waiting for it, so a
 * timed-out call can never leave a connection, waiter or promise wedged.
 *
 * Keep all budgets here so they are visible in one place and can be asserted by
 * `scripts/selfcheck.mjs`.
 */
import { BridgeError } from './errors.js'

/** Central time budget table (milliseconds). */
export const BUDGET = Object.freeze({
  /** Hard ceiling for one tool call, enforced inside `bridgeTool`. */
  toolMs: 90_000,
  /** Maximum time a caller may wait for a pooled TDX connection. */
  poolWaitMs: 8_000,
  /** One 7709 request/response round-trip on an established socket. */
  requestMs: 9_000,
  /** One connect sweep across candidate hosts (keeps room for the fallback). */
  connectMs: 10_000,
  /** Whole native-first attempt before falling back to Eastmoney. */
  nativeAttemptMs: 15_000,
  /** The Eastmoney name index (used for display names only). */
  nameIndexMs: 20_000,
})

/**
 * Turn an abort into a typed, non-retryable failure.
 * A host deadline or user cancellation must never be retried automatically.
 */
export function abortError (signal, code = 'TDX_ABORTED') {
  const reason = signal?.reason
  if (reason instanceof BridgeError) return reason
  // A DOMException reason carries the English browser string "This operation
  // was aborted", which used to surface verbatim in the Chinese envelope. Keep
  // a reason message only when it already reads as Chinese.
  const text = reason instanceof Error ? String(reason.message ?? '') : ''
  const message = /[\u4e00-\u9fff]/.test(text) ? text : '调用已取消（宿主超时或用户中断）。'
  return new BridgeError(code, message, {
    retryable: false,
    cause: reason,
    remediation: '重新发起调用；若反复超时，先运行 tdx_doctor 检查数据源与连接池。',
  })
}

/** Throw the standard abort failure when the signal is already aborted. */
export function throwIfAborted (signal, code = 'TDX_ABORTED') {
  if (signal?.aborted) throw abortError(signal, code)
  return signal
}

/**
 * Race `task` against a deadline (and optionally an AbortSignal).
 *
 * - The returned promise rejects with a `BridgeError` when the deadline fires.
 * - The losing promise keeps a rejection handler attached, so a late failure is
 *   never reported as an unhandled rejection.
 * - `onTimeout` runs synchronously when the deadline fires; pass the abort
 *   controller's `abort` there to cancel the underlying socket work.
 * - With `ms <= 0` and no signal the task is returned untouched.
 */
export function withTimeout (task, ms, {
  signal,
  code = 'TDX_TIMEOUT',
  message,
  remediation = '',
  onTimeout,
} = {}) {
  const bounded = Number(ms) > 0
  if (!bounded && !signal) return task
  if (!bounded && signal?.aborted) return Promise.reject(abortError(signal))

  let timer = null
  let onAbort = null
  const guard = new Promise((_resolve, reject) => {
    if (bounded) {
      timer = setTimeout(() => {
        try { onTimeout?.() } catch { /* cancellation is best effort */ }
        reject(new BridgeError(code, message ?? `操作超过 ${ms}ms 未返回，已中止等待。`, { retryable: true, remediation }))
      }, ms)
    }
    if (signal) {
      if (signal.aborted) {
        reject(abortError(signal))
        return
      }
      onAbort = () => reject(abortError(signal))
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })

  const outcome = Promise.resolve(task)
  // Both racers get an explicit handler: the loser must not surface later.
  outcome.catch(() => {})
  guard.catch(() => {})

  return Promise.race([outcome, guard]).finally(() => {
    if (timer) clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

/**
 * A budgeted `AbortController` for work that has no caller-provided signal
 * (for example a cached background fetch).
 */
export function budgetController (ms, label = 'operation') {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    const error = new BridgeError('TDX_TIMEOUT', `${label} 超过 ${ms}ms，已取消。`, { retryable: true })
    try { controller.abort(error) } catch { controller.abort() }
  }, ms)
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    dispose: () => clearTimeout(timer),
  }
}
