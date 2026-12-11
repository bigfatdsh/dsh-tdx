import { failureResult, BridgeError } from '../core/errors.js'
import { withTimeout } from '../core/timeout.js'
import { toLossless, isStrictJson } from '../core/json.js'
import { evidence } from '../core/state.js'
import { formatMoney, formatNumber, formatPct, escapeMarkdownCell, nowIso, truncate } from '../core/util.js'

export const DISCLAIMER = '> 研究参考，不构成投资建议。数据来自通达信/东方财富/雪球等公开接口，可能存在延迟、口径差异或错误；交易前请以交易所与通达信客户端最新数据复核。'

export function renderJson (value) {
  try {
    return `\`\`\`json\n${JSON.stringify(value, null, 2).slice(0, 12_000)}\n\`\`\``
  } catch {
    return String(value)
  }
}

/**
 * Every tool result must carry the same envelope: `ok`, `degraded`,
 * `warnings[]`, `asOf`.
 *
 * Before this existed the 13 tools each set a different subset — `degraded`
 * was present on quote/kline/finance but absent on market/block/analyze, and
 * `ok` was missing on two research branches — so downstream consumers
 * (renderers, the audit log, and the model reading the JSON) had to guess.
 * Normalising once at the `bridgeTool` boundary makes the envelope an
 * invariant instead of a convention.
 */
export function normalizeEnvelope (value) {
  const base = value && typeof value === 'object' && !Array.isArray(value) ? value : { value }
  const warnings = Array.isArray(base.warnings)
    ? base.warnings.filter(item => item !== null && item !== undefined)
    : []
  const degraded = typeof base.degraded === 'boolean'
    ? base.degraded
    // Only source-level failure wording implies degradation. A bare "校验失败"
    // is a claim verdict, not a degraded data source.
    : Boolean(base.error) || warnings.some(item => /降级|不可用|回退|fallback|剔除|请求失败|获取失败|数据源/i.test(String(item)))
  return {
    ...base,
    ok: typeof base.ok === 'boolean' ? base.ok : !base.error,
    warnings,
    degraded,
    asOf: base.asOf ?? nowIso(),
    // Every envelope names its data source. A failure that never reached one
    // (bad arguments, a cancelled call) says `none` rather than omitting the
    // key, so a consumer never has to guess whether `source` is missing or
    // meaningless. A success without a source stays `null` on purpose: it is a
    // defect to fix at the tool, not something to paper over here.
    source: base.source ?? (base.error ? 'none' : null),
  }
}

export function renderFailure (value) {
  const e = value?.error ?? {}
  const lines = [`## 操作未完成`, '', `**${e.code ?? 'UNKNOWN'}**：${e.message ?? '未知错误'}`]
  if (e.remediation) lines.push('', `修复建议：${e.remediation}`)
  if (e.details) lines.push('', '```json', JSON.stringify(e.details, null, 2).slice(0, 4000), '```')
  if (value?.warnings?.length) lines.push('', '### 警告', ...value.warnings.map(w => `- ${w}`))
  return lines.join('\n')
}

export function table (headers, rows) {
  if (!rows.length) return '_无数据_'
  const head = `| ${headers.map(escapeMarkdownCell).join(' | ')} |`
  const sep = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map(row => `| ${row.map(cell => escapeMarkdownCell(cell ?? '—')).join(' | ')} |`)
  return [head, sep, ...body].join('\n')
}

/** ISO timestamp → 北京时间 display string (the tools mix local quote times). */
export function localTime (value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(date)
  } catch {
    return String(value)
  }
}

export function metaLine (value) {
  const bits = []
  if (value?.source) bits.push(`来源：${typeof value.source === 'object' ? Object.entries(value.source).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' / ') : value.source}`)
  if (value?.asOf) bits.push(`时间：${localTime(value.asOf)}（北京时间）`)
  if (value?.degraded) bits.push('**降级数据**')
  return bits.length ? `_${bits.join(' · ')}_` : ''
}

export function warningsBlock (warnings = []) {
  const unique = [...new Set(warnings.filter(Boolean))]
  if (!unique.length) return ''
  return ['', '### 警告与限制', ...unique.map(w => `- ${w}`)].join('\n')
}

export function quoteLine (q) {
  const name = q.name ? `${q.name}` : ''
  const src = q.source ? ` [${q.source}]` : ''
  return `${q.code} ${name} ${formatNumber(q.price, 3)} (${formatPct(q.pct)})${src}`
}

export function moneyCell (v) {
  return v === null || v === undefined ? '—' : formatMoney(v)
}

export function mdPath (p) {
  return String(p ?? '').replaceAll('\\', '/')
}

export function numberCell (v, digits = 2) {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  return Number.isFinite(n) ? formatNumber(n, digits) : '—'
}

export function pctCell (v, digits = 2) {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  return Number.isFinite(n) ? formatPct(n, digits) : '—'
}

/**
 * Register a plain ToolDefinition. The plugin deliberately imports no DSH
 * package API beyond `ctx.tools`, so a DSH refactor that changes helper
 * internals cannot keep the bridge from loading.
 */
export function bridgeTool ({ name, description, parameters, execute, render, timeoutMs = 60_000, deferLoading = false }) {
  const definition = {
    name,
    description,
    parameters,
    output: {
      schema: {},
      render: (_args, value) => {
        let text
        try {
          text = render ? render(_args, value) : renderJson(value)
        } catch (error) {
          text = `工具结果渲染失败：${error.message}\n\n${renderJson(value)}`
        }
        // One invariant for all 13 tools: the rendered text carries the risk
        // disclaimer, success or failure. A few renders used to drop it.
        text = String(text ?? '')
        if (!text.includes('不构成投资建议')) text = `${text}\n\n${DISCLAIMER}`
        return [{ type: 'text', text }]
      },
    },
    timeoutMs,
    /**
     * Every tool call is bounded here, independently of the host.
     *
     * DSH timeouts are cooperative: they only map to TOOL_TIMEOUT after the tool
     * returns, so a tool that waits forever never returns. This race guarantees
     * a result, and its timeout *aborts* the internal controller — which cancels
     * pool waiters and closes sockets — instead of abandoning a live operation.
     */
    async execute (args, exec) {
      const started = Date.now()
      const caller = exec ?? {}
      const controller = new AbortController()
      let detach = null
      if (caller.signal) {
        if (caller.signal.aborted) controller.abort(caller.signal.reason)
        else {
          detach = () => controller.abort(caller.signal.reason)
          caller.signal.addEventListener('abort', detach, { once: true })
        }
      }
      try {
        const value = await withTimeout(
          Promise.resolve().then(() => execute(args ?? {}, { ...caller, signal: controller.signal })),
          timeoutMs,
          {
            signal: controller.signal,
            code: 'TDX_TOOL_TIMEOUT',
            message: `工具 ${name} 超过 ${timeoutMs}ms 未返回，已中止并释放连接。`,
            remediation: '可以直接重试；若反复超时，运行 tdx_doctor 查看 protocol.pool 行。',
            onTimeout: () => controller.abort(new BridgeError('TDX_TOOL_TIMEOUT', `工具 ${name} 超时`, { retryable: true })),
          },
        )
        evidence.audit({
          tool: name,
          // Two different questions, two different fields:
          //   ok       — did the tool produce a result at all?
          //   resultOk — did the request succeed on its own terms?
          // `tdx_verify` returning FAIL is a successful call with a negative
          // verdict, and used to be logged as a tool error.
          threw: false,
          ok: !value?.error,
          resultOk: value?.ok !== false,
          outcome: value?.error ? 'error' : 'ok',
          verdict: value?.verdict ?? null,
          errorCode: value?.error?.code ?? null,
          durationMs: Date.now() - started,
          degraded: Boolean(value?.degraded) || (value?.warnings?.length ?? 0) > 0, warningCount: value?.warnings?.length ?? 0,
        })
        // DSH refuses non-lossless JSON; normalise once here so an optional
        // `field: undefined`, a `-0` from rounding or an array hole anywhere in
        // a tool result can never break a call. The strict check is the last
        // line of defence: if it ever fails we fall back to a plain clone.
        const safe = toLossless(normalizeEnvelope(value))
        if (!isStrictJson(safe)) {
          try { return JSON.parse(JSON.stringify(safe)) } catch { /* keep safe */ }
        }
        return safe
      } catch (error) {
        const failure = failureResult(error, { asOf: nowIso() })
        evidence.audit({
          tool: name, threw: true, ok: false, resultOk: false, outcome: 'error',
          durationMs: Date.now() - started,
          code: failure.error?.code, message: failure.error?.message,
        })
        return toLossless(normalizeEnvelope(failure))
      } finally {
        if (detach) caller.signal.removeEventListener('abort', detach)
      }
    },
  }
  if (deferLoading) definition.deferLoading = true
  return definition
}

export function markdownSection (title, body) {
  return body ? `## ${title}\n\n${body}` : ''
}

export function codeListPreview (codes, limit = 60) {
  if (!codes?.length) return '_空_'
  const shown = codes.slice(0, limit).map(displayCode).join(', ')
  return codes.length > limit ? `${shown} …（共 ${codes.length} 只，已截断显示）` : shown
}

/** `1600000` (market-prefixed TDX code) → `SH600000` for human output. */
export function displayCode (value) {
  const text = String(value ?? '')
  const match = /^([0-2])(\d{6})$/.exec(text)
  if (!match) return text
  const prefix = match[1] === '1' ? 'SH' : match[1] === '2' ? 'BJ' : 'SZ'
  return `${prefix}${match[2]}`
}

export function briefText (text, max = 6000) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}\n\n…（原文共 ${s.length} 字符，已截断）` : s
}
