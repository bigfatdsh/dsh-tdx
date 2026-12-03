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

export const inject = ['tools']

export const name = 'tdx-bridge'

export function apply (ctx, rawConfig = {}) {
  const config = createConfig(rawConfig)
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
    throw new Error('dsh-tdx requires the DSH tools service')
  }

  const registered = []
  try {
    for (const tool of tools) {
      registered.push(ctx.tools.register(tool))
    }
  } catch (error) {
    for (const dispose of registered) {
      try { dispose() } catch { /* keep the original registration error */ }
    }
    throw error
  }

  const cleanup = () => {
    for (const dispose of registered.splice(0)) {
      try { dispose() } catch { /* teardown must not throw */ }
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
  if (skills?.register) {
    try {
      const register = () => skills.register({
        name: SKILL.name,
        description: SKILL.description,
        whenToUse: SKILL.whenToUse,
        source: 'runtime',
        content: SKILL.content,
      })
      if (typeof ctx.effect === 'function') ctx.effect(() => {
        const dispose = register()
        return () => dispose()
      })
      else register()
    } catch {
      // Skill contribution is optional; the tools remain usable.
    }
  }
}
