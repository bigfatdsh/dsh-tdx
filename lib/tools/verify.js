import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { verifyDraft } from '../analysis/verify.js'
import { CLAIM_FIELDS } from '../analysis/claims.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

const ICON = { critical: '🛑', high: '❌', medium: '⚠️', low: 'ℹ️' }

export const verifyTool = bridgeTool({
  name: 'tdx_verify',
  description: 'Mandatory pre-delivery gate for investment analysis or TDX edit reports. Extracts codes/names/dates and checks numeric claims against fresh quote/financial/dividend evidence, each in its own caliber (营业总收入 vs 营业收入, 归母净利润 vs 净利润, PE(TTM) vs 动态/静态 PE, 总市值 vs 流通市值). The bare words 营业收入/营收 and 净利润/净利 are ambiguous in A-share usage, so they pass when the number matches either caliber and the matched caliber is recorded; an explicit qualifier (营业总收入 / 归母净利润 / 扣非) is compared only against its own caliber, and a missing caliber is a WARN that names it, never a cross-caliber comparison. Flags unknown codes, stale data, name mismatches, future dates, unsupported numbers, skipped return windows / report periods, missing disclaimers and prohibited certainty wording. An unknown claim field is rejected as INVALID_ARGS. Returns PASS / WARN / FAIL with issues and evidence IDs. Call it after drafting and revise until it passes or the remaining warnings are explicitly disclosed.',
  parameters: {
    type: 'object',
    properties: {
      draft: { type: 'string', description: 'The analysis or edit report to audit. Keep it under 60,000 characters.' },
      claims: {
        type: 'array',
        description: 'Structured numeric claims for exact checking.',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string', description: '6-digit code.' },
            field: {
              type: 'string',
              enum: [...CLAIM_FIELDS],
              description: 'Field to check, in one exact caliber: totalRevenue=营业总收入, revenue=营业收入, parentNetProfit=归母净利润, netProfit=净利润, pe/peTtm=PE(TTM), peDynamic=动态/预测PE, peStatic=静态PE, marketCap=总市值, floatMarketCap=流通市值, indexLevel=指数点位, indexChange=指数涨跌点数, dividend=每10股分红方案, targetPrice=目标价（无证据，只报 WARN）.',
            },
            value: { oneOf: [{ type: 'number' }, { type: 'string' }], description: 'Expected value.' },
            tolerance: { type: 'number', description: 'Optional absolute/relative tolerance. Omit it to use the field default: absolute yuan for prices, 1% relative (never below the written rounding) for ratios, multiples and amounts.' },
          },
          required: ['code', 'field', 'value'],
          additionalProperties: false,
        },
      },
      strict: { type: 'boolean', description: 'Strict mode: a missing disclaimer becomes FAIL, and claims that cannot be resolved (no evidence, report period outside the snapshot, skipped return window) become failures instead of warnings. A missing caliber stays a warning. Default false.' },
    },
    additionalProperties: false,
  },
  timeoutMs: 120_000,
  async execute (args, exec) {
    const { config, home } = context()
    const draft = String(args.draft ?? '').slice(0, 60_000)
    const claims = Array.isArray(args.claims) ? args.claims.slice(0, 100) : []
    const result = await verifyDraft({ draft, claims, strict: Boolean(args.strict), config, home, signal: exec.signal })
    // The envelope needs a source on every successful result: what the run
    // actually read, or 'none' when no evidence was fetched.
    return { ...result, source: result.source ?? 'none', asOf: result.asOf ?? nowIso() }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error && !value.verdict) {
      const remediation = value.error.remediation ? `\n\n${value.error.remediation}` : ''
      return `## 自检未完成\n\n**${value.error.code}**：${value.error.message}${remediation}`
    }
    const verdict = String(value.verdict ?? 'warn').toUpperCase()
    const LEVEL_LABEL = { critical: '严重', high: '高', medium: '中', low: '低' }
    const rows = (value.issues ?? []).map(i => [ICON[i.level] ?? '•', LEVEL_LABEL[i.level] ?? i.level, i.code, i.message])
    const checked = value.checked ?? {}
    const claims = (value.claims ?? []).map(c => [c.code, c.field, c.expected ?? '—', c.actual ?? '—', c.ok ? '✅' : '❌'])
    return [
      `# 输出前自检：${verdict}`,
      '',
      `**评分：** ${value.score ?? '—'} / 100；${value.summary ?? ''}`,
      '',
      `- 模式：${value.strict ? 'strict（缺免责声明即 FAIL）' : '常规'}；代码：${checked.codes?.join(', ') || '—'}；行情 ${checked.quotes ?? 0}；估值 ${checked.valuations ?? 0}；财务 ${checked.financials ?? 0}；分红 ${checked.dividends ?? 0}`,
      `- 结构化 claim：${checked.structuredClaims ?? 0}；正文事实：${checked.facts ?? 0}；涨跌幅：${checked.changes ?? 0}`,
      value.evidenceIds?.length ? `- 证据记录：${value.evidenceIds.length} 条（${value.evidenceIds.slice(0, 3).join(', ')}${value.evidenceIds.length > 3 ? '…' : ''}）` : '',
      '',
      value.issues?.length ? table(['级别', '等级', '代码', '问题'], rows) : '✅ 未发现问题。',
      claims.length ? '\n## Claim 核对\n\n' + table(['代码', '字段', '文本值', '证据值', '结果'], claims) : '',
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
