import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BridgeError } from './errors.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CODEC_SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'encoding.ps1')
const encodeCache = new Map()

export function decodeGbk (buffer) {
  try {
    return new TextDecoder('gbk', { fatal: false }).decode(buffer)
  } catch (error) {
    throw new BridgeError('GBK_DECODE_FAILED', '当前运行时无法解码 GBK 文本。', { cause: error })
  }
}

function runPowershell (args) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CODEC_SCRIPT, ...args,
    ], { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) return reject(new BridgeError('GBK_ENCODE_FAILED', 'GBK 编码辅助进程失败。', {
        cause: error,
        details: { stderr: String(stderr).slice(0, 300) },
      }))
      resolve(stdout.trim())
    })
  })
}

/**
 * Encode arbitrary Chinese text to GBK for TDX blocknew.cfg. Node has no GBK
 * encoder, so Windows' system code page is the authoritative converter.
 */
export async function encodeGbk (text) {
  const s = String(text)
  if (!/[^\x00-\x7f]/.test(s)) return Buffer.from(s, 'ascii')
  if (encodeCache.has(s)) return Buffer.from(encodeCache.get(s), 'base64')
  if (process.platform !== 'win32') {
    throw new BridgeError('GBK_UNSUPPORTED', 'GBK 编码需要 Windows 系统代码页。')
  }
  const utf8Base64 = Buffer.from(s, 'utf8').toString('base64')
  const out = await runPowershell(['-Action', 'encode', '-TextBase64', utf8Base64])
  if (!/^[A-Za-z0-9+/=]*$/.test(out) || !out) {
    throw new BridgeError('GBK_ENCODE_FAILED', 'GBK 编码结果无效。', { details: { output: out.slice(0, 100) } })
  }
  encodeCache.set(s, out)
  return Buffer.from(out, 'base64')
}
