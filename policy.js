/**
 * Preset-scoped tool policy for the merged `dsh-tdx` bundle.
 *
 * The preset owns a curated set of scoped tools (web/read_image/skill/todo/
 * ask_user/present). The only Host-global tools this analyst needs are the
 * TDX bridge tools, so the policy removes every other global tool.
 *
 * The allow-list is NOT duplicated here: `lib/tools/index.js` owns the tool
 * roster, so adding or renaming a bridge tool can never leave the preset
 * silently under- or over-privileged. If the bridge row is absent or was not
 * activated yet, preset activation fails loudly instead of leaving an
 * under-equipped "TDX" analyst.
 */
import { toolNames } from './lib/tools/index.js'

export const inject = ['tools']

export const name = 'tdx-analyst-policy'

export const TDX_TOOLS = toolNames

export function apply (ctx) {
  const get = typeof ctx.tools?.get === 'function' ? ctx.tools.get.bind(ctx.tools) : null
  if (!get) throw new Error('[tdx-analyst] tools.get is unavailable; cannot verify the bridge toolset')
  const missing = TDX_TOOLS.filter(toolName => !get(toolName))
  if (missing.length) {
    throw new Error(
      `[tdx-analyst] 需要已安装并启用的 dsh-tdx 插件（bundle: dsh-tdx）。缺少工具：${missing.join(', ')}。`
      + '请先在 Plugins 中安装/启用 dsh-tdx；若刚安装或刚升级，请重启一次 DSH 让新 bundle 激活后再选择本预设。',
    )
  }
  const restrict = () => ctx.tools.restrict({ allow: TDX_TOOLS })
  if (typeof ctx.effect === 'function') {
    ctx.effect(restrict)
    return
  }
  // Hosts without ctx.effect (older runtimes, test harnesses) used to crash
  // the preset. The restriction is the whole point of the policy, so apply it
  // now instead of deferring it to teardown, and undo it on dispose if the
  // tools service hands back a disposer.
  const undo = restrict()
  if (typeof undo === 'function' && typeof ctx.on === 'function') ctx.on('dispose', undo)
}
