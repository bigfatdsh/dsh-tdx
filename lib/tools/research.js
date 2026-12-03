import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, briefText, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { nativeF10 } from '../tdx/provider.js'
import { stockDetail } from '../providers/eastmoney.js'
import { xueqiuQuote, xueqiuFinance, xueqiuRoutes } from '../providers/xueqiu.js'
import { parseSymbol } from '../core/codes.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

export const researchTool = bridgeTool({
  name: 'tdx_research',
  description: 'Research routes beyond raw quotes: native TDX F10 company pages (最新提示/财务分析/公司概况/股东研究/分红融资/行业分析), Xueqiu quote and financial indicators, Eastmoney valuation/company profile, and a route catalog for Xueqiu pages and TDX function paths. Use it when the user asks to "看财报/看 F10/看雪球" or needs narrative company information.',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: ['xueqiu', 'eastmoney', 'tdx-f10', 'routes'], description: 'Data source. routes returns URL/function-path catalog without network calls.' },
      code: { type: 'string', description: '6-digit code or prefixed symbol (required except source=routes).' },
      market: { type: 'number', enum: [0, 1, 2], description: 'Optional market override.' },
      section: { type: 'string', description: 'For tdx-f10: section name filter, e.g. 最新提示、财务分析、公司概况、股东研究、分红融资、行业分析. For xueqiu: quote|finance.' },
      count: { type: 'number', description: 'Xueqiu finance periods, 1–8. Default 4.' },
      maxChars: { type: 'number', description: 'Maximum F10 text characters. Default 12000.' },
    },
    required: ['source'],
    additionalProperties: false,
  },
  timeoutMs: 90_000,
  async execute (args, exec) {
    const { config, home } = context()
    const source = args.source
    if (source === 'routes') {
      const code = args.code ? parseSymbol(args.code, args.market) : null
      return {
        ok: true,
        xueqiu: code ? xueqiuRoutes(code.code, code.market) : { search: 'https://xueqiu.com/k?q=' },
        tdxFunctions: [
          { name: '个股行情', path: '输入代码 + Enter' },
          { name: 'K 线', path: '输入代码 + Enter + F5' },
          { name: 'F10 公司资料', path: '输入代码 + Enter + F10' },
          { name: '板块/自选', path: 'tdx_block / tdx_ui' },
          { name: '行情服务器', path: '系统设置 → 行情服务器（插件自动读取 connect.cfg）' },
        ],
        asOf: nowIso(), source: 'static-routes', warnings: [],
      }
    }
    if (!args.code) return { ok: false, error: { code: 'INVALID_ARGS', message: '该 source 需要 code。' }, warnings: [] }
    const symbol = parseSymbol(args.code, args.market)
    if (source === 'xueqiu') {
      const section = args.section ?? 'quote'
      if (section === 'finance') {
        const result = await xueqiuFinance(symbol.code, { market: symbol.market, count: Math.max(1, Math.min(8, Number(args.count) || 4)), signal: exec.signal })
        // `ok` must be explicit: an audit reading `undefined` used to treat the
        // branch as a success. Failures are already thrown above.
        return {
          ...result,
          ok: true,
          section,
          // Never let a provider drop the array shape the envelope expects.
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          asOf: nowIso(),
        }
      }
      const result = await xueqiuQuote(symbol.code, { market: symbol.market, signal: exec.signal })
      return { ok: true, quote: result, routes: xueqiuRoutes(symbol.code, symbol.market), asOf: nowIso(), source: 'xueqiu', warnings: [] }
    }
    if (source === 'eastmoney') {
      const [detail, f10] = await Promise.all([
        stockDetail({ code: symbol.code, market: symbol.market, signal: exec.signal }),
        nativeF10(symbol, { config, home, signal: exec.signal }).catch(() => null),
      ])
      return { ok: true, detail, f10, asOf: nowIso(), source: 'eastmoney+tdx', warnings: [] }
    }
    if (source === 'tdx-f10') {
      const result = await nativeF10(symbol, { config, home, signal: exec.signal, section: args.section ?? null, maxChars: Math.max(1000, Math.min(30000, Number(args.maxChars) || 12000)) })
      // Explicit success flag + the provider's own warnings (previously the
      // branch replaced them with `[]` and left `ok` to the envelope default).
      return {
        ...result,
        ok: true,
        asOf: nowIso(),
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
      }
    }
    return { ok: false, error: { code: 'INVALID_ARGS', message: `未知 source：${source}` }, warnings: [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 研究数据未完成\n\n**${value.error.code}**：${value.error.message}`
    if (value.xueqiu && !value.quote) {
      return ['# 雪球路线目录', '', ...Object.entries(value.xueqiu).map(([k, v]) => `- ${k}: ${v}`), '', '## 通达信功能路径', ...(value.tdxFunctions ?? []).map(x => `- ${x.name}: ${x.path}`), '', DISCLAIMER].join('\n')
    }
    if (value.quote) {
      const q = value.quote
      return [
        `# ${q.name}（${q.code}）· 雪球`,
        '',
        table(['指标', '数值'], [
          ['现价', numberCell(q.price, 2)],
          ['涨跌幅', pctCell(q.pct)],
          ['总市值', moneyCell(q.marketCap)],
          ['PE(TTM)/预测', `${numberCell(q.peTtm, 2)} / ${numberCell(q.peForecast, 2)}`],
          ['PB', numberCell(q.pb, 3)],
          ['股息率', pctCell(q.dividendYield)],
          ['52周区间', `${numberCell(q.low52w, 2)} – ${numberCell(q.high52w, 2)}`],
          ['市场状态', q.marketStatus ?? '—'],
        ]),
        '',
        `链接：${q.route}`,
        warningsBlock(value.warnings),
        '',
        metaLine(value),
        '',
        DISCLAIMER,
      ].join('\n')
    }
    if (value.rows?.length && value.lastReportName !== undefined) {
      const rows = value.rows.map(r => [r.reportDate, r.reportName, numberCell(r.eps, 3), moneyCell(r.revenue), moneyCell(r.netProfit), pctCell(r.revenueYoY), pctCell(r.profitYoY), numberCell(r.roe, 2)])
      return [`# ${value.name ?? value.code} · 雪球财务`, '', table(['报告期', '类型', 'EPS', '营收', '净利', '营收同比', '净利同比', 'ROE'], rows), `\n链接：${value.route}`, warningsBlock(value.warnings), '', metaLine(value), '', DISCLAIMER].join('\n')
    }
    if (value.sections) {
      return ['# 通达信 F10', '', `**代码：** ${value.code}；栏目：${value.categories?.map(c => c.name).join(' / ') ?? '—'}`, ...value.sections.map(s => `## ${s.name}\n\n${briefText(s.text, 9000)}`), '', DISCLAIMER].join('\n')
    }
    if (value.detail) {
      const d = value.detail
      // f162 is the dynamic multiple; only f164 may be labelled PE(TTM).
      const peText = Number.isFinite(d.peTtm)
        ? `PE(TTM) ${numberCell(d.peTtm, 2)}${Number.isFinite(d.pe) && d.pe !== d.peTtm ? `（动态 ${numberCell(d.pe, 2)}）` : ''}`
        : Number.isFinite(d.pe)
          ? `PE(动态) ${numberCell(d.pe, 2)}（TTM 不可用）`
          : 'PE：—（无可用口径）'
      return [
        `# ${d.name}（${d.code}）· 东方财富估值 + 通达信 F10`,
        '',
        `- 现价 ${numberCell(d.price, 2)} / 涨跌 ${pctCell(d.pct)}；${peText}；PB ${numberCell(d.pb, 2)}`,
        `- 行业：${d.industry ?? '—'}；总市值：${moneyCell(d.marketCap)}；换手率：${pctCell(d.turnover)}`,
        `- 概念：${d.concepts ?? '—'}`,
        value.f10?.sections?.length ? `\n## 通达信 F10 摘要\n\n${briefText(value.f10.sections[0].text, 5000)}` : '',
        warningsBlock(value.warnings),
        '',
        metaLine(value),
        '',
        DISCLAIMER,
      ].join('\n')
    }
    return `\`\`\`json\n${JSON.stringify(value, null, 2).slice(0, 10000)}\n\`\`\``
  },
})
