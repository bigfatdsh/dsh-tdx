import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, briefText, numberCell, pctCell, moneyCell } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import { nativeF10 } from '../tdx/provider.js'
import { stockDetail, EM_ENDPOINTS, EM_REPORTS } from '../providers/eastmoney.js'
import { xueqiuQuote, xueqiuFinance, xueqiuRoutes, XUEQIU_ROUTE_TEMPLATES, XUEQIU_API } from '../providers/xueqiu.js'
import { abortFailure, throwIfCancelled } from '../providers/datacenter.js'
import { UI_PRESETS, UI_PRESET_NOTES } from '../tdx/desktop.js'
import { parseSymbol, emSecid, xueqiuSymbol } from '../core/codes.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

/** Xueqiu pages: [purpose, required parameters]. */
const XUEQIU_PAGES = {
  quote: ['个股报价页：现价、涨跌、PE/PB、52 周区间', 'symbol（如 SH600519）'],
  finance: ['财务指标页：EPS、ROE、营收、净利、同比、资产负债率', 'symbol'],
  news: ['个股新闻与讨论', 'symbol'],
  holders: ['股东研究：十大股东与机构持仓', 'symbol'],
  f10: ['雪球 F10 公司资料', 'symbol'],
  search: ['站内搜索（代码/名称/关键词）', 'keyword'],
}

/** TDX F10 sections as the native company catalog returns them (checked on a live 600519). */
const F10_SECTIONS = [
  ['latest', '最新提示', '近期公告、评级与异动提示'],
  ['profile', '公司概况', '公司简介、主营业务与发行上市信息'],
  ['finance', '财务分析', '主要财务指标与杜邦分析'],
  ['capital', '股本结构', '总股本、流通股本与股本变动'],
  ['holders', '股东研究', '十大股东与股东人数'],
  ['institutions', '机构持股', '机构持仓与增减持'],
  ['dividend', '分红融资', '历年分红、配股与增发'],
  ['management', '高管治理', '高管、薪酬与治理结构'],
  ['funds', '资金动向', '资金与两融动向'],
  ['operations', '资本运作', '并购重组与对外投资'],
  ['themes', '热点题材', '概念题材与热点关联'],
  ['announcements', '公司公告', '公司公告列表'],
  ['reports', '公司报道', '媒体报道与公司新闻'],
  ['business', '经营分析', '主营业务构成与经营数据'],
  ['industry', '行业分析', '所属行业与板块对比'],
  ['ratings', '研报评级', '券商研报与评级'],
]

const UI_PURPOSE = {
  quote: '沪深行情列表（涨幅榜）',
  minute: '个股分时与五档行情',
  kline: '个股 K 线图',
  f10: '个股 F10 公司资料',
  finance: 'F10 内的财务标签页（无独立快捷键，打开 F10）',
  news: 'F10 内的新闻标签页（无独立快捷键，打开 F10）',
  back: '返回上一级界面',
  refresh: '刷新当前界面',
}

/**
 * Route catalog. Every entry is built from the constants the providers actually
 * call, or from the key sequences `tdx_ui` sends, so nothing here is an invented
 * URL shape. With a code the placeholders are resolved; without one they stay
 * visible as `{symbol}` / `{code}` / `{secid}`.
 */
function routeCatalog (symbol) {
  const code = symbol?.code ?? '{code}'
  const secid = symbol ? emSecid(symbol.code, symbol.market) : '{secid}'
  const xq = symbol ? xueqiuSymbol(symbol.code, symbol.market) : '{symbol}'
  const fill = text => text.replaceAll('{symbol}', xq).replaceAll('{code}', code).replaceAll('{secid}', secid)
  const routes = []
  for (const [key, [purpose, params]] of Object.entries(XUEQIU_PAGES)) {
    routes.push({ id: `xueqiu.page.${key}`, source: 'xueqiu', kind: 'page', target: fill(XUEQIU_ROUTE_TEMPLATES[key]), purpose, params, via: 'tdx_ui action=open' })
  }
  const cookie = '需先访问 https://xueqiu.com/ 取会话 Cookie（xueqiu.js 自动完成）'
  routes.push(
    { id: 'xueqiu.api.quote', source: 'xueqiu', kind: 'api', target: `${XUEQIU_API}/quote.json?symbol=${xq}&extend=detail`, purpose: '雪球行情与估值 JSON：现价、PE(TTM)、PB、股息率、52 周区间', params: `symbol；${cookie}`, via: 'tdx_finance 雪球补充 / tdx_research source=xueqiu' },
    { id: 'xueqiu.api.indicator', source: 'xueqiu', kind: 'api', target: `${XUEQIU_API}/finance/cn/indicator.json?symbol=${xq}&type=Q4&is_detail=true&count={1-8}`, purpose: '雪球财务指标 JSON：EPS、ROE、营收、净利、同比、资产负债率', params: `symbol、count（1–8）；${cookie}`, via: 'tdx_finance 交叉核对 / tdx_research source=xueqiu section=finance' },
  )
  const em = EM_ENDPOINTS
  routes.push(
    { id: 'eastmoney.api.detail', source: 'eastmoney', kind: 'api', target: `${em.detail}?secid=${secid}&invt=2&fltt=2&fields=f57,f58,f43,f164,f167,f116,f188,…`, purpose: '个股快照：现价 f43、PE(TTM) f164、PB f167、总市值 f116、资产负债率 f188', params: 'secid（沪市 1.{code}，其余 0.{code}，见 codes.emSecid）', via: 'tdx_quote 备源 / tdx_research source=eastmoney / tdx_doctor' },
    { id: 'eastmoney.api.kline', source: 'eastmoney', kind: 'api', target: `${em.kline}?secid=${secid}&klt=101&fqt={0|1|2}&beg=19900101&end={yyyymmdd}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61`, purpose: '日线 K 线（fqt：0 不复权 / 1 前复权 / 2 后复权）', params: 'secid、fqt、end', via: 'tdx_kline 东方财富补洞' },
    { id: 'eastmoney.api.list', source: 'eastmoney', kind: 'api', target: `${em.list}?pn={page}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs={fs}&fields={fields}`, purpose: '全市场列表：PE/PB/市值/成交额/换手率（部分网络会在套接字层重置）', params: 'pn、fs（如 m:0+t:6,m:1+t:2）、fields', via: 'tdx_screen / tdx_market' },
    { id: 'eastmoney.api.search', source: 'eastmoney', kind: 'api', target: `${em.search}?input={keyword}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count={5-30}`, purpose: '代码/名称联想搜索', params: 'input、count', via: 'tdx_market action=search' },
  )
  const report = (key, purpose, sortColumn) => ({
    id: `eastmoney.report.${key}`,
    source: 'eastmoney',
    kind: 'report',
    target: `${em.data}?reportName=${EM_REPORTS[key]}&columns=ALL&filter=(SECURITY_CODE="${code}")&pageNumber=1&pageSize={n}&sortTypes=-1&sortColumns=${sortColumn}`,
    purpose,
    params: 'SECURITY_CODE、pageSize（≥4）；filter 需 URL 编码',
    via: 'tdx_finance / tdx_research / tdx_analyze',
  })
  routes.push(
    report('performance', '业绩表：EPS、营收、归母净利、ROE、同比、BPS、毛利率', 'REPORTDATE'),
    report('balance', '资产负债表：总资产、负债合计、所有者权益、货币资金、存货、商誉', 'REPORT_DATE'),
    report('income', '利润表：营业收入、营业利润、利润总额、归母净利润', 'REPORT_DATE'),
    report('cashflow', '现金流量表：经营/投资/筹资现金流净额', 'REPORT_DATE'),
    { id: 'eastmoney.report.valuation', source: 'eastmoney', kind: 'report', target: `${em.data}?reportName=${EM_REPORTS.valuation}&columns=SECURITY_CODE,SECUCODE,SECURITY_NAME_ABBR,BOARD_NAME,TOTAL_MARKET_CAP,NOTLIMITED_MARKETCAP_A,CLOSE_PRICE,CHANGE_RATE,PE_TTM,PB_MRQ,TRADE_DATE&pageNumber={page}&pageSize={size}&filter=(TRADE_DATE='{date}')&source=WEB&client=WEB`, purpose: '全市场估值快照：PE(TTM)、PB(MRQ)、总市值、流通市值（列表接口被重置时的替代）', params: 'TRADE_DATE（交易日）、pageNumber、pageSize；filter 需 URL 编码', via: 'tdx_screen 降级 / 行业排行' },
    { id: 'eastmoney.site.data', source: 'eastmoney', kind: 'site', target: 'https://data.eastmoney.com/', purpose: '东方财富数据中心网页入口（财报/估值报表的网页版；插件调用 datacenter-web 时以此为 Referer）', params: '无（网页入口）', via: 'tdx_ui action=open' },
    { id: 'eastmoney.site.quote', source: 'eastmoney', kind: 'site', target: 'https://quote.eastmoney.com/', purpose: '东方财富行情站入口（插件调用 push2 时以此为 Referer）', params: '无（网页入口）', via: 'tdx_ui action=open' },
  )
  for (const [preset, purpose] of Object.entries(UI_PURPOSE)) {
    const needsCode = !['quote', 'back', 'refresh'].includes(preset)
    routes.push({
      id: `tdx.ui.${preset}`,
      source: 'tdx',
      kind: 'ui',
      target: UI_PRESETS[preset](code),
      purpose,
      params: needsCode ? 'code（6 位证券代码）' : '无（预设按键）',
      via: `tdx_ui preset=${preset}${UI_PRESET_NOTES[preset] ? `（${UI_PRESET_NOTES[preset]}）` : ''}`,
    })
  }
  for (const [key, name, hint] of F10_SECTIONS) {
    routes.push({
      id: `tdx.f10.${key}`,
      source: 'tdx',
      kind: 'f10',
      target: `tdx_research source=tdx-f10 section=${name}`,
      purpose: `通达信 F10「${name}」栏目全文：${hint}`,
      params: 'section（按名称包含匹配，以服务器返回的 categories 为准）、maxChars',
      via: 'tdx_research source=tdx-f10',
    })
  }
  return routes
}

export const researchTool = bridgeTool({
  name: 'tdx_research',
  description: 'Research routes beyond raw quotes: native TDX F10 company pages (最新提示/财务分析/公司概况/股东研究/分红融资/行业分析), Xueqiu quote and financial indicators, Eastmoney valuation/company profile, and a route catalog (Xueqiu pages/APIs, Eastmoney endpoints and report names, TDX key sequences and F10 sections; every entry carries its purpose and required parameters). Use it when the user asks to "看财报/看 F10/看雪球" or needs narrative company information.',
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
    // A pre-cancelled call returns TDX_ABORTED before any source is touched.
    throwIfCancelled(exec?.signal)
    const { config, home } = context()
    const source = args.source
    if (source === 'routes') {
      const code = args.code ? parseSymbol(args.code, args.market) : null
      return {
        ok: true,
        code: code?.code ?? null,
        catalog: routeCatalog(code),
        xueqiu: code ? xueqiuRoutes(code.code, code.market) : { search: XUEQIU_ROUTE_TEMPLATES.search },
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
    if (!args.code) return { ok: false, error: { code: 'INVALID_ARGS', message: '该 source 需要 code。', remediation: '传 6 位证券代码（如 600519；指数写 SH000001）；只有 source=routes 不需要 code。' }, warnings: [] }
    const symbol = parseSymbol(args.code, args.market)
    try {
      if (source === 'xueqiu') {
        const section = args.section ?? 'quote'
        if (section === 'finance') {
          const result = await xueqiuFinance(symbol.code, { market: symbol.market, count: Math.max(1, Math.min(8, Number(args.count) || 4)), signal: exec?.signal })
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
        const result = await xueqiuQuote(symbol.code, { market: symbol.market, signal: exec?.signal })
        return { ok: true, quote: result, routes: xueqiuRoutes(symbol.code, symbol.market), asOf: nowIso(), source: 'xueqiu', warnings: [] }
      }
      if (source === 'eastmoney') {
        const [detail, f10] = await Promise.all([
          stockDetail({ code: symbol.code, market: symbol.market, signal: exec?.signal }),
          // F10 is enrichment here; a cancelled call still aborts the whole tool.
          nativeF10(symbol, { config, home, signal: exec?.signal }).catch(error => {
            if (exec?.signal?.aborted) throw abortFailure(exec.signal)
            return null
          }),
        ])
        return { ok: true, detail, f10, asOf: nowIso(), source: 'eastmoney+tdx', warnings: [] }
      }
      if (source === 'tdx-f10') {
        const result = await nativeF10(symbol, { config, home, signal: exec?.signal, section: args.section ?? null, maxChars: Math.max(1000, Math.min(30000, Number(args.maxChars) || 12000)) })
        // Explicit success flag + the provider's own warnings (previously the
        // branch replaced them with `[]` and left `ok` to the envelope default).
        return {
          ...result,
          ok: true,
          asOf: nowIso(),
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
        }
      }
    } catch (error) {
      // A raw fetch rejection after cancellation must not surface as an English
      // "This operation was aborted" under a generic code.
      if (exec?.signal?.aborted) throw abortFailure(exec.signal)
      throw error
    }
    return { ok: false, error: { code: 'INVALID_ARGS', message: `未知 source：${source}`, remediation: 'source 可选：xueqiu、eastmoney、tdx-f10、routes。' }, warnings: [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 研究数据未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n修复建议：${value.error.remediation}` : ''}`
    if (value.catalog) {
      return [
        '# 研究路线目录',
        '',
        value.code ? `**代码：** ${value.code}（地址已按该代码展开）` : '**未指定 code：** 地址中的 `{symbol}`、`{code}`、`{secid}` 等为占位符，调用时替换。',
        '',
        table(['来源', '用途', '地址 / 路径', '所需参数'], value.catalog.map(r => [r.source, r.purpose, r.target, r.params])),
        warningsBlock(value.warnings),
        '',
        metaLine(value),
        '',
        DISCLAIMER,
      ].join('\n')
    }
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
