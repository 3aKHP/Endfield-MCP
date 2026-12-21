# Endfield-MCP Roadmap

_Last updated: 2026-12-22_

Endfield-MCP is pre-1.0. This document tracks **what comes next**. For
shipped features, see the TypeScript CHANGELOG (`ts/CHANGELOG.md`).

## Current Release

- TypeScript: `0.5.2` — Text snapshot release line (`0.5.0` architecture
  switch plus `0.5.1` default text-mode scene navigation / cross-generation
  gate fixes and `0.5.2` strict baseline `keySets` + per-language `words`
  completeness enforcement). Game text arrives as a verified, read-only SQLite
  snapshot (`efdp-reading/v1`) installed from the
  `reading-<resource version>-r<N>` releases of `3aKHP/endfield-data-pipeline`:
  per-generation store, atomic pointer switch, installer-side verification of
  manifest, coverage statistics, digests and database structure. The 19 `ef_*`
  tools are replaced by 8 task-oriented tools (ADR-0004, no aliases), a new
  `endfield-mcp story` CLI manages snapshots, an offline acceptance gate
  (`accept:reading`) guards releases and CD publishes exactly the tarball the
  packaging check built.
- 8 public MCP tools (6 snapshot + 2 Wiki)
- 245 unit tests passing on Linux (zero network; plus a real-database test leg)
- Single implementation: TypeScript / Bun
- See `STATUS.md` for the verification matrix

## 1.0 Compatibility Contract

**1.0 之前**（当前）：工具名、必填参数、返回格式均**可能变化**。不做
兼容承诺。早期使用者应预期 breakage，跟随 CHANGELOG 升级。

**1.0 之后**：以下成为兼容契约，minor/patch 不得破坏：

- 全部 `ef_*` 工具名
- 全部必填参数的名称与类型
- 返回的 markdown 结构形态（字段可增，不可删/改语义）
- 环境变量契约（`EF_TRANSPORT`、`PORT`/`HOST`、`HTTPS_PROXY`）

**1.x 允许的增量变更**（不破坏契约）：

- 新增工具（additive）
- 新增可选参数（带安全默认值）
- 新增可选数据源 / fallback 层
- 同一格式内的内容增强

## Decision Principles

1. **叙事素材优先于游戏机制** — Endfield 的同人创作场景核心是人物与
   故事，而非数值配队。Worldbuilding、角色日常、关系系统优先于
   Items/Stages/Enemies 等机制域。
2. **一个 minor 承载一个主数据域** — 便于沟通、迁移、回滚。跨源融合
   工具（如 stage-enemy）随其数据依赖的 minor 一起发布或更晚。
3. **Patch 不扩展能力面** — bug 修复、文档、基建、以及语义已被现有
   工具覆盖的合并别名。新工具在 minor 发布。
4. **领先 breakage 一个版本** — 1.0 的工具名冻结是契约；2.0 计划的
   破坏性变更（output_format 翻转、别名移除）在 1.x 全程准备，而非
   最后一刻宣布。
5. **单实现是特性而非限制** — 只发 TypeScript/Bun（无 Python 兄弟），
   消除 PRTS-MCP 承担的对等债。新能力必须适配单实现模型。
6. **按 schema 形态合并，不按域合并** — 工具面增长到挤压上下文预算时
   （预计 2.0），合并共享参数结构/输出长度的工具；保留语义真正不同的。

## Minor Release Plan

每个 minor 承载一个主数据域或一次架构切换。版本顺序按同人创作价值
排序，随数据管线（`3aKHP/endfield-data-pipeline`）的实际覆盖调整。

### 0.5 — Text Snapshot（文本快照）✅ 0.5.0 交付

游戏文本的整体供给方式切换：镜像 zip 资产 + 同步 + bundled 兜底的旧
数据系统退役，改为安装式本地文本快照。

**数据源**：`3aKHP/endfield-data-pipeline` 的 `reading-<资源版本>-r<N>`
系列 Release（三件套：清单、覆盖统计、gzip 压缩的只读 SQLite 查询库）。
当前消费口径 schema `efdp-reading/v1`、提取规则 `rules=2`、地区 `CN`。

**架构与工具**：

- 按代际存储 + 原子指针切换 + 单写者锁；安装前逐项校验（清单、覆盖
  统计、流式双摘要、库结构与代表性查询），失败不动现役代际。
- 19 个旧工具替换为 8 个按调用任务组织的工具（ADR-0004）：`ef_search`、
  `ef_catalog`、`ef_story`、`ef_timeline`、`ef_character`、`ef_document`、
  `ef_wiki_search`、`ef_wiki_page`；不保留旧名别名。
- `endfield-mcp story status|install|update|import|verify` 显式管理快照。
- 零网络验收门禁 `accept:reading` + 随仓基线；CD 只发布打包检查构建并
  检查过的那个 tarball。

**验证记录**：见 `STATUS.md` 验收状态一节。

### 0.6.0 — 图片资产阶段 A（Artwork）+ 工程加固 ✅ 已在 `dev` 完成待发版

**图片资产阶段 A**（[ADR-0006](docs/dev/adr/ADR-0006-artwork-delivery-and-tool-surface.md) `Accepted`、[消费端设计](docs/admin/artwork-workflow.md)）：
独立消费 `3aKHP/endfield-data-pipeline` 发布的 `efdp-artwork/v1` 图片资产包（首发锚点 `artwork-initial_12641590-7_main_12641590-7-r1`，覆盖 `character`、`sns`、`reading` 三组共 331 件作品）：

- **第 9 工具 `ef_artwork`**（`action="list" | "get"`，默认 `EF_ARTWORK_MODE=off` 零网络零磁盘占用；不声明工具级 `outputSchema` 且不输出 `structuredContent`，兼容 Codex `PreferStructured` 与多客户端 `ImageContent`）；
- **文本工具只读投影联动**：与已绑定 `efdp-reading/v1` 快照实证配对为 `verified` 后，在分页与游标计算之后为 `ef_character`、`ef_story`、`ef_document` 附带只读图片引用提示（零正文与游标侵入）；
- **本地存储与 CLI**：独立 `EF_ARTWORK_HOME` 与 `.store-kind` 双向隔离、不可变代际目录、内容寻址对象仓、保守单写锁、跨进程读租约、隔离区安全 GC（`prune`），以及 `endfield-mcp artwork status|sync|import|rollback|export|verify|prune`。

**后续独立门禁（不阻塞 `0.6.0`）**：

- **图片资产阶段 B（`EF_ARTWORK_MODE=ondemand` 严格 HTTP `206` 单图冷读）**：待独立网络实测与并发缓存压力门禁通过后单独开放。
- **编码器透明度细节优化**：后续 `efdp-tex-adapter` 版本递增时可在 WebP 编码前清理 `alpha == 0` 像素残留 RGB，消除忽略 Alpha 的视觉后端外围杂块。

**工程闭环**（延续跟踪，不新增工具面）：

- **定时快照更新实测**：`story update` 与首装后切代已在首个真实 `reading-` 发布（`r1`）上手工验证通过；长期运行部署中按 `EF_STORY_UPDATE_HOURS` 周期性触发的端到端观察仍待留档。
- **Windows 实机验证**：在真实 Windows 机器上验证安装、快照/图片 store 目录与 `check-runtime.ps1`（CI 矩阵只覆盖 typecheck/test/build）。
- **历史字幕回归自动化**：ADR-0003 的 2026-06 过场字幕 220 条样例追踪（219/220 可检索并打开）目前只在验收对照中人工执行；固化为随仓自动检查，并按 ADR-0003 确定阈值与执行时机。

### 未排期的数据域候选

**Character Life（角色日常）** 与 **Relationships & Factions（角色深度
+ 阵营）** 保持原有创作价值排序（SNS 对话、独立对话文本、具名 NPC；
角色关系网、线索、礼物偏好、阵营），待上游快照覆盖对应表后再排版本号
——`0.5` 已改承载文本快照架构，数据域不再预占版本号。

### 1.0 — Surface Freeze

- 公开工具名 + 必填参数成为兼容契约（见上方 Compatibility Contract）
- CHANGELOG 建立，版本 tag 落地（`v1.0.0`）
- 如有 0.x 工具形态调整，发布迁移说明

### 1.x — Game Mechanics（游戏机制域，1.0 后增量）

创作向域冻结后，补充游戏机制域。这些数据价值较低但覆盖面广，随上游
快照内容补齐后提供。

- **Items / Equipment** — `ef_list_items` / `ef_get_item_info` /
  `ef_search_items`
- **Stages / Dungeons** — `ef_list_stages` / `ef_get_stage_info`
- **Enemies** — `ef_list_enemies` / `ef_get_enemy_info` + stage-enemy
  跨源融合

## Patch Line (0.3.x)

Patches 只做 bug 修复、基建、不扩展能力面。

| 版本 | 主题 | 内容 |
|------|------|------|
| **0.3.1** | 技术债清理 | (1) ✅ npm Trusted Publishing 迁移（PR #7 + PR #12，Node 24 实发布验证通过）——npm 侧配 trusted publisher，cd.yml `--provenance` + Node 24（OIDC 要求 npm ≥ 11.5.1；Node 22 的 OIDC PUT 不完整返 E404，Node 24 是首个捆绑 npm 11.x 的 LTS），去掉 NPM_TOKEN；(2) ✅ S7: `ef_search_characters` 加 `.max(200)` ReDoS 防护（PR #5）；(3) ✅ Story bundled data（PR #6）——19MB story bundle 进 npm 包，离线兜底；(4) ✅ Mirror 消费侧契约补齐（PR #8，`docs/admin/mirror-release-workflow.md`）。跨仓库的 EndFieldGameData 自动重导出 CI 属该仓库 scope，随其 self-hosted runner 单独推进，不计入本仓库版本 |
| **0.3.2** | 体验优化 + 代码债清理 | (1) ✅ R1: `{id, text}` 本地化类型统一——删除 `RecordField` / `LocalizedField` / `CvField` 三个私有重复，统一为 `texts.ts` 的 `LocalizedText`，消除 4 处 `as` 强转（PR #13）；(2) 🚫 R2 枚举动态化 wontfix（评估理由见 CHANGELOG Decisions）；(3) ✅ 工具描述优化：15 个 `ef_*` 工具补强"适用场景"逆向锚点 + 消除 `get_character_*` 三件套同名前缀稀释 + 收紧工具链引导，提升客户端工具选择阶段 RAG 召回（PR #15）；(4) 🔄 分页标准化 + 结构化错误已评估推后——两者预设 JSON 输出，与项目 markdown text content 方向不符，且当前数据量无需分页、结构化错误码反降 LLM 友好度，归入 2.0 boundary 的 `output_format` 选择器议题统一决策 |
| **0.3.3** | hotfix | ✅ `server.ts` 版本号脱钩修复——`SERVER_VERSION` 从硬编码字面量改为动态读取 `package.json`（`import pkg from "../package.json"`）。v0.3.2 发布时漏改字面量，导致生产日志和 MCP 握手报 "0.3.1"。根因是版本号在两处独立维护，现统一到 package.json 单一源。更新生产部署时发现 |
| **0.3.4** | hotfix | ✅ sync 多资产兼容修复——`checkLatestRelease` 从 `/releases/latest`（返回整个仓库最新 Release，假设其含所有资产）改为 `/releases` 列表按 `assetName` 匹配。根因：v0.4.0 镜像发独立 worldview 资产后，tables/story sync 去最新 Release（v0.4.0）找各自资产失败 → no_data。开发 v0.4 live smoke 时发现 |

> **ReDoS 防护的现实边界**：0.3.1 的 `.max(200)` 字符上限是旧数据系统
> 对正则接受工具的**输入复杂度边界**，缓解最常见的长模式注入。它**不
> 消除** ReDoS。`0.5.0` 起正则检索在 worker 内执行（预算 1500 ms、
> 并发 ≤2、模式长 ≤120 字符）：JSC 对经典灾难回溯自带上限，但长正文
> 被简单模式逐位重扫的线性串绕不受限（探针实测 20 万字符正文配 `a+b`
> 需 19.7 s），超预算扫描由预算截断；证据见 `ts/tests/reading/regex.test.ts`。

> 0.3.x 各项的完整记录见 `ts/CHANGELOG.md` 对应版本段落；其中 bundled
> 数据与镜像同步相关项已随 `0.5.0` 数据系统切换退役。

## 2.0 Boundary（not before 1.x matures）

2.0 是 major bump，**三个触发条件全部满足**前不考虑：

1. 工具面增长到挤压 128K 模型的上下文预算（PRTS-MCP 在 ~30 工具时
   触发；我们的阈值相近）。
2. 至少有一个破坏性变更真正需要，且无法通过新增可选参数推迟。
3. 1.x 已稳定足够多的版本，major bump 不会困住用户。

**保留的 2.0 议题**：

- 按 schema 形态合并工具面（PRTS-MCP 2.0 计划——合并共享参数结构/
  输出长度的工具）。
- `output_format=markdown|json` 选择器，staged default flip（1.x 默认
  markdown，2.0 翻转为 json）——这是唯一的破坏性变更。
- 待社区托管的 GameData 源出现后，重新评估是否迁移。

## Non-Goals

- **不做**全表覆盖——从导出表里挑选对同人创作有用的子集（快照提取
  规则同理，按叙事价值取舍）。
- **不做**在 npm 包内嵌入游戏数据——`0.5.0` 起包内零游戏文本，文本
  快照经安装器落在包外（见 `docs/admin/text-snapshot-workflow.md`）。
- **不做**多语言 wiki 支持（endfield.wiki.gg 是英文；靠调用方 LLM
  桥接语言）。
- **不做**在进程内重新实现导出器（`endfield_research_kit` / 数据管线）。
  我们消费其产出的文本快照，不运行它们。
- **不做**Python + TypeScript 双实现。单 TS 决策对本项目是终局。
