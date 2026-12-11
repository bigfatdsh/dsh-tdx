# 贡献指南

## 环境

- Windows（通达信客户端与 GBK 编码依赖系统代码页；核心逻辑在非 Windows 下可运行）
- Node.js ≥ 20
- 本地安装通达信，并有 `T0002/blocknew` 数据目录（板块功能需要）

## 本地运行

```powershell
npm test                 # 单元测试 64 项 + 四套离线回归（verify/chart/contracts/providers）
npm run test:blocks      # 板块写入安全 86 项（假通达信目录，仅 Windows）
npm run selfcheck        # 29 项静态/架构/无损 JSON/UI P/Invoke 检查
npm run verify:cases     # 23 条 tdx_verify 真值/伪造行为用例（需要行情与网络；换手率证据缺失时第 24 条自动跳过）
npm run verify:adversarial   # 171 条冻结证据对抗用例（离线、确定性）
npm run chart:geometry   # 90 图几何矩阵（需要原生 7709 行情）
npm run smoke:live       # 结构冒烟 + 实时行情 + 并发 + 区间扫描
npm run evaluate         # 发布门禁：按评分维度自检，< 90 分返回非 0
```

## 改动约定

1. **口径优先于功能**：任何新字段先回答"它是什么口径、什么报告期、缺失时如何表达"。
   缺失一律 `null`/`—`，禁止用 0 或乐观默认值填充。
2. **工具结果必须无损 JSON**：`bridgeTool` 边界会统一归一化（`-0`、`NaN`、稀疏数组、`undefined`）。
3. **超时/取消必须自建**：DSH 的超时是协作式的；所有等待都要有上限，取消要抛
   `TDX_ABORTED`，且取消后的降级结果不得写入缓存。
4. **写盘必须可回滚**：备份 → 原子写 → 读回校验 → 失败自动恢复；不覆盖未被配置登记的
   `.blk`；执行前先 `dryRun`。
5. **新增解析规则必须带用例**：`test/unit.mjs` 覆盖纯逻辑，`scripts/verify-cases.mjs`
   覆盖"必须 pass"和"必须 fail"两类真实文本，`scripts/verify-adversarial.mjs` 用冻结证据
   覆盖对抗样本；图表与板块改动分别跑 `scripts/chart-geometry.mjs` 与 `test/blocks-extra.mjs`。

## 提交前

```powershell
npm test && npm run selfcheck && npm run verify:cases && npm run evaluate
```
