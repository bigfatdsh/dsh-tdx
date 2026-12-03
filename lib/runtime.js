import { BridgeError } from './core/errors.js'

let state = null

export function setRuntime (runtime) {
  state = runtime
}

export function getRuntime () {
  if (!state) throw new BridgeError('TDX_RUNTIME_NOT_READY', 'TDX bridge runtime is not initialized', { retryable: true })
  return state
}

export function tryRuntime () {
  return state
}
