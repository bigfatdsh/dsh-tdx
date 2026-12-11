import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { BridgeError } from '../core/errors.js'
import { ensureDir, randomId, shanghaiDateKey } from '../core/util.js'
import { DATA_DIRS, tdxProcessInfo } from '../core/paths.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'tdx-ui.ps1')

const PROCESS_REMEDIATION = '先启动通达信客户端并登录，再重试 UI 操作；本地数据与板块编辑不依赖客户端进程。'

/**
 * Raw helper errors → typed, Chinese, actionable failures. The helper speaks
 * English over JSON; an unmapped reason must never reach the user as the
 * message, it only stays in `details` for diagnosis.
 */
const UI_ERRORS = {
  'TdxW.exe is not running': { code: 'TDX_UI_FAILED', message: '通达信客户端（TdxW.exe）未运行。', remediation: PROCESS_REMEDIATION },
  'TdxW.exe has no main window': {
    code: 'TDX_UI_FAILED',
    message: '通达信客户端已启动，但还没有主窗口（可能仍在初始化或已最小化到托盘）。',
    remediation: '等待主窗口出现（或从系统托盘恢复窗口）后重试；本地数据与板块编辑不依赖客户端进程。',
  },
  'TdxW.exe is not the foreground window': {
    code: 'TDX_UI_NOT_FOREGROUND',
    message: '通达信窗口未能切到前台，已取消操作（未发送任何按键）。',
    remediation: '请手动点击通达信主窗口（或从任务栏切换）使其位于最前，再重试；插件不会向其他窗口发送按键。',
  },
  'Url is required': { code: 'INVALID_ARGS', message: 'action=open 需要 url。', remediation: '示例：tdx_ui {action:"open", url:"https://xueqiu.com/S/SH600519"}' },
  'Only http(s) URLs are accepted by this helper': { code: 'INVALID_ARGS', message: '只接受 http(s) URL。', remediation: '示例：tdx_ui {action:"open", url:"https://xueqiu.com/S/SH600519"}' },
  'Keys is required': { code: 'INVALID_ARGS', message: 'action=keys 需要 keys。', remediation: '示例：tdx_ui {action:"keys", keys:"600519{ENTER}"}' },
  'Keys is too long': { code: 'INVALID_ARGS', message: '按键序列不能超过 200 字符。' },
  'OutputPath is required': { code: 'INVALID_ARGS', message: '截图输出路径缺失。' },
  'unexpected helper failure': { code: 'TDX_UI_FAILED', message: '通达信 UI 辅助进程执行失败。', remediation: PROCESS_REMEDIATION },
}

function describeUiError (parsed) {
  const raw = String(parsed?.error ?? '').trim()
  const known = UI_ERRORS[raw]
  if (known) return { ...known, raw, known: true }
  return { code: 'TDX_UI_FAILED', message: '通达信 UI 操作失败。', remediation: PROCESS_REMEDIATION, raw, known: false }
}

function runPowerShell (args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args,
    ], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      const text = String(stdout ?? '').trim()
      if (!text) {
        return reject(new BridgeError('TDX_UI_FAILED', '通达信 UI 辅助进程没有返回结果。', {
          cause: error,
          details: { stderr: String(stderr).slice(0, 500), exitCode: error?.code },
          remediation: '确认 TdxW.exe 已启动并登录；若刚启动，等主窗口出现后重试。',
        }))
      }
      try {
        const parsed = JSON.parse(text)
        if (parsed.ok === false) {
          const info = describeUiError(parsed)
          const details = { ...parsed }
          // The Chinese message replaces a mapped reason; an unmapped one is
          // kept in details so the failure stays diagnosable.
          if (info.known) delete details.error
          return reject(new BridgeError(info.code, info.message, {
            remediation: info.remediation,
            retryable: info.code === 'TDX_UI_NOT_FOREGROUND',
            details,
          }))
        }
        resolve(parsed)
      } catch (parseError) {
        reject(new BridgeError('TDX_UI_BAD_OUTPUT', '通达信 UI 辅助进程返回了非 JSON 输出。', {
          cause: parseError,
          details: { preview: text.slice(0, 500), stderr: String(stderr).slice(0, 500) },
        }))
      }
    })
  })
}

export function processStatus () {
  return tdxProcessInfo()
}

export async function uiStatus () {
  return await runPowerShell(['-Action', 'status'])
}

export async function uiFocus () {
  return await runPowerShell(['-Action', 'focus'])
}

export async function uiKeys (keys, { keepRestored = false } = {}) {
  if (!keys || String(keys).length > 200) {
    throw new BridgeError('INVALID_ARGS', '按键序列不能为空或超过 200 字符。')
  }
  return await runPowerShell(['-Action', 'keys', '-Keys', String(keys), ...(keepRestored ? ['-KeepRestored'] : [])], { timeoutMs: 20_000 })
}

export async function uiClipboard () {
  return await runPowerShell(['-Action', 'clipboard'])
}

export async function uiScreenshot ({ name = '', keepRestored = false } = {}) {
  // The helper creates the directory itself; this only pre-creates it so the
  // saved path is stable, and it must not fail the call on a read-only home.
  try { ensureDir(DATA_DIRS.screenshots()) } catch { /* the helper reports the real failure */ }
  const safe = String(name || `tdx-${shanghaiDateKey()}-${randomId()}`).replace(/[^\w.-]+/g, '_').slice(0, 80)
  const file = path.join(DATA_DIRS.screenshots(), `${safe}${safe.toLowerCase().endsWith('.png') ? '' : '.png'}`)
  const result = await runPowerShell(['-Action', 'screenshot', '-OutputPath', file, ...(keepRestored ? ['-KeepRestored'] : [])], { timeoutMs: 25_000 })
  return { ...result, path: result.screenshot?.path ?? file }
}

export async function openExternal (url) {
  if (!/^https?:\/\//i.test(String(url))) {
    throw new BridgeError('INVALID_ARGS', '只接受 http(s) URL。')
  }
  return await runPowerShell(['-Action', 'open', '-Url', String(url)], { timeoutMs: 10_000 })
}

export const UI_PRESETS = {
  // TDX has no single key for "the quote list": typing 60 + Enter opens the
  // Shanghai/Shenzhen quote board. `quote` used to be identical to `minute`.
  quote: () => '60{ENTER}',
  minute: code => `${code}{ENTER}`,
  kline: code => `${code}{ENTER}{F5}`,
  f10: code => `${code}{ENTER}{F10}`,
  // F10 is one pane with tabs; there are no independent finance/news shortcuts.
  finance: code => `${code}{ENTER}{F10}`,
  news: code => `${code}{ENTER}{F10}`,
  back: () => '{ESC}',
  refresh: () => '{F5}',
}

/** Presets whose page has no dedicated TDX shortcut (F10 tabs / shared view). */
export const UI_PRESET_NOTES = {
  finance: 'finance 与 news 都是 F10 资料页内的标签页，通达信没有独立快捷键：本操作打开 F10。',
  news: 'news 与 finance 都是 F10 资料页内的标签页，通达信没有独立快捷键：本操作打开 F10。',
}
