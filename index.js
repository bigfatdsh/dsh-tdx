/**
 * dsh-tdx — Host entry point (bundle row `tdx-bridge`).
 *
 * This module is the tool half of the merged bundle; `policy.js` is the
 * preset half and is mounted by the `preset-tdx-analyst` row. Both halves share
 * `lib/`, and `lib/tools/index.js` is the single source of truth for the tool
 * roster that the preset allow-list derives from.
 *
 * The plugin deliberately uses only the documented `ctx.tools.register`
 * contract and optional `ctx.get('skills')` service. It imports no DSH helper
 * internals, so a DSH upgrade that changes defineTool/executor internals cannot
 * keep the bridge from activating; tool failures surface as structured values.
 */
import { setRuntime } from './lib/runtime.js'
import { createConfig } from './lib/core/config.js'
import { locateTdx, PACKAGE_JSON, PLUGIN_VERSION } from './lib/core/paths.js'
import { disposePool } from './lib/tdx/provider.js'
import { tools } from './lib/tools/index.js'
import { SKILL } from './lib/skill.js'
import { BridgeError } from './lib/core/errors.js'

export const inject = ['tools']

export const name = 'tdx-bridge'

/**
 * Activation-time problem that must not stop the tools from mounting. These
 * used to be swallowed silently, which left the model (and the user) without
 * any clue that the workflow skill was missing.
 */
function warn (message, error) {
  const detail = error?.message ? `：${error.message}` : ''
  console.warn(`[dsh-tdx] ${message}${detail}`)
}

export function apply (ctx, rawConfig = {}) {
  let config
  try {
    config = createConfig(rawConfig)
  } catch (error) {
    throw new BridgeError('TDX_DATA_DIR_UNWRITABLE', '插件数据目录不可写，dsh-tdx 无法激活。', {
      cause: error,
      remediation: '检查 %USERPROFILE%\\.dsh\\tdx-bridge（或 DSH_TDX_DATA 指向的目录）的写权限；该目录只存放缓存、备份和日志。',
    })
  }
  let home = null
  try {
    home = locateTdx({ config, probeProcess: false })
  } catch {
    // Activation must not fail when TDX is temporarily uninstalled/moved.
    // tdx_doctor and the first data tool will report the precise failure.
    home = null
  }
  setRuntime({ config, home, version: PLUGIN_VERSION, packageName: PACKAGE_JSON.name })

  if (!ctx?.tools?.register) {
    throw new BridgeError('TDX_TOOLS_UNAVAILABLE', 'dsh-tdx 需要 DSH 的 tools 服务（ctx.tools.register）。')
  }

  const registered = []
  try {
    for (const tool of tools) {
      registered.push(ctx.tools.register(tool))
    }
  } catch (error) {
    for (const dispose of registered.splice(0)) {
      try { if (typeof dispose === 'function') dispose() } catch { /* keep the original registration error */ }
    }
    throw error
  }

  const cleanup = () => {
    for (const dispose of registered.splice(0)) {
      try { if (typeof dispose === 'function') dispose() } catch { /* teardown must not throw */ }
    }
    disposePool()
  }

  // Register teardown through the owning context. Both forms are accepted by
  // Cordis; prefer effect() when present.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup)
  }

  const skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  if (!skills?.register) {
    warn(`未找到 skills 服务，技能 ${SKILL.name} 未注册（工具不受影响）`)
    return
  }
  const register = () => {
    try {
      return skills.register({
        name: SKILL.name,
        description: SKILL.description,
        whenToUse: SKILL.whenToUse,
        source: 'runtime',
        content: SKILL.content,
      })
    } catch (error) {
      // Skill contribution is optional; the tools remain usable.
      warn(`技能 ${SKILL.name} 注册失败，工具仍可用`, error)
      return null
    }
  }
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const dispose = register()
        return typeof dispose === 'function' ? () => dispose() : undefined
      })
    } else {
      register()
    }
  } catch (error) {
    warn(`技能 ${SKILL.name} 注册流程异常，工具仍可用`, error)
  }
}
