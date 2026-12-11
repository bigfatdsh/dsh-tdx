import fs from 'node:fs'
import path from 'node:path'
import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER } from './common.js'
import { locateTdx, tdxPaths, PLUGIN_VERSION, PACKAGE_JSON, ensureDataDirs, DATA_DIRS } from '../core/paths.js'
import { tdxProcessInfo, parseConnectCfg } from '../core/paths.js'
import { localMarketCoverage, localCatalogCached } from '../tdx/local.js'
import { listBlocks } from '../tdx/blocks.js'
import { serverCandidates, nativeQuotes, nativeBars, nativeFinance, disposePool, poolStats } from '../tdx/provider.js'
import { stockDetail } from '../providers/eastmoney.js'
import { sourceHealth } from '../providers/health.js'
import { xueqiuQuote } from '../providers/xueqiu.js'
import { abortFailure, throwIfCancelled, failureText } from '../providers/datacenter.js'
import { nowIso } from '../core/util.js'
import { getRuntime } from '../runtime.js'

const ICON = { pass: '✅', warn: '⚠️', fail: '❌', skip: '⏭️' }

export const doctorTool = bridgeTool({
  name: 'tdx_doctor',
  description: 'Verify the TDX bridge before relying on it: locate TdxW, inspect local data freshness and block files, test the native 7709 protocol handshake/quote, and check the Eastmoney/Xueqiu fallback sources. Run after a TDX or DSH update, or whenever a data/block tool behaves unexpectedly. Returns per-check pass/warn/fail status with exact remediation.',
  parameters: {
    type: 'object',
    properties: {
      refresh: { type: 'boolean', description: 'Re-scan the TDX installation and close the current protocol pool before testing.' },
      deep: { type: 'boolean', description: 'Also test Xueqiu and a small live quote/catalog path (slower).' },
    },
    additionalProperties: false,
  },
  timeoutMs: 60_000,
  async execute (args, ctx) {
    // A pre-cancelled diagnosis returns TDX_ABORTED before touching any source.
    throwIfCancelled(ctx?.signal)
    const runtime = getRuntime()
    const checks = []
    const warnings = []
    const add = (id, status, detail, extra = {}) => checks.push({ id, status, detail, ...extra })
    // Every check is isolated: one failing probe is a row, never a thrown tool.
    // Cancellation is the only exception — it must not be reported as a verdict.
    const cancelled = (error) => {
      if (ctx?.signal?.aborted) throw abortFailure(ctx.signal)
      return failureText(error)
    }
    let home = null
    try {
      home = locateTdx({ config: runtime.config, refresh: Boolean(args.refresh), probeProcess: true })
      add('tdx.install', 'pass', `已定位通达信：${home}`)
    } catch (error) {
      add('tdx.install', 'fail', failureText(error), { remediation: error.remediation || '确认通达信已安装（含 TdxW.exe、vipdoc、T0002），或在插件配置中设置 tdxHome。' })
    }
    if (home) {
      const p = tdxPaths(home)
      for (const [id, file] of [['tdx.exe', p.exe], ['tdx.vipdoc', p.vipdoc], ['tdx.t0002', p.t0002], ['tdx.connect', p.connectCfg]]) {
        add(id, fs.existsSync(file) ? 'pass' : 'fail', fs.existsSync(file) ? file : `缺少 ${file}`)
      }
      const proc = tdxProcessInfo()
      add('tdx.process', proc.running ? 'pass' : 'warn', proc.running ? `TdxW.exe 正在运行（PID ${proc.Id ?? '—'}）` : 'TdxW.exe 未运行；本地文件仍可编辑，但 UI 操作不可用。')
      try {
        const coverage = localMarketCoverage(home)
        const rows = Object.entries(coverage).map(([market, info]) => `${info.dirName}: ${info.files} 文件，最新 ${info.lastDate ?? '—'}`)
        const stale = Object.values(coverage).some(info => info.lastDate && (Date.now() - Date.parse(`${info.lastDate}T00:00:00+08:00`)) / 86_400_000 > 10)
        add('tdx.local-data', stale ? 'warn' : 'pass', rows.join('；'), stale
          ? { remediation: '本地日线不是最新；插件会优先使用原生协议/东方财富补洞，通达信客户端可在“数据→盘后数据下载”更新。' }
          : {})
        const catalog = localCatalogCached(home)
        add('tdx.catalog', catalog.length ? 'pass' : 'fail', `本地证券文件 ${catalog.length} 个`)
      } catch (error) {
        add('tdx.local-data', 'fail', `本地数据检查失败：${cancelled(error)}`, { remediation: '检查 vipdoc 目录是否存在、是否可读，以及是否被通达信客户端独占。' })
      }
      try {
        const blocks = listBlocks(home)
        add('tdx.blocks', blocks.warnings.length ? 'warn' : 'pass', `blocknew.cfg ${blocks.records?.length ?? blocks.slots} 槽，${blocks.blocks.length} 个板块；${blocks.warnings.length} 个文件缺失`, {
          details: blocks.warnings.slice(0, 5),
        })
        const access = fs.accessSync(blocks.cfgPath, fs.constants.R_OK | fs.constants.W_OK)
        void access
        add('tdx.blocks-writable', 'pass', 'blocknew.cfg 可读写')
      } catch (error) {
        add('tdx.blocks', 'fail', `板块配置不可用：${cancelled(error)}`, { remediation: '检查 T0002/blocknew 是否存在、是否被通达信独占占用、当前账户是否有写权限。' })
      }
      try {
        const servers = parseConnectCfg(p.connectCfg)
        const stockServers = serverCandidates({ tdxHome: home }, home)
        add('tdx.servers', stockServers.length ? 'pass' : 'warn', `connect.cfg ${servers.length} 个主机；可用股票行情候选 ${stockServers.length} 个`)
      } catch (error) {
        add('tdx.servers', 'warn', `读取 connect.cfg 失败：${cancelled(error)}`)
      }
      try {
        const native = await nativeQuotes([{ market: 1, code: '600000' }], { config: runtime.config, home, signal: ctx?.signal })
        const q = native.quotes[0]
        if (q && q.price > 0) add('protocol.quote', 'pass', `原生协议报价成功：600000 ${q.price}（${q.pct ?? '—'}%），${q.time ?? ''}`)
        else add('protocol.quote', 'fail', '原生协议返回空报价或价格为 0')
        if (native.warnings?.length) warnings.push(...native.warnings)
      } catch (error) {
        add('protocol.quote', 'fail', `原生协议不可用：${cancelled(error)}`, { remediation: error.remediation || '检查 7709 端口/网络；插件会降级到东方财富。若长期失败，请检查连接器版本。' })
      }
      try {
        const b = await nativeBars({ market: 1, code: '600000', count: 3, adjust: 'none', config: runtime.config, home, signal: ctx?.signal })
        const last = b.bars.at(-1)
        if (last?.close > 0) {
          const age = Math.floor((Date.now() - Date.parse(`${last.date}T00:00:00+08:00`)) / 86_400_000)
          add('protocol.bars', 'pass', `原生日线成功：最后 ${last.date} 收 ${last.close}；距今 ${age} 天`)
          if (age > 5) warnings.push(`原生日线最后日期距今 ${age} 天，可能为长假或数据异常。`)
        } else add('protocol.bars', 'fail', '原生日线返回空数据')
      } catch (error) {
        add('protocol.bars', 'fail', `原生日线不可用：${cancelled(error)}`, { remediation: error.remediation || '检查 7709 端口/网络与本地 vipdoc 日线目录；K 线会降级到东方财富。' })
      }
      try {
        const f = await nativeFinance({ market: 1, code: '600000', config: runtime.config, home, signal: ctx?.signal })
        if (f?.code === '600000' && Number.isFinite(f.zhuyingshouru)) {
          add('protocol.finance', 'pass', `原生财务成功：营收 ${f.zhuyingshouru}，净利 ${f.jinglirun}`)
        } else add('protocol.finance', 'warn', '原生财务返回不完整字段。')
      } catch (error) {
        add('protocol.finance', 'warn', `原生财务不可用（详细财报仍可由东方财富提供）：${cancelled(error)}`, { remediation: error.remediation || '原生财务摘要缺失时 tdx_finance 仍可用东方财富报表与雪球指标，但会标记为降级。' })
      } finally {
        try {
          const stats = poolStats()
          if (stats) {
            add('protocol.pool', stats.acquireTimeouts ? 'warn' : (stats.ready > 0 ? 'pass' : 'warn'),
              `连接池 ${stats.ready}/${stats.size} 就绪，闲置 ${stats.idle}，在用 ${stats.inUse}，排队 ${stats.queued}，等待超时 ${stats.acquireTimeouts} 次（单次等待上限 ${stats.acquireTimeoutMs}ms）`)
          }
        } catch { /* pool stats are diagnostic only */ }
        // Only close the shared pool when the caller asked for a refresh; doing
        // it unconditionally killed concurrent tools with TDX_SOCKET_CLOSED.
        if (args.refresh) disposePool()
      }
    }
    try {
      const detail = await stockDetail({ code: '600000', market: 1, signal: ctx?.signal })
      add('source.eastmoney', detail?.price > 0 ? 'pass' : 'warn', detail?.price > 0 ? `东方财富报价成功：${detail.name} ${detail.price}` : '东方财富返回空数据')
    } catch (error) {
      // A transient fetch failure here is a degraded source, not a broken
      // plugin: the native protocol and local files still work, and this
      // endpoint is known to fail intermittently. `ok` must not flip on it.
      add('source.eastmoney', 'warn', `东方财富暂不可用（可降级）：${cancelled(error)}`, { remediation: '检查网络/代理；原生协议仍可提供行情与财务摘要，但详细财报/全市场筛选会降级。' })
    }
    if (args.deep) {
      try {
        const q = await xueqiuQuote('600000', { market: 1, signal: ctx?.signal })
        add('source.xueqiu', q?.price > 0 ? 'pass' : 'warn', q?.price > 0 ? `雪球报价成功：${q.name} ${q.price}` : '雪球返回空数据')
      } catch (error) {
        // One failing deep probe is a row in the report, never a thrown tool.
        add('source.xueqiu', 'warn', `雪球不可用：${cancelled(error)}`, { remediation: '雪球仅用于财务指标与估值交叉核对；不可用时 tdx_finance/tdx_research 会标注缺失，不影响通达信与东方财富数据。' })
      }
    } else {
      add('source.xueqiu', 'skip', '未启用深检；设置 deep=true 可测试雪球。')
    }
    try {
      const health = await sourceHealth({ signal: ctx?.signal, force: Boolean(args.refresh) })
      const summary = health.results.map(item => `${item.name}=${item.ok ? 'ok' : item.code}`).join('；')
      add('source.health', health.ok ? 'pass' : 'warn', summary, {
        details: health.results.map(item => `${item.label}：${item.ok ? `${item.latencyMs}ms` : item.message}`),
        remediation: health.ok
          ? undefined
          : '不可用的接口会自动降级（列表→datacenter 估值快照（PE/PB/市值）→原生行情快照；行业榜→datacenter 聚合或本地聚合）；tdx_finance/tdx_research 走 datacenter-web，不受列表接口影响。',
      })
    } catch (error) {
      add('source.health', 'warn', `数据源探测失败：${cancelled(error)}`, { remediation: '探测失败时各数据源仍会按「列表→datacenter 估值快照→原生行情快照」逐级降级；稍后重试或检查网络/代理。' })
    }
    try {
      ensureDataDirs()
      const test = path.join(DATA_DIRS.tmp(), `doctor-${Date.now()}.txt`)
      fs.writeFileSync(test, 'ok')
      fs.unlinkSync(test)
      add('plugin.data-dir', 'pass', DATA_DIRS.state())
    } catch (error) {
      add('plugin.data-dir', 'fail', `插件数据目录不可写：${failureText(error)}`, { remediation: '检查插件数据目录的写权限与磁盘空间；截图、缓存与板块备份都写入该目录。' })
    }
    add('plugin.version', 'pass', `${PACKAGE_JSON.name}@${PLUGIN_VERSION}；Node ${process.version}`)
    const fails = checks.filter(c => c.status === 'fail').length
    const warns = checks.filter(c => c.status === 'warn').length
    const ok = fails === 0
    return {
      ok, checks, warnings, asOf: nowIso(), home,
      summary: ok ? (warns ? `基础检查通过，但有 ${warns} 个警告。` : '全部检查通过。') : `存在 ${fails} 个失败项，相关能力可能不可用。`,
      degraded: !ok,
      source: 'tdx+eastmoney+xueqiu',
    }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) {
      return `## 通达信桥接诊断\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n修复建议：${value.error.remediation}` : ''}${value.warnings?.length ? `\n\n### 警告\n\n${value.warnings.map(w => `- ${w}`).join('\n')}` : ''}`
    }
    const rows = (value.checks ?? []).map(c => [ICON[c.status] ?? '•', c.id, c.detail])
    // Remediation was generated but never shown, so a failing check gave no hint.
    const remediation = (value.checks ?? [])
      .filter(check => check.status !== 'pass' && check.remediation)
      .map(check => `- \`${check.id}\`：${check.remediation}`)
    return [
      '# 通达信桥接诊断',
      '',
      `**结论：** ${value.summary}`,
      '',
      table(['状态', '检查项', '结果'], rows),
      remediation.length ? `\n## 修复建议\n\n${remediation.join('\n')}` : '',
      warningsBlock(value.warnings),
      '',
      metaLine(value),
      '',
      DISCLAIMER,
    ].join('\n')
  },
})
