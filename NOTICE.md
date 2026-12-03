# NOTICE

## 协议实现

This plugin contains an independent Node.js implementation of the private
Tongdaxin (TDX) 7709 quote protocol and TDX local-file formats.

Protocol knowledge was cross-checked against, and in part informed by, the
following open-source compatibility projects:

- pytdx (MIT), https://github.com/rainx/pytdx — variable-integer price/volume
  encoding, quote/K-line/finance request layouts, historical packet shapes.
- tdxdata (PyPI), https://pypi.org/project/tdxdata/ — 2026-09 server protocol
  change: `0c02`/`0c03` handshake, version flag `0x01007b18`, float32 volume,
  TDX block/f10/report interfaces, protocol field observations.
- xmtdx (PyPI / GitHub minionszyw/xmtdx) — command layouts and stock-list/F10
  parsing cross-checks.
- injoyai/tdx (Go, MIT) — frame-format observations referenced by tdxdata.

No third-party source code is vendored. The implementation in this plugin is
original JavaScript written for DSH, with protocol constants and format facts
validated against live TDX servers on 2026-11-29.

## 数据来源

Market/financial enrichment uses public endpoints from Eastmoney and Xueqiu.
Their terms, availability and data licensing remain their owners' responsibility;
this plugin does not redistribute their datasets, only queries them at runtime
for the user's own research.

## 本地化范围

`locale/zh.json` 与 `locale/en.json` 只承载插件详情页的元数据（标题/描述）。
工具描述（面向模型）为英文，工具输出（面向用户）为中文；本项目**不提供**第二套输出文案，
因此不宣称运行时国际化。

## Agent 预设

The `tdx-analyst` preset row composes public DeepSeek Harness packages
(`dsh-persona`, `dsh-tool-fs`, `dsh-tool-skill`, `dsh-tool-todo`,
`dsh-tool-ask-user`, `dsh-tool-web`, `dsh-tool-present`, compaction packages)
with the bridge tools shipped by this same bundle. It contains no market data
and no third-party code.

This plugin is a research workflow, not investment advice.

Tongdaxin and TDX are trademarks of their respective owners. This project is
not affiliated with or endorsed by them.
