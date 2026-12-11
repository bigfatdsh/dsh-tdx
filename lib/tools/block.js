import { bridgeTool, table, warningsBlock, metaLine, DISCLAIMER, codeListPreview, localTime } from './common.js'
import { getRuntime } from '../runtime.js'
import { locateTdx } from '../core/paths.js'
import {
  listBlocks, readBlock, createBlock, addToBlock, removeFromBlock, replaceBlock, renameBlock, deleteBlock,
} from '../tdx/blocks.js'
import { parseTdxBlockCode } from '../core/codes.js'
import { nowIso } from '../core/util.js'

function context () {
  const runtime = getRuntime()
  const home = runtime.home || locateTdx({ config: runtime.config })
  return { runtime, config: runtime.config, home }
}

const ACTIONS = ['list', 'show', 'create', 'add', 'remove', 'replace', 'rename', 'delete']

export const blockTool = bridgeTool({
  name: 'tdx_block',
  description: 'Read and edit TDX custom blocks (T0002/blocknew). Supports list/show/create/add/remove/replace/rename/delete, dry-run previews, GBK block names, automatic backups, atomic writes, journaling and read-back verification. While TdxW is running the client may need a restart before the new block is visible; the result says so explicitly.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS, description: 'Block operation. list/show are read-only; create/add/remove/replace/rename/delete write files.' },
      block: { type: 'string', description: 'Existing block name or file stem for show/add/remove/replace/rename/delete.' },
      name: { type: 'string', description: 'Block display name for create/rename. Chinese is encoded as GBK.' },
      file: { type: 'string', description: 'Optional 1–20 char file stem, uppercase letters/digits/_()-. Auto-generated when omitted.' },
      codes: { type: 'array', items: { type: 'string' }, description: 'Six-digit codes or 7-char TDX block codes (market prefix 0=SZ, 1=SH, 2=BJ). Max 5000 per block.' },
      dryRun: { type: 'boolean', description: 'Preview without writing files. Default false. Use true before destructive/bulk edits.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  timeoutMs: 60_000,
  async execute (args) {
    const { home } = context()
    const action = args.action
    if (action === 'list') {
      return { ok: true, ...listBlocks(home), asOf: nowIso(), source: 'tdx-local' }
    }
    if (action === 'show') {
      if (!args.block) return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=show 需要 block。', remediation: '先 tdx_block action=list 取得板块名称或文件名，再把它传给 block。' }, warnings: [] }
      const b = readBlock(home, args.block)
      return {
        ok: true, block: { name: b.name, file: b.file, path: b.filePath, index: b.index },
        codes: b.codes, invalid: b.invalid, count: b.codes.length, asOf: nowIso(), source: 'tdx-local', warnings: [],
      }
    }
    const opts = { codes: args.codes ?? [], dryRun: Boolean(args.dryRun) }
    if (action === 'create') {
      const name = args.name ?? args.block
      if (!name) return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=create 需要 name。' }, warnings: [] }
      return { ok: true, ...(await createBlock(home, { name, file: args.file ?? null, ...opts })), asOf: nowIso(), source: 'tdx-local' }
    }
    if (!args.block) return { ok: false, error: { code: 'INVALID_ARGS', message: `action=${action} 需要 block。` }, warnings: [] }
    if (action === 'add') return { ok: true, ...(await addToBlock(home, { block: args.block, ...opts })), asOf: nowIso(), source: 'tdx-local' }
    if (action === 'remove') return { ok: true, ...(await removeFromBlock(home, { block: args.block, ...opts })), asOf: nowIso(), source: 'tdx-local' }
    if (action === 'replace') return { ok: true, ...(await replaceBlock(home, { block: args.block, ...opts })), asOf: nowIso(), source: 'tdx-local' }
    if (action === 'rename') {
      const name = args.name
      if (!name) return { ok: false, error: { code: 'INVALID_ARGS', message: 'action=rename 需要 name。' }, warnings: [] }
      return { ok: true, ...(await renameBlock(home, { block: args.block, name, file: args.file ?? null, dryRun: Boolean(args.dryRun) })), asOf: nowIso(), source: 'tdx-local' }
    }
    if (action === 'delete') {
      return { ok: true, ...(await deleteBlock(home, { block: args.block, dryRun: Boolean(args.dryRun) })), asOf: nowIso(), source: 'tdx-local' }
    }
    return { ok: false, error: { code: 'INVALID_ARGS', message: `未知 action：${action}` }, warnings: [] }
  },
  render (_args, value) {
    if (value?.ok === false && value?.error) return `## 板块操作未完成\n\n**${value.error.code}**：${value.error.message}${value.error.remediation ? `\n\n${value.error.remediation}` : ''}`
    if (value.blocks) {
      const rows = value.blocks.map(b => [b.index, b.name, b.file, b.exists ? '✅' : '❌', b.count ?? '—', b.invalid ? `⚠️ ${b.invalid}` : '', b.lastModified ? localTime(b.lastModified) : '—'])
      return [
        '# 通达信自定义板块',
        '',
        `配置：${value.cfgPath}；槽位：${value.slots}；记录大小：${value.recordSize}B`,
        '',
        table(['#', '名称', '文件', '文件存在', '证券数', '无效行', '修改时间'], rows),
        warningsBlock(value.warnings),
        '',
        metaLine(value),
      ].join('\n')
    }
    if (value.dryRun) {
      return [
        `# 板块预演：${value.block?.name ?? '—'}`,
        '',
        `- 操作：${value.operation ?? '—'}；文件：${value.block?.file ?? '—'}`,
        `- 预计数量：${value.counts?.before ?? '—'} → ${value.counts?.after ?? '—'}`,
        `- 变更代码数：${value.changedCodes ?? '—'}`,
        value.codes ? `- 预演结果代码：${codeListPreview(value.codes, 80)}` : '- 该操作会移除板块记录',
        `- 目标路径：${value.block?.path ?? '—'}`,
        '- **仅预演，未写入任何文件。**',
        warningsBlock(value.warnings),
        '',
        metaLine(value),
      ].join('\n')
    }
    if (value.codes) {
      return [
        `# 板块：${value.block?.name ?? '—'}（${value.block?.file ?? '—'}）`,
        '',
        `- 证券数：${value.count ?? value.codes.length}`,
        `- 路径：${value.block?.path ?? '—'}`,
        `- 代码：${codeListPreview(value.codes, 120)}`,
        warningsBlock(value.warnings),
        '',
        metaLine(value),
      ].join('\n')
    }    const b = value.block
    return [
      `# 板块${value.dryRun ? '预演' : '写入'}：${b?.name ?? '—'}`,
      '',
      `- 操作：${value.operation ?? '—'}；文件：${b?.file ?? '—'}`,
      `- 数量：${value.counts?.before ?? '—'} → ${value.counts?.after ?? '—'}；${value.dryRun ? '**未写文件**' : value.changed === false ? '内容未变' : '**已写入并校验**'}`,
      value.backup ? `- 备份：${value.backup}` : '',
      value.backupRetention?.removed ? `- 备份保留：已清理 ${value.backupRetention.removed} 个旧备份（策略：每块最近 ${value.backupRetention.keep} 个且 ${value.backupRetention.days} 天内）。` : '',
      value.verified ? `- 校验：cfg ${value.verified.cfgHash?.slice(0, 12)}… / blk ${value.verified.blkHash?.slice(0, 12) ?? '—'}…` : '',
      value.clientReloadRequired ? '- ⚠️ 通达信正在运行，客户端可能需重启后才能看到新板块；请勿在旧客户端中再次保存该板块。' : '',
      warningsBlock(value.warnings),      '',
      metaLine(value),
    ].filter(Boolean).join('\n')
  },
})
