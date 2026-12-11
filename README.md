# dsh-tdx（通达信一体化插件）

> 当前版本：**0.18.0**（升级后必须重启 DSH 才生效）
>
> 适配范围：**A 股股票**（沪深主板/创业板/科创板/北交所）。指数仅用于市场环境与相对强弱，
> 可转债、基金/ETF、债券、国债逆回购、B 股等非股票品种不在本插件的数据口径内，
> `tdx_quote` / `tdx_analyze` / `tdx_kline` / `tdx_chart` 会以 `INVALID_CODE` 显式拒绝，而不是返回口径错误的价格。

Windows 通达信（TDX）与 DeepSeek Harness 的**单 bundle** 桥接插件：一个包同时提供
**桥接工具**与**专用 Agent 预设**，两者共享同一份 `lib/`，不再需要两个互相依赖的插件包。

| 层 | 行 id | 内容 |
|---|---|---|
| Host 插件 | `tdx-bridge` | 13 个 `tdx_*` 工具 + `tongdaxin-bridge` 工作流技能 |
| Agent 预设 | `preset-tdx-analyst` | 「通达信研究官」（`tdx-analyst`）：persona + 只读工具 + TDX 工具白名单 |

两行写在同一个 `cordis.patch.yml` 里，由同一个 bundle 提供；`plugin_manager` 只会看到一个
bundle `dsh-tdx`，但预设与工具的生命周期依旧彼此独立（工具缺失时预设会显式激活失败）。

## 它做什么

1. **读**：原生 7709 行情、日/周/月/分钟 K 线、TDX 财务快照、F10 公司资料；东方财富全市场快照与三大报表；雪球行情/财务指标。
2. **写**：读取/创建/增删改通达信自定义板块（`T0002/blocknew`），自动备份、原子写入、回读校验、操作日志。
3. **控**：Windows 端通达信窗口状态、PrintWindow 截图、聚焦、SendKeys、剪贴板、浏览器打开雪球页面。
4. **自检**：`tdx_verify` 把草稿中的代码、名称、日期与关键数字同刚取得的证据按口径核对；不一致返回 FAIL，抽不到证据或无法解析的声明返回 WARN 并说明原因（`strict=true` 时缺免责声明即 FAIL）。裸词「营业收入/营收」「净利润/净利」按两个口径任一命中并记录命中口径，显式限定词（营业总收入 / 归母净利润 / 扣非）只与同口径证据比对。
5. **受控工作台**：`tdx-analyst` 预设把上述能力收进一个只读、无 shell、强制自检的研究员角色。

## 获取

```bash
git clone https://github.com/bigfatdsh/dsh-tdx.git
```

## 安装与升级

```text
plugin_manager install_bundle target="<本仓库所在路径>"
```

- 安装后工具列表出现 13 个 `tdx_*` 工具，技能目录出现 `tongdaxin-bridge`，新建会话的预设选择器出现 **通达信研究官**。
- 升级/安装后**必须重启一次 DSH**：`PLUGIN_VERSION` 等模块常量在 import 时读取并缓存，HMR 不会替换已加载的宿主模块代次（界面上的工具也能继续用旧代码，容易误判"已生效"）。重启不影响通达信文件与本插件数据。
- 升级：先 `remove_bundle` 再 `install_bundle`，或直接重装同一目录；两行会整体替换，不会残留旧行。

### 从 v1 迁移（dsh-tdx-bridge + dsh-tdx-analyst-preset）

v2 把两个包合并为一个。迁移只需三步：卸载两个旧 bundle、安装 `dsh-tdx`、重启（可选）。
以下保持不变，因此迁移是**无损**的：

- 工具名（13 个 `tdx_*`）、技能名 `tongdaxin-bridge`、预设 id `tdx-analyst` 与行 id 全部不变；
- 数据目录仍为 `%USERPROFILE%\.dsh\tdx-bridge\`（可用环境变量 `DSH_TDX_DATA` 覆盖），历史备份、截图、图表、config.json 原样沿用；
- 用户配置 `~/.dsh/tdx-bridge/config.json` 的字段与优先级不变。

## 工具

| 工具 | 用途 |
|---|---|
| `tdx_doctor` | 环境/协议/原生报价/K线/财务/板块/备源/数据目录体检 |
| `tdx_market` | 指数、涨跌家数、成交额、行业排行、本地数据覆盖、交易日历、代码搜索 |
| `tdx_quote` | 原生 7709 实时报价（≤80 只），单只含五档 |
| `tdx_kline` | 日/周/月/1/5/15/30/60 分钟 K 线，本地历史合并、补洞、qfq、技术摘要 |
| `tdx_finance` | 通达信财务快照 + 东方财富三大报表 + 雪球交叉核对 |
| `tdx_research` | 通达信原生 F10、雪球行情/财务、东方财富估值、路线目录 |
| `tdx_screen` | 基本面/技术面选股（实时快照）；可自动创建/更新通达信自定义板块 |
| `tdx_range` | 历史区间扫描：全市场本地日线的区间高/低、位置、涨跌、最大回撤；可一键建板块 |
| `tdx_analyze` | 多维评分、风险标记、关键价位、条件情景、图表 |
| `tdx_block` | 板块 list/show/create/add/remove/replace/rename/delete，预演/备份/校验 |
| `tdx_ui` | 窗口状态、PrintWindow 截图、聚焦、SendKeys、浏览器打开 |
| `tdx_verify` | 交付前自检：数值 claim（按口径）、代码/名称/日期、归属、报告期、来源时效、合规措辞、免责声明 |
| `tdx_chart` | 生成 K 线 + MA + 成交量 + MACD SVG |

## 历史区间扫描（`tdx_range`）

`tdx_screen` 只有“当下快照”的字段，`tdx_kline` 只能一次看一只，于是“2020–2022 年的区间高/低、现价在区间里的位置、16 个月最大回撤”这类问题在会话里做不了——除非让模型循环读 4,000+ 个本地日线文件。`tdx_range` 把这个循环做进插件：

```text
tdx_range from=2020-01-01 to=2022-12-31 criteria=[{"field":"drawdownPct","op":"lt","value":-60}]
          sortBy=drawdownPct order=asc limit=50 blockName=深度回撤池 blockDryRun=true
```

- **读取**：`lib/tdx/history.js` 对每个 `.day` 只读首尾两条记录做线性定位，再一次性读窗口切片；估算不足时自动重读纠偏。全市场 5,700+ 文件约 **2–3 秒 / 65 MB**（对比整文件读取约 640 MB）。
- **统计**：区间最高/最低及其日期、现价在区间中的位置、区间涨跌、最大回撤、波动率、日均成交额、样本数。
- **口径**：排序与筛选在未复权本地日线上完成（快）；返回行再用原生除权事件**前复权**（† 标记）并重排，现价取原生实时报价，所以“距区间高点”可以直接读。
- **一键板块**：`blockName` 直接建/追加板块，`blockDryRun=true` 先预演。
- 本地日线截止日期会明确写出；若通达信本地数据过期，回答必须注明。



## 通达信研究官预设（`tdx-analyst`）

不是“换一段提示词”，而是一个受控组合：

- **强制检查** 13 个 `tdx_*` 工具存在；缺失时预设激活失败并给出安装/启用提示，避免“看似是研究官、实际没有行情能力”的静默失败。
- **只保留** TDX 全局工具；关闭 shell、write/edit/apply_patch、jobs、subagent、workflow、office、plugin_manager 等高风险能力。
- **提供** 只读文件/图片、网页搜索/抓取、skill、todo、ask_user、present，足以完成 F10 截图读取、新闻核对、任务计划与报告呈现。
- **内置** 4.5k 字中文研究官 persona：来源/as-of、事实/推断/情景分层、板块 dry-run、UI 安全、FAIL 不得交付、合规与免责声明。
- 内置长会话压缩、工具结果截断与当前时间上下文。

选择方式：新建会话 → Agent 预设选择器 → **通达信研究官**。截图分析需选择支持视觉输入的模型；
纯文本模型下 `read_image` 不可用，数值研究流程不受影响。

## 架构不变量（selfcheck 会强制）

1. **工具清单单一事实来源**：`lib/tools/index.js` 定义 roster，预设白名单与 README 工具表都由它校验。
2. **共享语义只有一份**：`lib/core/universe.js` 独占 `matchUniverse` / `isSTName` / `mapLimit`；两个筛选入口不再各写一套（历史上 `universe=main` 在快照路径曾因 `row.board` 缺失而恒为空）。
3. **只抛类型化错误**：`lib/` 内不允许 `throw new Error(...)`，一律 `BridgeError(code, message, remediation)`，保证模型能读到可重试与修复建议。
4. **每个工具都有严格 schema 与渲染器**：`parameters.additionalProperties === false`、`output.render` 必须存在。
5. **运行时零外部依赖**：`lib/` 只 import Node 内置模块与包内相对路径，DSH 升级不会导致加载失败。
6. **所有等待都有预算**：`lib/core/timeout.js` 的 `BUDGET` 是唯一来源；池排队、单次请求、名称索引、工具调用四层都有上限并会真正取消。
7. **文档不漂移**：README 工具表与 roster 完全一致，缺一个/多一个都会让 selfcheck 失败。

## 架构

```text
dsh-tdx/
├─ index.js              Host 行：注册 13 个工具 + 技能（只用 ctx.tools / ctx.get('skills')）
├─ policy.js             预设行：把全局工具白名单收敛到工具 roster（从 lib 导入，不重复维护）
├─ cordis.patch.yml      同一个 insert 列表里的两行：tdx-bridge + preset-tdx-analyst
├─ lib/
│  ├─ core/              错误、路径、配置、状态、HTTP、代码表、GBK
│  ├─ tdx/               7709 协议、本地数据、板块、provider 编排、桌面控制
│  ├─ providers/         东方财富、雪球
│  ├─ analysis/          指标、分析、选股、自检、图表
│  ├─ tools/             13 个模型工具（index.js 是工具清单的单一事实来源）
│  ├─ skill.js           工作流技能正文
│  └─ runtime.js         进程内运行态
├─ scripts/              PowerShell UI/GBK 辅助 + selfcheck.mjs + smoke.mjs + verify-cases.mjs + verify-adversarial.mjs + chart-geometry.mjs
└─ test/                 unit.mjs（协议/指标/板块/校验）+ verify/chart/contracts/providers/blocks 五套回归
```

设计约束（保持即可持续）：

- 运行时模块**只**依赖 Node 内置模块与包内相对路径，不 import DSH 内部 API —— DSH 升级不会让插件“加载失败”。
- 工具清单只在 `lib/tools/index.js` 定义一次；`policy.js` 的 allow-list 由它派生，新增/改名工具不会造成预设权限漂移。
- 所有降级（原生协议失败 → 东方财富/雪球）都带 `source/degraded/warnings`，绝不把备用源伪装成通达信实时数据。
- `tdx_doctor` 覆盖安装、进程、本地数据、板块配置、原生报价/日线/财务、东方财富、雪球；失败项带 remediation。

## 数据语义修复（0.4.0，对应 2026-11-30 测评报告）

| 问题 | 修复 |
|---|---|
| P0 报价身份错配（请求 `000016`/`113001` 却渲染 `600839 四川长虹`） | `nativeQuotes` 按**请求键**过滤响应记录；缺失代码进 `missing` 数组并在结果里单独列出，绝不占用主表 |
| P1 指数被当个股取财报（`SH000001` → 平安银行财报） | `finance()` / `analyze()` 入口对 `isIndex` 抛 `TDX_INDEX_NO_FINANCE` / `TDX_INDEX_NO_ANALYSIS`；0.18.0 起工具层统一为 `INVALID_CODE`（指数没有财务报表）。原生财务全 0 视为缺失，不参与比率与交叉核对 |
| P1 `isIndex` 市场无关（`000688`/`000016` 深市个股被判指数） | 改为 **market-scoped**：`000xxx`/`932xxx` 只在沪市、`399xxx` 只在深市、`899xxx` 只在北交所；深市 `000688`、`000016` 恢复原生 K 线 |
| P1 复权口径错标（`hfq` 实为 qfq、周/月 qfq 实为不复权） | 实现真正的 `hfq`（按事件后向缩放）与**先复权再聚合**的周/月序列；`result.adjust` 写实际生效口径，失败时降级为 `none` + `degraded` |
| P1 自检误杀/漏放 | claim 单位归一（亿/万/千/元、`-1.59%` 字符串）、名称反解比对（`工商银行（600000）` 会报 NAME_MISMATCH）、代码提取忽略金额数字、合规措辞去重并附原文 |
| P1 `tdx_range` 双时间轴/名称缺失/复权后不重筛 | 同时输出 `dataCutoff`（本地截止）与 `priceAsOf`（现价时间），相差 >30 天显式告警；无实时价（停牌/退市）默认剔除（`includeNoQuote` 可保留）；复权后重新应用 criteria 并重排 |
| P2 F10 静默截断 | 按字符预算分页并在末尾追加"已截断"标记，不再截断半个字符 |
| 附带 | 非法 `period` 报 `INVALID_ARGS`；`204xxx`/`1318xx` 回购、`880/881/999` 板块指数不再进入股票池；`tdx_doctor` 不再因"进程未运行"把原生成功标成降级 |

## 0.12.0：口径收敛与架构收口（对应 0.11.0 测评）

这一轮把"同一个数字在不同工具里含义不同"这一类问题从**逐处修补**改为**结构性收敛**：

| 项 | 修复 |
|---|---|
| **PE 口径（唯一源头）** | 新增 `lib/analysis/valuation.js`：`peProfile()` 让 PE 值永远带着自己的口径（TTM/动态/静态）行走，`comparablePe()` 只在**同口径**之间比较。`tdx_analyze` 的正文、评分、信号全部读同一个 profile，TTM 缺失时显示「PE(动态)…（TTM 缺失，未按 TTM 标注）」而不再冒充 TTM |
| **行业同行口径** | 东财行业同行请求补 `f164`/`f114`，中位 PE 拆成 TTM 与动态两份（`medianPeTtm`/`medianPeDynamic`），估值只在口径一致时做同行校正；口径不一致会显式告警并在评分说明里写"仅自身 PE/PB" |
| **信号裁决** | 新增 `adjudicateSignals()`：按信号强度加权给出「综合研判：偏空｜多方 0.5 / 空方 1，净分 -0.5（1 组多空冲突已按权重裁决）」，不再让"偏空 MACD"和"偏多业绩"并列而无人裁决 |
| **指标窗口与回撤口径** | `ema()` 改用前 `period` 个值的 SMA 作种子；`maxDrawdownStats()` 固定 252 根回看并返回 `window/complete`；`tdx_kline` 渲染窗口与**指标窗口**解耦（`count=60` 也按 260 根算指标），实测 count=60/120/250 的 MA250、RSI14、MACD 柱完全相同 |
| **连接阶段可取消** | `TdxConnection.connect({signal})` 全程接 abort，握手拥有**单一 deadline**（connect+INIT+AUTH 共享 `timeoutMs`），abort 立刻销毁 socket，不再留下半建连接占池槽 |
| **结果信封** | 新增 `normalizeEnvelope()`：所有 13 个工具统一携带 `ok/degraded/warnings/asOf`，缺失字段在 `bridgeTool` 边界补齐；审计日志拆成 `ok`（是否产出结果）/`resultOk`（业务是否成功）/`verdict`/`threw`，`tdx_verify` 判 FAIL 不再被记成工具故障 |
| **告警去重** | `tdx_verify` 对同一涨跌幅错误不再同时报 `CLAIM_MISMATCH` 与 `PCT_MISMATCH` |
| **工具输出层** | `tdx_quote` 缺码告警统一为 `SH600001`（正文与 warnings 同源），**无法解析的代码不再被静默丢弃**（正文列"无法识别（已跳过）"、`rejected` 字段、warning 三处一致；全非法时仍返回 `INVALID_CODE`（0.18.0 起空 `codes` 是 `INVALID_ARGS`））；`tdx_range` 的 abort 改为抛可重试错误（不再把半复权结果当成功返回）；`tdx_finance` 银行毛利率显示 `—` 并注明"金融业无毛利率口径"；`tdx_research` 全分支补 `ok` 与 `warnings[]` |
| **"本地代码表"口径** | 查清 `tdx_market` 5608 与 `tdx_range` 5638 的差异**不是笔误**：前者用严格 A 股号段，后者按 `assetType==='stock'`。差的 30 个文件是 27 个债券类（沪 530/551、深 201872 国债）+ 3 个号段缺口（深 302132 创业板新号段、沪 689009 CDR、深 399300 指数副本）。现统一为 `localCodeTable()` 单一口径（5608），并显式说明未计入的文件（0.18.0 起按号段分类后只剩 2 个：深 302132、沪 689009）与本地日线截止日 |
| 工程面 | 单测 44 → **50 项**（新增 PE 标签、跨口径比较、信号裁决、回撤定窗、EMA 收敛、结果信封 6 项不变量）；`buildReport` 导出以便离线测试渲染文案 |

## 0.18.0：交付门禁、图表几何、写入安全与数据源纪律（对应 0.16.0 第八轮测评）

| 项 | 修复与实测 |
|---|---|
| **`tdx_verify` 96 条对抗用例只对 62 条** | `claims.js` 改为声明式字段表（41 个字段，正文与 `claims[]` 共用）；裸年份不再当区间窗口，任何跳过都产出 `WINDOW_SKIPPED` / `PERIOD_UNRESOLVED`；同比/环比独立成 changes 分支并绑定最近的指标词；报告期支持前三季度/上半年/一季度/Q1–4/单季并按候选集合命中；归属改用全量名称表反查、显式代码优先、指数别名不压代码；`strict=true` 时缺免责声明即 FAIL；未知 claim 字段 `INVALID_ARGS`。冻结证据对抗套件 **171/171**，硬假通过 0、硬假失败 0 |
| **口径** | 营业总收入/营业收入、归母/净利润、PE(TTM)/动态/静态、总市值/流通市值各取各的证据；裸词「营业收入/营收」「净利润/净利」按两个口径任一命中并记录命中口径，显式限定词严格、缺口径只 WARN；容差按字段分级（价格绝对 0.01 元，比率/倍数/金额 1% 相对且不低于书写精度） |
| **一次取消污染财报缓存 30 分钟** | 所有 provider 缓存写入点加 `signal.aborted` 守卫；`fetchReport` 取消即上抛；预取消直接 `TDX_ABORTED`，不取数、不降级、不写缓存；AbortError 中文化；`finance` 按「缺任一报表即降级」计算 `degraded`。实测「预取消 → 正常调用」3 轮均完整、`degraded=false`、无 aborted 残留 |
| **图表** | MA/DIF/DEA 折线加 `<clipPath>` 裁剪到各自面板；y 轴仅在 ≤15% 蜡烛区间内为 MA 扩张；x 轴标签按 1.3× 标签宽抽稀并保留末根；y 刻度保证 ≥3；画布 640→660 给页脚留白；标题带市场前缀；ADX 改为标准 Wilder（±DM 与 TR 同一平滑），与独立实现逐点偏差 <1e-13 pp。90 图矩阵 **90/90** |
| **写入安全** | 板块名 GBK 预检（不可表示即 `INVALID_BLOCK_NAME`、零写入）；冲突检测覆盖 cfg 与 `.blk`，并在原子 rename 前再做一次「最后一刻复检」；失败只恢复本次真正写过的文件，外部并发改动保留；`.tmp` 失败即清并预清扫；备份保留策略（每块最近 50 个且 30 天内，可配）；写入后逐条回读，缺码即回滚 |
| **UI** | `open`/`clipboard` 不再要求 TdxW 运行；`focus`/`keys` 校验前台窗口必须是 TdxW，否则 `TDX_UI_NOT_FOREGROUND` 且不发任何按键；错误渲染输出 code / message / 修复建议 |
| **参数契约** | `kline`/`range`/`chart`/`screen`/`finance`/`quote` 的越界与非法参数一律 `INVALID_ARGS` / `INVALID_CRITERIA` + 合法范围（不再静默钳制），并先校验后扫描（range 非法参数 24.5s → 3ms）；市场与代码不匹配给明确错误；`cleanCode` 拒绝 `600519abc` 这类尾随字符 |
| **品种守卫** | `quote`/`analyze`/`kline`/`chart` 对 ETF/基金、可转债、债券、回购、B 股显式 `INVALID_CODE`；`analyze` 对指数同样拒绝；`market search` 仍可搜到但每行带 `assetType`；非法行情时间显示为「—」 |
| **可观测性** | 所有结果（含失败）统一 `source`（失败为 `none`）；所有渲染统一带免责声明；`range` 计数自洽（扫描 = 有效 + 空/缺失 + 样本不足 + 无法统计，并给出 `unusable`）；`screen` 的「评分」改为 `rankPercentile`（排名百分位）并注明不可跨日/跨池比较；`finance` 缺值整行不渲染（不再有 `—%`），并给出口径标签与 `calibers` 字段 |
| **性能** | 连接池默认 6→10（`screenConcurrency`）；`bars` 与除权事件并行取数，除权事件按 `market:code` 缓存 10 分钟；内存缓存 500 FIFO → 2000 LRU（600 候选下原先 100% miss）。screen momentum 约 12s → 约 6s |
| **启动与路线** | 导入 `index.js` 不再建数据目录（数据目录只读也能加载）；skill 注册失败告警而非静默；`research routes` 目录扩到 43 条 |

## 0.17.0：板块文件名、银行负债与 datacenter 估值兜底

| 问题 | 修复与实测 |
|---|---|
| 板块文件名带 `%`/`~` 等字符被判"缺失" | 文件名白名单从 `[A-Za-z0-9_()-]` 扩到 `% ~ . @ # & $ ! +`（拒绝 `..` 与路径分隔符）。实测 `60%`、`XH30~`、`A.B`、`X@1` 均能正确定位并读出成分数 |
| 银行"总负债"取成 67.31 亿（真实 9.61 万亿） | 新增 `lib/analysis/balance.js`：`负债合计 → 总资产−总权益（东财）→ 总资产−净资产（通达信）→ 流动+长期负债（近似，显式标注）`。浦发银行实测 **总负债 9.61 万亿、资产负债率 91.91%** |
| push2 列表被 TLS 重置 → PE/PB/市值全废、选股退化为 ROE 代理 | 新增 `lib/providers/datacenter.js` + `valuationSnapshot()`：从 datacenter-web `RPT_VALUEANALYSIS_DET` 拉全市场估值（**5,582 只、含北交所 358 只、PE 100%、市值 100%，约 1 秒**），作为列表接口失败后的第一兜底；`tdx_screen value` 恢复真实的 PE/PB/市值选股，行业榜也改由该快照聚合 |
| 选股标签打印 `PE 3.15885604` | 标签统一 `round(…, 2)`（PB 同样处理） |
| 诊断文案仍写"降级到原生快照" | 统一为 **「列表 → datacenter 估值快照（PE/PB/市值）→ 原生行情快照」**，`source.health` 新增 `eastmoney.valuation` 探测项，doctor 展示该能力矩阵 |

## 0.16.0：校验重构、图表对齐与契约修复（对应 0.15.0 第六轮测评）

**根因**：`tdx_verify` 一直是"遇到一个错例就补一条正则"，没有"数字是什么"的模型
——属于哪个指标、什么口径、哪个报告期、归属哪只证券、是否被否定。于是同一类错误
反复出现：编造数字（千分位/负数/区间/全角％）不被抽取而默认通过，正确内容（同比、
报告期、流通市值、"不保证收益"）又被当成错。本轮把它重构成一个**声明式抽取层**：

- 新增 `lib/analysis/claims.js`：`extractClaims()` 输出 `facts`（指标+数值+单位+区间+报告期）、
  `changes`（涨跌幅+区间/同比/日期标记）、`compliance`（绝对化措辞+否定判定）；
  数值正则支持千分位、负数、`A-B` 区间、`万亿/亿/万/千`、`%` 与 `％`。
- `verify.js` 对每条事实做**归属消解**：同句内最近的前置代码/名称优先；无主语且仅一只
  证券时直接归属；无主语但多只时用"任一匹配"（任一标的的真实值命中即视为真实），
  全部不命中才判 `FACT_MISMATCH`；无法取得证据时明确 `UNVERIFIED_FACT`，绝不静默跳过。
- 报告期与同比：`2026 中报净利润` 对比该期快照（`performance` 行），`2024 年营收` 对比
  历史行；`同比上涨 x%` 对比 `revenueYoY/profitYoY`；年份/报告期不在快照内 → 只告警不判伪。
- 价格类 claim 改为**绝对容差 0.02 元**（此前 2% ≈ ±29.6 元）；`reportDate` 按日期归一；
  `1.85万亿` 可解析；`price:"abc"` 输出"无法比较"而不是 `—%`。

| 问题 | 修复与实测 |
|---|---|
| 日期开头的当日涨跌幅被当区间收益 | 只在**关键词与数字之间**判定区间；`12 月 2 日涨跌幅 +9.99%` → `PCT_MISMATCH`（fail） |
| 千分位/负数/区间数字不抽取 | `99,999 亿`、`-999 亿`、`9999-10000 亿` 均抽出并判伪 |
| 多标的主语归属错误 | 正确句式（A 收盘…；B 收盘…。总市值 X、B 总市值 Y）→ pass；无主语编造 → fail |
| `不保证收益` / `建议不要满仓` / `无风险利率` / `白酒龙头（600519）` / `定增（123456）` | 不再误杀（否定判定、术语白名单、描述性别名、债券代码） |
| 图表指标与蜡烛错位 | 指标在取回窗口（≥260 根）计算，绘制窗口统一 `offset` 切片：实测 60/120/250 根时蜡烛数 = MA20 点数 = 条数，MACD 与价格面板同日 |
| MACD DEA 用 0 播种 | DEA 直接对 DIF 做 EMA：线性序列 `dea[33]=7.00、hist[33]=0.00`（此前 6.06/1.879） |
| SMA 遇 null 永久错 / RSI 全平 100 / KDJ null 尖峰 | 窗口重算（null 只污染所在窗口）、全平 RSI=50、KDJ 跳过含 null 窗口 |
| 取消被当"源故障/成功" | `quotes`/`bars`/`finance` 在 abort 时抛 `TDX_ABORTED`，不再继续请求备源，也不写缓存；缓存 key 排序但返回值按请求顺序重排 |
| `screen sortBy/limit` 静默 | 技术分支也按 `sortBy` 排序；`limit` 越界/非整数 → `INVALID_ARGS`（不再 0→30） |
| `finance statements/periods` 无效 | `statements:false` 真正剥离报表；`periods` 非 1–8 整数 → `INVALID_ARGS` |
| 脏数据炸表 | 坏时间戳 `1e15` 不抛 RangeError；逐行 try/catch，坏行跳过 |
| 本地代码表缓存与 home 无关 | 缓存按 home 键控，空表不缓存（换到 `D:/new_tdx` 立即拿到 9726 条） |
| 其余 | 7 位代码不再截断、字符串 `codes` 不再按字符拒、审计 `degraded` 与 warnings 一致、`evidenceIds` 渲染到输出、`livePrice=false` 列名改"本地收盘"、月/周未收盘告警、`399300` 名称、`list` 时间本地化、`create` 空列表拒绝、GBK 无法编码的名称给出警告、UI preset `quote` 与 `minute` 区分且 `back/refresh` 无需代码 |

新增 `scripts/verify-cases.mjs`：24 条真值/伪造行为用例（干净文案必须 pass、编造必须 fail），
随 `smoke` 之外单独运行，防止校验器再次向任一侧漂移。

## 0.15.0：校验可信、写入无歧义（对应 0.14.0 测评）

| 问题 | 修复 |
|---|---|
| **P0 `tdx_verify` 可被正确 claim 绕过** | 正文事实核对不再因"同字段已有 claim"而跳过：正文写"营收 5000 亿"+claim 写 1332.84 亿 → `FACT_MISMATCH`(high) + `CLAIM_MISMATCH`(high) → FAIL。实测通过 |
| **P0 成片误杀** | ① `不保证收益/无法保证` 等否定式不再触发合规告警；② `20日涨幅 12%`/`近5日上涨` 等**区间收益**不再当作当日涨跌幅（`period` 标记）；③ `2024年营收` 等历史口径与最新报告期不同 → 只报 `UNVERIFIED_FACT`(low)，不误判；④ `（202506）`（年月）与 `（123456）`（括注）不再当证券代码；⑤ `上证指数` 等指数别名按 market 解析为 `SH000001`，不再拿平安银行核对。实测干净草稿 → `pass`，历史营收草稿 → `warn`（仅 1 条 low） |
| **P0 板块代码仍丢市场** | 支持 `SH.000001`、`1.000001`、`SH000001`、`600000.SH`：实测分别得 `1000001/1000001/1000001/1600000`；`SH.000688→1000688`、`SZ.000688→0000688` |
| P1 `rename/update` 可覆盖未登记 `.blk` | 目标文件已存在且非本记录时 `TDX_BLOCK_FILE_EXISTS` 拒绝（实测 zxg.blk 保持 `1600000` 不变、源板块文件仍在） |
| P1 超时后缓存"降级快照" | 取消（`signal.aborted`）产生的行情/K 线结果**不写入缓存** |
| P1 负 PE/缺失估值 | `valuation` 用严格 `num()`（`null` 不再变 0）；负 PE 标记 `lossMaking`，估值分封顶 35，不再"中性 47 分" |
| P1 代码市场 | `000300`（沪深300）、`932000`（中证2000）、`999999`（通达信上证别名）归沪市；指数报价不再走成交均价校验（消除假警告） |
| P1 其他 | `tdx_research` 东财分支按 `peTtm/动态` 分列标注；行业同行改按**市值**取前 100（原按涨幅，样本有偏）；`tdx_screen` 缺少 PE/PB/ROE 时 `complete=false` 并告警，不再显示"✅完整"；`null:932000` 告警渲染修复 |

## 0.14.0：写入语义、指数与校验（对应 0.13.0 测评）

| 问题 | 修复 |
|---|---|
| **P0 板块代码丢市场** | `normalizeCodes` 先识别 `SH/SZ/BJ` 前缀与 `.SH/.SZ/.BJ` 后缀：`SH000001` → `1000001`（上证指数），不再被 `cleanCode` 剥成 `000001`（平安银行）。实测 `SZ000001→0000001`、`600000.SH→1600000` |
| **P0 `replace` 空列表清空板块** | `add/remove/replace` 要求非空 `codes`，否则 `INVALID_ARGS` 并说明"清空请用 delete"；不再"清空 + 报已校验" |
| **P0 `tdx_verify` 放行编造内容** | 新增正文事实核对：`市值/PE/PB/营收/净利` 后带单位的数字与实际证据比对（钱类 5%、比率 3% 容差）→ `FACT_MISMATCH`；取不到证据时给 `UNVERIFIED_FACT` 而不是默认通过；`目标价` 标 `UNSUPPORTED_TARGET`；合规词表扩充 `必然上涨/满仓/全仓/梭哈/零风险/稳赚不赔` |
| **P0 指数报价伪造五档** | `normalizeQuote` 对指数清空 `bid/ask/bidVol/askVol`（`SH000001` 买一 469,339.67 这类错位解析不再出现） |
| **P0 `399300` 市场错** | 指数表 `399300` 由沪市改为深市（`market=0`）；原生解码失败会回退本地并保留 warning |
| P1 选股评分语义 | 表头改为「相对评分\*」，并注明它是**本批候选的排名百分位**，不是绝对质量/买入信号 |
| P1 估值单一来源 | 东财估值快照不可用时，PE/PB 回退雪球（TTM 口径），并显式告警"已回退雪球" |
| P1 财务交叉核对过松 | 容差 3% → **1%**，checks 附带 `diffPct`，告警写具体差异百分比 |
| P1 医生建议不显示 | `doctor` 渲染"修复建议"段（非 pass 且有 remediation 的检查项） |
| P1 报价静默截断 | >80 只直接 `INVALID_ARGS`，提示分批或改用 `tdx_screen/tdx_range` |

## 0.13.0：数据安全与口径纠错（对应 0.12.0 第五轮测评）

| 问题 | 修复 |
|---|---|
| **P0 板块写入破坏用户文件** | `create` 在写盘前检查目标 `.blk` 是否已存在（含 cfg 未登记的孤儿文件，如用户自选 `zxg.blk`）→ 直接 `TDX_BLOCK_FILE_EXISTS` 拒绝；回滚只删除"本次新建"的 `.blk`（`blkExisted` 标记），不再把备份还原后又删掉；失败异常附带 `backup` 目录、操作与文件名。实测：冲突时文件字节数不变 |
| **P1 同行 PE 取错字段** | clist 的 `f164` 不是 PE（实测为主力净流入），`peTtm` 改回 `f115`；`f164` 仅用于 `stock/get`（该端点上确实是 PE(TTM)）。实测 `normalizeListRow`：`peTtm=18.61`（f115），`f164` 不再进入 PE |
| **P1 图表指标窗口不固定** | 图表技术指标固定用 **260 根**计算、按请求根数绘制；`count=30/60/250` 与 `tdx_kline` 完全一致（实测三轮均 `mixed/84`） |
| **P1 hfq 复权错** | 复权因子改为**一次从原始收盘价**推导，再按模式逐根累计（qfq 作用于事件前、hfq 作用于事件起）；旧实现边改边算，导致每个除权日 hfq/qfq 比值跳变。实测 600000×400 根：比值首尾同为 0.0579，最大逐根跳变 0.0104%（仅 3 位小数舍入） |
| **P1 verify 张冠李戴** | 涨跌幅改为绑定"该数字**之前最近**提到的代码/名称"，不再与任意行情比对。实测互换 600519/601398 涨跌幅 → `fail / PCT_MISMATCH`，正确文案仍 `pass` |
| **P1 num() 语义** | `num(null/''/true/{})` 一律 `null`；不再把缺失值当 0/1（避免多源回退失效、负债率缺失反加分、亏损 PE 被 0 掩盖） |
| **P1 breakout 恒 0** | 预设读 `row.breakout60`（此前读 `p.breakout60`，永远 falsy）；单测覆盖命中和不命中两条路径 |
| 附带 | `xueqiu` 对不存在代码抛 `XUEQIU_NO_DATA`（不再泄漏 `Cannot read properties of null`）；`finance` 对非 A 股代码（如 999999）抛 `INVALID_CODE`（此前 `ok:true` 空报表）；`metaLine` 时间统一按北京时间显示 |

## 0.11.0：配置抗毁、取消落地与指标口径（对应 0.10.0 测评）

| 问题 | 修复 |
|---|---|
| **H1 手写配置能打死插件** | `Config.refreshFromUserFile()` 与构造函数共用同一套钳制：`screenConcurrency:"abc"` → 6、`serverPort:"oops"` → 7709、`preferredProvider` 白名单校验；`mapLimit` 对非数值 limit 回退到安全并发，不再返回空洞数组 |
| **H2 取消不彻底** | 东财分页全部透传 `signal`（80 页循环按 abort 提前退出）；`_create()` 接受 signal，每个主机尝试前 `throwIfAborted`；原生尝试改为**真取消**——15s 预算到期会 abort 内部 controller，底层请求立刻结束而不是后台跑满 |
| M1 `analyze` 空 PE 崩溃 | 守卫改为 `selfPe = peTtm ?? pe` 且 `Number.isFinite`，不再出现 `null.toFixed`；回退分支也只用 TTM 口径 |
| M2 指标口径 | 均线排列（alignment）改为按**可用均线**判定，120 根也能出 bull；`tdx_kline` 默认 `count` 由 120 提到 **250**（MA250 可用） |
| M3 `tdx_range` 文案 | "返回行 N 只已前复权"改为统计**实际返回行**中被复权的数量（此前误用候选池计数） |
| 其余中危 | 行业对比的中位 PE 改用 TTM；`screen` 的 aborted 不再被吞成 ok:true；情景框架的上行/下行目标不再倒挂（压力位必须高于突破位、支撑位必须低于破位点）；行业对比缺失时下调数据完整度并告警；补齐 `SH000016`/`SH000852` 名称 |
| 工程面 | 新增 render 冒烟测试（13 个工具壳全部覆盖失败渲染路径）；README 增加"当前版本"、修正数字漂移、明确**升级必须重启** |

## 0.10.0：补齐上一轮列为"留待"的 6 项

上一轮把它们标为"统计口径与并发细节"，但它们都会影响判断，这轮全部处理：

| 项 | 修复 |
|---|---|
| 涨跌停 ST / 北交所分档 | 新增 `lib/core/codes.js#priceLimitPercent`：北交所 30%、创业板/科创板 20%（ST 同档）、主板 10%、主板 ST 5%；`isLimitHit` 按板块+名称判定。原生宽度统计与东财概览都用同一实现（ST 名来自缓存名称表） |
| 指标随 `count` 漂移 | `volatility()` 固定 **60 个收益**窗口，结果与调用方请求多少根无关（实测 kline 62/120/420 根同值）；`range.high252` 增加 `high252Complete`，不足 252 根时标题写"近 N 日区间"而不是"52周区间" |
| `doctor` 无条件 `disposePool` | 只在 `refresh=true` 时关闭共享池；普通体检不再把并发工具打成 `TDX_SOCKET_CLOSED` |
| abort 未下传 7709 请求 | `exec(fn, { signal })` 把信号传给操作，10 个协议方法全部把 `signal` 落到 `conn.request()`；中断即结束等待并丢弃连接 |
| i18n 空壳 | 不再暗示"已国际化"：README/NOTICE 明确 **locale 文件只承载插件元数据**，工具描述为英文（面向模型）、输出为中文（面向用户），没有第二套文案 |
| 模块级测试覆盖 | 新增 5 项不变量测试：涨跌停分档、固定波动率窗口、abort 信号传递、无损 JSON、无效代码批处理（40 项） |

## 0.9.0：无损 JSON 补全、PE 口径与工具层修复（对应 0.8.0 测评）

| 问题 | 修复 |
|---|---|
| **P0 无损 JSON 漏 `-0` 与稀疏数组**（doctor 深检偶发被整条拒收，插件却记 `ok:true`） | `toLossless` 补 `Object.is(v,-0)?0:v`；数组改用 `Array.from({length})` 填满空洞；最后再做一次 `JSON.parse(JSON.stringify())` 兜底，并新增 `isStrictJson` 与 `bridgeTool` 二次校验；**审计新增 `outcome`/`verdict`/`errorCode`**，业务结论不再被当成工具错误 |
| **P1 `tdx_screen` 静默忽略不可用筛选条件**（请求 PE 0–10 返回全市场） | 条件不可评估时抛 `CRITERIA_UNAVAILABLE`，明确列出 `pe/pb/marketCap/…` 需要列表接口，绝不返回未按条件过滤的名单 |
| **P1 `tdx_analyze` 把动态 PE 当 PE(TTM)** | 实测确认东财 `f164` 才是 PE(TTM)、`f162` 是动态：`peTtm: f164`、`peDynamic: f162`；报告显示「PE(TTM) 6.60（动态 6.32）」，`tdx_verify` 的 `pe` claim 也改用 TTM |
| **P1 `tdx_kline` 表头条数与表格行数不一致** | 渲染上限 60；超出时表头写「条数 120（表格仅显示最近 60 根）」，`count=30` 时完整显示 30 行 |
| **P1 连接预算 > 工具超时**（降级/诊断成死代码） | 新增 `BUDGET.connectMs=10s`、`BUDGET.nativeAttemptMs=15s`：连接扫描带 deadline、单次连接超时按剩余预算收缩；`quotes()`/`bars()` 的原生尝试 15s 未完成即切东财备源 |
| **P1 雪球会话无 deadline 且永久 memoize** | 会话建立加 10s 预算（与调用方 signal 合并），失败不缓存，缓存 30 分钟后允许重建 |
| **P1 报价"时间"自相矛盾** | 不再固定 `T15:00:00`：`asOf` 是抓取时间、`sourceTime` 是服务端行情时间、`tradeDate` 是交易日，三者分列 |
| **P1 一个无效代码废掉整批报价** | `normalizeSymbols` 跳过非法代码（全部非法才报 `INVALID_CODE`），新增严格版 `normalizeSymbolsStrict` |
| P2 | 行业尾部表头 4 列/5 单元格已对齐；量比列无数据时隐藏；停牌股不再算 `-100%`（pct=null）；HTTP 仅对 `retryable` 重试；配置项 NaN 不再穿透（`clampInt`）；审计拆分业务结论 |
| 未处理（记录） | 涨跌停 ST/北交所分档、北交所行情口径、指标随 count 漂移、`audit` 旧记录、`doctor` 无条件 `disposePool`、abort 未下传 7709 请求等 P2/P3 —— 属统计口径与并发细节，不影响本轮的正确性判定，留待下一轮 |

## 0.8.0：无损 JSON、涨跌幅校验与 P2 清理（对应 0.7.0 复审报告）

| 问题 | 修复 |
|---|---|
| **P0 `tdx_doctor` 整条结果被拒**（`checks[6].remediation = undefined` → `value is not lossless JSON`） | 根因不是单行：任何可选字段写成 `cond ? v : undefined` 都会在条件翻转时炸掉整条结果。新增 `lib/core/json.js#toLossless`，**在 `bridgeTool` 边界统一归一化**（undefined 丢字段、NaN/Infinity→null、Date→ISO、循环引用丢弃）；`doctor` 的 `remediation` 同时改为条件展开。selfcheck 增加"工具结果必须无损"守卫，unit 增加对应回归 |
| **P1 涨跌幅写错也放行**（文本 +9.99%，实际 +0.29%，带 price claim 仍 PASS 100） | 新增"陈述涨跌幅"提取：`涨跌幅/涨幅/跌幅/涨跌/上涨/下跌` 后 12 字内的百分比，与实际行情比对；单一标的偏差 >0.15 判 `PCT_MISMATCH`（high），多标的判 medium |
| P2 行业榜"板块总市值"实为成交额 | `market.js` 拆成「总市值 / 成交额」两列，无市值显示 `—`，不再用成交额冒充 |
| P2 选股降级文案自相矛盾 | 降级警告只写"列表不可用（错误码）"，基本面能力由 `nativeSnapshot` 自己声明；`fundamentals` 三态（`true`/`'partial'`/`false`）分别渲染 |
| P2 `value` 预设在原生降级下空表 | 部分基本面时降级为 `value-proxy`（ROE>0 且营收同比>0），结果标注 `presetApplied: "value-proxy"` 并说明原因 |
| P2 `tdx_research source=eastmoney` 标题错标 | 改为「东方财富估值 + 通达信 F10」，F10 小节标题同步 |
| P2 `tdx_analyze` 泄漏 `[medium]` / 置信度语义 | 风险标记等级中文化（严重/高/中/低）；"置信度"改为"数据完整度" |
| P2 图表：标题无名称 / Y 轴刻度非整 / 末根无日期 | 标题自动补股票名；Y 轴改用 1/2/5×10ⁿ 的整数刻度；X 轴标签强制包含最后一根 |
| 说明 | "图例恒写 MA60" 不成立：60 根时 MA60 可计算（合法），30 根时已不显示（0.5.0 起） |

## 数据源能力矩阵（2026-12-04 实测）

| 能力 | 端点 | 本机状态 | 不可用时的行为 |
|---|---|---|---|
| 全市场列表 | `push2 /api/qt/clist/get` | ❌ 连接被重置（`UND_ERR_SOCKET`；`82.push2`/`push2delay`/`push2his` 与 HTTP/HTTPS 全部一样） | 先切 **datacenter 估值快照**（PE/PB/市值），再退原生行情快照；行业榜改 datacenter 聚合或本地聚合 |
| 全市场估值 | `datacenter-web RPT_VALUEANALYSIS_DET` | ✅ 5,582 只（含北交所 358），PE/市值 100%、PB 98.9%（负 PB 保留原值） | 回退原生行情快照（无 PE/PB） |
| 个股快照 | `push2 /api/qt/stock/get` | ⚠️ 间歇可用 | 估值回退雪球 TTM（`tdx_analyze`/`tdx_verify`） |
| 财报库 | `datacenter-web /api/data/v1/get` | ✅ | — |
| K 线补洞 | `push2his /api/qt/stock/kline/get` | ✅ | — |
| 原生行情 | TDX 7709 | ✅ | — |

`lib/providers/health.js` 用 5 分钟 TTL 缓存探测结果：`tdx_doctor` 的 `source.health` 行输出这张矩阵（含 `eastmoney.valuation`）；`allASnapshot`/`industryRanking` 在列表探测失败时先用 datacenter 估值快照兜底，两者都失败才报错，不再每次调用白跑 3 次重试。

配套改动（0.7.0）：

- **原生快照补基本面**：列表接口不可用时，用财报库给原生快照补 ROE/营收/净利/成长/毛利率/行业 → `fundamentals: "partial"`（PE/PB/市值仍需列表接口），`quality` 预设因此可用。
- **行业榜本地聚合**：原生全量行情按财报库的行业字段分组，产出行业名+成分数+平均涨跌+成交额，标注 `industrySource: tdx-native`。
- **`tdx_ui` 可结构化验证**：新增 `-Probe`，无需启动 TdxW 即可编译 user32 P/Invoke 层；`selfcheck` 会执行它并断言 `native=true`。实际截图/SendKeys 仍需客户端运行，属"无法在本机验证"而非"未实现"。

## 离线兜底（0.5.0）

东方财富快照不可用时，`tdx_screen` 不再整体失败：

- 新增 `dataSource: auto | eastmoney | native`。`auto`（默认）先试东财，失败即切换到**原生快照**——本地代码表 + 7709 批量报价（5,726 只 / ~5s），技术面仍走原生 qfq K 线。
- 原生快照没有 PE/PB/ROE/营收字段：结果里 `fundamentals=false`，渲染明确标注"value/quality 预设不可用"，`complete` 与 `source` 如实反映来源。
- `dataSource=native` 可手动强制离线筛选；`dataSource=eastmoney` 在东财不可用时**显式失败**，绝不静默换成另一套口径。
- 实测（东财断连环境）：`auto` → `tdx-native`，5,726 只，momentum 在 200 只候选里命中 22 只；`native` 同样可用；`eastmoney` 返回 `HTTP_FAILED`。
- 同时修掉 `tdx_ui` 的英文错误：`TdxW.exe is not running` → "通达信客户端（TdxW.exe）未运行。" + 修复建议。

## 数据语义修复（0.4.1，对应 0.4.0 复审报告）

| 问题 | 修复 |
|---|---|
| P1 选股技术面用未复权价 | `tdx_screen` 技术阶段改用 `adjust:'qfq'`，与 `tdx_analyze`/`tdx_chart` 同口径 |
| P2 F10 静默截断（30k 与 1.2k 截在同处） | 分页改为按**解码后的 GBK 字节数**推进（不再用字符数比字节数）；断点处回退半个字符；截断必带标记。实测 30000 → 7334 字符完整，2000 → 2000 字符带标记 |
| P2 hfq 依赖请求窗口 | `hfq` 会取足全历史再复权，`count=20` 与 `count=250` 同一日末值一致（实测均为 99.685） |
| P2 区间高/低取收盘 | 仍取当日 high/low（本地文件口径）；跨时间轴的偏差由 `dataCutoff`/`priceAsOf` 双时间戳与"超出区间"警告暴露 |
| P2 跌破区间低点被截成 0% | `positionPct` 不再截断，新增 `positionStatus: inside/above/below`，渲染为 `-8.35%↓` 并汇总告警 |
| P2 行业榜 0 成分 | `industryRanking` 过滤 `count=0` 的行业 |
| P2 东财单点无重试 | 快照分页默认 `retries=2`（250ms 线性退避），与其它 HTTP 调用一致 |
| P3 | 缺快照不再整表标"降级"（`incomplete` 独立标记）；`finance` 的 source 按实际源拼接；板块代码显示 `SH600000`；自检等级中文化（不再泄漏 `[medium]`）；图表图例仅在 MA 存在时显示；连接池 `pendingCreates` 预约名额，冷启动不再超上限 |

## 超时、取消与连接池（防挂起）

DSH 的工具超时是**协作式**的：`dsh-tool-call-timeout-policy` 只设置 deadline，
不会 `Promise.race`、也不放弃工具 promise；工具不返回，超时就永远不会触发。
所以插件里任何一处“无限等待”都等于永久挂起，只能重启宿主进程恢复。v0.2.1 起，这条规则落实到每一层：

| 层 | 机制 | 失败形态 |
|---|---|---|
| 工具 | `bridgeTool` 内 `withTimeout` + 内部 AbortController | `TDX_TOOL_TIMEOUT`：返回结构化失败，不挂住 |
| 连接池排队 | `acquire({ waitTimeoutMs })`，默认 8s | `TDX_POOL_TIMEOUT`：可重试，附池/在用/排队计数 |
| 连接归还 | `exec()` 的 `finally`：成功归还，失败/中断 close 并补位 | 连接不会从复用集合中消失 |
| 7709 请求 | `request()` 接受 `signal`，中断即结束等待并清理 timer/listener | `TDX_ABORTED` |
| 原生取数 | `nativeQuotes/nativeBars/nativeFinance/nativeF10/nativeBreadth` 全链路透传 `signal` | 中断不再等下一个批次 |
| 名称索引 | 20s 预算，失败时**重置**缓存（不缓存坏结果/卡住的 promise） | 只丢显示名，不影响数值 |
| 诊断 | `tdx_doctor` 的 `protocol.pool` 行：就绪/在用/排队/等待超时次数 | 池饥饿可见，不再像“网络卡住” |

预算集中在 `lib/core/timeout.js` 的 `BUDGET`（tool 90s、pool 8s、request 9s、nameIndex 20s），
每个工具另有自己的 `timeoutMs`（40s–300s）作为硬上限。`selfcheck` 会断言“工具必须有预算”
“池必须有等待超时”“exec 必须有 finally”“signal 必须透传”，防止回退。

## 自检（交付前运行）

```text
node scripts/selfcheck.mjs      # 静态结构 + 架构不变量 + 无损 JSON + UI 桥接编译（29 项）
node scripts/smoke.mjs          # mock ctx 挂载两半，验证注册与策略（4 项）
node scripts/smoke.mjs --live   # 额外跑 tdx_doctor + tdx_quote
node scripts/smoke.mjs --soak   # 12 个并发报价，验证连接池排队能排空而不是挂起
node scripts/smoke.mjs --range  # 全市场 2020–2022 本地日线区间扫描（tdx_range 冒烟）
node test/unit.mjs              # 64 项单元测试（协议解析 9、超时纪律 7、区间扫描 4、数据语义 24、口径与抽取不变量 20）
node scripts/verify-cases.mjs   # 23 条真值/伪造行为用例（需本地行情与网络；换手率证据缺失时第 24 条自动跳过）
node scripts/verify-adversarial.mjs   # 171 条冻结证据对抗用例（离线、确定性）
node scripts/chart-geometry.mjs       # 90 图几何矩阵（原生协议取数，不依赖东财）
node test/verify-extra.mjs && node test/chart-extra.mjs && node test/contracts-extra.mjs \
  && node test/providers-extra.mjs && node test/blocks-extra.mjs   # 五套回归（blocks-extra 仅 Windows）
```

`scripts/selfcheck.mjs` 会失败即退出非 0，可直接放进 CI 或升级前检查。

## 本机验证（0.18.0 合并后，2026-12-11）

- `selfcheck`：**29/29** 通过（清单、双行 patch、工具 roster、策略派生、技能、模块语法、超时纪律、无损 JSON、UI 桥接编译、locale、icon）。
- `smoke`：**4/4** 通过；`--live` 通过 `tdx_doctor`（20 项，含 `protocol.pool`）与 `tdx_quote`；`--range` 通过全市场 2020–2022 扫描。
- 单元测试：**64/64**（协议解析 9、超时纪律 7、区间扫描 4、数据语义 24、口径与抽取不变量 20：PE 标签不串口径、跨口径不比较、信号裁决、回撤定窗、EMA 收敛、结果信封与 source、num 严格化、hfq/qfq 一致、breakout 字段、年月/括注不误判、区间收益不误判、亏损 PE 封顶、claims 单位/区间/全角、日期与同比分类、价格绝对容差、SMA/RSI/KDJ/MACD 边界）。
- 行为用例：`node scripts/verify-cases.mjs`（23 条真值/伪造用例，需本地行情与网络；换手率证据缺失时第 24 条自动跳过）。
- 对抗套件：`node scripts/verify-adversarial.mjs` **171/171** 期望判定完全一致，硬假通过 0、硬假失败 0，两次运行 JSON 逐字节一致。
- 图表几何：`node scripts/chart-geometry.mjs` **90/90**（越界 0、压字 0、x 标签重叠 0、每图 y 刻度 ≥3）；ADX 与独立 Wilder 实现逐点偏差 < 1e-13 pp。
- 回归套件：`verify-extra` 22、`chart-extra` 17、`contracts-extra` 20、`providers-extra` 14、`blocks-extra` 86。
- 性能（本机）：quote 60 只 ~110ms、kline 250 根 ~70ms、finance ~0.2–1.2s、analyze ~1.2s、range 16 个月 ~2s、screen momentum ~6s（池 10、bars 与除权事件并行）。
- 组合配置：两行均为 `active`（`include:tdx-bridge` → `dsh-tdx`，`include:preset-tdx-analyst` → `@deepseek-ai/dsh-agent-preset`）。
- 迁移：旧的两个 bundle 已从 profile 移除，`node_modules` 悬空链接已清理，仅保留 `dsh-tdx`。

## 限制

- 只适配沪深京 **A 股股票**；指数（`SH000001` 等）仅作市场环境与相对强弱。ETF/基金、可转债、债券、国债逆回购、B 股会被 `INVALID_CODE` 显式拒绝；港股/美股/期货走 TDX 扩展市场 7727，尚未接入。
- 7709 是私有协议，服务器升级可能使原生源失效；`tdx_doctor` 会检测，插件显式降级到东方财富，不会静默给出错误数据。
- 本地日线可能过期；K 线工具会用原生协议/东方财富补洞，回答中应注明本地数据截止日期。
- 通达信运行期间写板块，文件已验证，但客户端可能需重启才显示；不要在旧客户端中再次保存旧板块。
- 本项目为研究工具，不构成投资建议。

协议实现参考了公开的 pytdx / tdxdata 兼容实现并做了独立 Node.js 重写与真实服务器交叉验证，见 [`NOTICE.md`](NOTICE.md)。
