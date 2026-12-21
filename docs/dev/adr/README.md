# 架构决策记录（ADR）

本目录用于逐条记录 Endfield-MCP 的重要架构与治理决策：每条决策一个文件，带编号与状态，在决策当时写成。

## 何时需要 ADR

当决策影响以下任一方面时，应在同一 PR 中附带 ADR：

- MCP 工具契约面、工具合并策略、输出格式或 `1.0` 冻结边界；
- 数据源接入、存储后端（JSON / SQLite）、缓存预算或同步语义；
- 运行时选型、分发渠道或发布流水线；
- 外部接口安全与防护策略（如 Wiki 源切换、ReDoS 边界）；
- 仓库治理与评审发布机制；
- 否决了值得记录的备选方案（防止未来重复提案与论证）。

## 编号与文件

- 文件名：`ADR-NNNN-<英文小写连字符摘要>.md`，编号四位、顺序递增、永不复用。
- 新 ADR 合入前，须登记到本文件末尾的决策索引表。
- 文档语言为简体中文，文风与格式遵循 [`../DOCUMENTING.md`](../DOCUMENTING.md)。
- 正文一经合入原则上不再改写，仅状态字段与笔误可更正；被新决策替代时更新状态并互链。

## 状态生命周期

- `Proposed`：提议中，随 PR 提交评审。
- `Accepted`：决策生效。
- `Deferred`：决策已作出但实施搁置；恢复时改回 `Accepted` 并注明恢复日期。
- `Rejected`：提议被否决，保留记录并说明理由。
- `Deprecated`：决策不再适用，无直接替代。
- `Superseded by ADR-XXXX`：被新决策替代；新 ADR 头部标注 `Supersedes ADR-XXXX`。

## 模板

新 ADR 复制以下骨架：

```markdown
# ADR-NNNN：<决策标题>

- 状态：Proposed
- 决策日期：YYYY-MM-DD
- 关联：<Issue / PR，可选>

## 背景与问题

<促使做出决策的事实、约束与触发事件。>

## 备选方案

<每个候选方案的内容，以及被采纳或被否决的理由。>

## 决定

<最终决策内容，直接陈述；分阶段决策写明各阶段口径。>

## 后果

<正面与负面后果、验证结果与遗留事项。>
```

## 决策索引

| 编号 | 决策 | 状态 | 决策日期 |
| --- | --- | --- | --- |
| [ADR-0001](ADR-0001-text-search-and-domain-readers.md) | 全局文本检索与分域阅读共享来源引用 | Accepted | 2026-12-18 |
| [ADR-0002](ADR-0002-story-reading-order-and-coverage.md) | 剧情连续阅读的顺序依据与完整性 | Accepted | 2026-12-18 |
| [ADR-0003](ADR-0003-text-coverage-and-regression-checks.md) | 文本覆盖与功能回归验证 | Accepted | 2026-12-18 |
| [ADR-0004](ADR-0004-tool-surface.md) | 按调用任务组织 MCP 工具 | Accepted | 2026-12-18 |
| [ADR-0005](ADR-0005-text-snapshots-and-artwork.md) | 文本快照与可选图片资产独立交付 | Accepted | 2026-12-18 |
| [ADR-0006](ADR-0006-artwork-delivery-and-tool-surface.md) | Artwork 资产交付模型、编码格式与 MCP 工具面 | Accepted | 2026-12-20 |
