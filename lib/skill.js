export const SKILL = {
  name: 'tongdaxin-bridge',
  description: 'Windows 通达信（TDX）桥接工作流：原生行情、财报研究、板块编辑、UI 控制与输出前自检。',
  whenToUse: '用户提到 A 股行情、通达信/tdx、自选股/自定义板块、财报/F10/雪球，或要求按条件选股并自动建板块时加载。',
  content: `# 通达信桥接工作流

本技能配合 dsh-tdx 插件使用。数据来自通达信原生 7709 协议、本地 vipdoc/blocknew、东方财富和雪球。严格区分数据源与时间，禁止把降级数据描述成实时原生数据。

## 1. 先体检，再取数
- 新会话、通达信升级、插件升级或出现异常时，先调用 \`tdx_doctor\`。重点看 \`protocol.quote\`、\`tdx.local-data\`、\`source.eastmoney\` 和 \`tdx.blocks\`。
- 失败项不要猜测修复；按返回的 remediation 处理。原生协议失败时，插件会降级到东方财富并在 \`source/degraded/warnings\` 中标注；最终回答必须披露降级和延迟。
- 指数代码用 \`SH000001\`（上证指数），不要用 \`000001\`（平安银行，深市）。北交所代码如 \`BJ920001\`。

## 2. 查询与分析的顺序
1. \`tdx_market\`：市场概览、交易日历、代码/名称搜索。
2. \`tdx_quote\`：实时/最近快照；最多 80 只。单只时返回五档。
3. \`tdx_kline\`：日/周/月/分钟 K 线，必要时 \`adjust=qfq\`；结合技术摘要。
4. \`tdx_finance\`：通达信财务快照 + 东方财富报表 + 雪球交叉核对；注意报告期和“ROE 为报告期累计，未年化”。
5. \`tdx_research\`：F10 公司资料、雪球行情/财务、路线目录；需要原文时优先 \`source=tdx-f10\`。
6. \`tdx_analyze\`：多维评分、风险标记、关键价位与情景框架；需要图时加 \`includeChart=true\` 或调用 \`tdx_chart\`。
7. \`tdx_screen\`：条件选股；技术面会按成交额抽样并报告覆盖率。需要全部扫描时显式传 \`maxCandidates=0\`，并接受更长时间。
8. \`tdx_range\`：历史区间扫描（全市场本地日线）。问“2020–2022 年的区间高/低、现价在区间中的位置、最大回撤、16 个月回撤”这类快照答不了的问题时用它。排序基于未复权本地日线，返回行会用原生除权事件前复权（†）并可用实时价校准；可直接 \`blockName\` 建板块。

## 3. 板块写入规则（必须遵守）
- 先用 \`tdx_block action=list/show\` 确认现有板块，再用 \`dryRun=true\` 预演。
- 正式写入后检查 \`verified\`、\`backup\`、\`warnings\`。工具会原子写入并回读校验（逐条比对代码）。
- 如果 \`clientReloadRequired=true\`：文件已生效，但通达信客户端可能需重启才能看到；不要在旧客户端里再次保存该板块，以免覆盖。
- 板块名只能用 GBK 能表示的字符（中文、英文、数字、常见符号）；emoji 等会被直接拒绝且不写任何文件。
- 指数可以写入板块：按通达信原生 7 位格式落盘（如 \`SH000001\`→\`1000001\`、\`999999\`→\`1999999\`，与客户端自选股 \`zxg.blk\` 的写法一致），结果会带提示；本插件只适配 A 股股票，请在客户端中确认显示。
- 选股 + 建板块可以直接用 \`tdx_screen\` 的 \`blockName\` 参数；批量结果先限制 \`limit\`，再写板块。
- 删除板块前先备份（工具自动备份）并 \`dryRun=true\` 确认；不要删除最后一个板块。

## 4. UI 操作
- \`tdx_ui status/screenshot\` 只读，优先用截图核对界面；截图会尽量保持最小化状态。
- \`tdx_ui preset\` 的已知路径：quote（发送 \`60{ENTER}\` 打开沪深行情列表，不需要 code）、minute（代码+Enter）、kline（代码+Enter+F5）、f10（代码+Enter+F10）、finance/news（同样打开 F10 资料页，通达信没有独立快捷键）、back（ESC）、refresh（F5）。
- \`tdx_ui keys\` 使用 SendKeys 语法；先截图确认当前窗口，避免在错误窗口发送按键。工具会先把通达信切到前台并校验：前台窗口不是通达信时返回 \`TDX_UI_NOT_FOREGROUND\`，不发送任何按键。
- \`tdx_ui action=open\` 与 \`action=clipboard\` 不需要通达信客户端运行。
- 雪球页面：用 \`tdx_research source=routes\` 取 URL，或 \`tdx_ui action=open\` 打开默认浏览器；不要在无证据时声称页面内容。

## 5. 输出前自检（强制）
- 任何投资分析、选股结论或板块编辑汇报，交付前调用 \`tdx_verify\`。
- 把正文放入 \`draft\`；关键数字用 \`claims\` 逐条声明（代码、字段、值）。\`strict\` 仅在你已经能提供全部证据时使用。
- 处理规则：
  - \`FAIL\`：必须修正后重检；不得把 FAIL 的结果直接交付。
  - \`WARN\`：逐条处理；无法消除的警告要在最终回答中明确写出。
  - \`PASS\`：仍需人工复核风险声明。
- 最终回答必须包含：数据时间/asOf、来源、关键风险、以及“研究参考，不构成投资建议”。不要写“保证收益/必涨/无风险”。

## 6. 常见失败与恢复
- \`TDX_TOOL_TIMEOUT\` / \`TDX_POOL_TIMEOUT\` / \`TDX_REQUEST_TIMEOUT\` 是可重试信号，不是永久故障：直接重跑该步即可。若连续出现，调用一次 \`tdx_doctor\` 看 \`protocol.pool\` 行（就绪/在用/排队/等待超时次数）；不要等一个已经超时的调用自己返回，也不要反复压 20 次以上。
- \`TDX_PROTOCOL_AUTH_FAILED\`/原生报价失败：服务器协议可能升级；不要反复重试数十次。用 \`tdx_doctor\` 确认，降级东方财富并披露。
- \`TDX_BLOCK_CONFLICT\`：文件被通达信并发修改；重新 list 后再 dry-run，不要强行覆盖。
- \`TDX_BLOCK_VERIFY_FAILED\`：插件会自动恢复备份；报告失败，不要声称已建板块。
- 本地日线过期：\`tdx_kline\` 会用原生协议/东方财富补洞；在回答里注明“本地数据截止日期”。
- \`NO_EVIDENCE\`/claim 不符：先补证据（quote/finance/kline），再改写文本；不要用模糊措辞掩盖数字错误。
`,
}
