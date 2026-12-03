import { bridgeTool, warningsBlock, metaLine, DISCLAIMER, mdPath } from './common.js'
import { uiStatus, uiFocus, uiKeys, uiScreenshot, uiClipboard, openExternal, UI_PRESETS, UI_PRESET_NOTES } from '../tdx/desktop.js'
import { parseSymbol } from '../core/codes.js'
import { nowIso } from '../core/util.js'

export const uiTool = bridgeTool({
  name: 'tdx_ui',
  description: 'Control the running Windows TDX client: process/window status, screenshot (PrintWindow, no other windows), focus, SendKeys, clipboard, and open a Xueqiu/other URL in the default browser. Screenshots are saved under the plugin data directory and can be inspected with read_image. Presets encode TDX function paths (quote, kline, F10). UI actions can change focus; screenshot restores a minimized window afterwards.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'screenshot', 'focus', 'keys', 'preset', 'open', 'clipboard'], description: 'UI operation.' },
      preset: { type: 'string', enum: ['quote', 'kline', 'minute', 'f10', 'finance', 'news', 'back', 'refresh'], description: 'Function path for action=preset.' },
      code: { type: 'string', description: 'Symbol for action=preset.' },
      keys: { type: 'string', description: 'SendKeys sequence for action=keys, e.g. "{F5}" or "600000{ENTER}". Max 200 chars.' },
      url: { type: 'string', description: 'HTTP(S) URL for action=open.' },
      name: { type: 'string', description: 'Optional screenshot filename suffix.' },
      keepRestored: { type: 'boolean', description: 'Do not re-minimize a window that was minimized. Default false.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  timeoutMs: 45_000,
  async execute (args) {
    const action = args.action
    if (action === 'status') return { ok: true, ...(await uiStatus()), asOf: nowIso() }
    if (action === 'focus') return { ok: true, ...(await uiFocus()), asOf: nowIso() }
    if (action === 'screenshot') return { ok: true, ...(await uiScreenshot({ name: args.name, keepRestored: Boolean(args.keepRestored) })), asOf: nowIso() }
    if (action === 'clipboard') return { ok: true, ...(await uiClipboard()), asOf: nowIso() }
    if (action === 'open') {
      if (!args.url) return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=open 需要 url。' }, warnings: [] }
      return { ok: true, ...(await openExternal(args.url)), asOf: nowIso() }
    }
    if (action === 'preset') {
      const fn = UI_PRESETS[args.preset]
      if (!fn) return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=preset 需要 preset（quote/kline/minute/f10/finance/news/back/refresh）' }, warnings: [] }
      // quote/back/refresh are page-level shortcuts and need no symbol.
      const needsCode = !['quote', 'back', 'refresh'].includes(args.preset)
      if (needsCode && !args.code) {
        return { ok: false, error: { code: 'INVALID_ARGS', message: `preset=${args.preset} 需要 code（6 位证券代码）。` }, warnings: [] }
      }
      const symbol = args.code ? parseSymbol(args.code) : null
      const keys = fn(symbol ? symbol.code : '')
      const result = await uiKeys(keys, { keepRestored: Boolean(args.keepRestored) })
      const note = UI_PRESET_NOTES[args.preset]
      return { ok: true, ...result, preset: args.preset, code: symbol?.code ?? null, keys, warnings: note ? [note] : [], asOf: nowIso() }
    }
    if (action === 'keys') {
      if (!args.keys) return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=keys 需要 keys。' }, warnings: [] }
      return { ok: true, ...(await uiKeys(args.keys, { keepRestored: Boolean(args.keepRestored) })), asOf: nowIso() }
    }
    return { ok: false, error: { code: 'INVALID_ARGS', message: `未知 action：${action}` }, warnings: [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## UI 操作未完成\n\n**${value.error.code}**：${value.error.message}`
    if (value.screenshot) {
      const s = value.screenshot
      return [
        '# 通达信窗口截图',
        '',
        `- 窗口：${value.title ?? '—'}（PID ${value.pid ?? '—'}）`,
        `- 图片：${s.path}`,
        `- 尺寸：${s.width}×${s.height}；捕获方式：${s.mode}；最小化：${s.wasMinimized ? '是' : '否'}；已恢复最小化：${s.remiminized ? '是' : '否'}`,
        '',
        `![通达信窗口](${mdPath(s.path)})`,
        '',
        '> 如果需要在分析中使用截图内容，请再调用 read_image 读取该路径。',
        '',
        metaLine(value),
      ].join('\n')
    }
    if (value.title !== undefined && value.pid !== undefined && value.hwnd !== undefined) {
      return [
        '# 通达信窗口状态',
        '',
        `- 进程：PID ${value.pid}；窗口句柄：${value.hwnd}`,
        `- 标题：${value.title || '—'}`,
        `- 最小化：${value.minimized ? '是' : '否'}；前台：${value.foreground ? '是' : '否'}`,
        `- 版本：${value.version ?? '—'}；路径：${value.path ?? '—'}`,
        metaLine(value),
      ].join('\n')
    }
    if (value.sent) {
      return `## 已发送按键\n\n- 序列：\`${value.sent}\`\n- 窗口：${value.title ?? '—'}\n- 操作前最小化：${value.wasMinimized ? '是' : '否'}\n\n${metaLine(value)}`
    }
    if (value.opened) return `## 已打开链接\n\n${value.opened}\n\n${metaLine(value)}`
    if (value.action === 'get') return `## 剪贴板内容\n\n\`\`\`\n${value.text || ''}\n\`\`\``
    return `\`\`\`json\n${JSON.stringify(value, null, 2).slice(0, 8000)}\n\`\`\``
  },
})
