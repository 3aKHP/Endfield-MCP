# 变更分级、评审与开发工作流 — Endfield-MCP

本文件定义 Endfield-MCP 的 Git 分支模型、变更分级、高风险域、双轨 Code Review 机制与迭代发布流程。架构分层与代码规范见 [`STYLE.md`](STYLE.md)；文档规范见 [`DOCUMENTING.md`](DOCUMENTING.md)；运行时环境见 [`../../AGENTS.md`](../../AGENTS.md)。

---

## 1. 核心硬规则

- **一切改动原则上经由 PR**：禁止直接向 `main` 或 `dev` 推送提交；所有改动一律在 `<type>/v<version>-<topic>` 短分支上完成并通过 PR 合并，最终由人类维护者执行合并。
- **需明确指令才 Commit / Push**：讨论中提到“要提交”不算授权，须出现明确祈使句（如“请提交 / 请开 PR”）；明确授权“完成修改并开 PR”时，包含该分支所需的 commit 与 push 授权。
- **单一意图原则**：每个分支或 PR 只承载一个主要意图；跨模块的大型改动须先拆分为多个独立 PR。
- **文档同改原则**：改动影响工具契约、配置项、同步行为或用户可见说明时，必须在同一 PR 中同步更新拥有该事实的文档（`README.md`、`STATUS.md`、`ts/CHANGELOG.md` 等）。
- **存疑向上分级**：难以判断变更等级时，一律向上分级。
- **如实披露验证边界**：未运行的 live 冒烟或受环境限制跳过的验证项，必须在 PR 描述中明确标注为“未验证”，严禁冒充已通过。

---

## 2. 分支模型与命名

两条长期分支：

| 分支 | 用途 | 版本号规则 |
| --- | --- | --- |
| `main` | 生产稳定版，每次发布对应 `main` 的当前 HEAD | 正式 SemVer（如 `0.5.2`），在合并提交上打裸 `vX.Y.Z` tag |
| `dev` | 日常开发集成，所有非紧急改动 PR 至此 | 开发期带 `-dev.0` 后缀（如 `0.6.0-dev.0`） |

合并方向：

```text
feat/fix/refactor/perf/docs/chore/* ──→ dev ──→ main（发布时）
fix/*（hotfix）────────────────────────→ main ──→ dev（forward-merge）
```

分支命名：`<type>/v<version>-<topic>`，`<type>` 采用 Conventional Commits 类型（`feat` / `fix` / `refactor` / `perf` / `docs` / `chore` / `test` / `ci`）。

---

## 3. 变更分级与高风险域

### 变更分级表

| 等级 | 适用范围 | 评审要求 | 合并条件 |
| --- | --- | --- | --- |
| **Quick PR** | 小/中型、低风险、未触及高风险域（如纯文档或单测补充） | 维护者审查；Bot 反馈可用时参考 | 必需 CI 通过、已核实实质问题闭环后，由维护者人工合并 |
| **Standard PR** | 中型改动，或触及任一高风险域 | 远端 KHPilot Bot + 本地独立 CR **并行**（“双轨 CR”） | 必需 CI 通过、全部 Blocking / Should-fix 项闭环后，由维护者人工合并 |
| **Huge PR** | 大型、跨模块、架构级高风险改动（如新数据域 + 多工具落地、缓存重构、1.0 契约冻结） | 事前专题计划 + 拆分为多个 Standard PR + 整体审查 | 全部拆分 PR 与整体审查结论闭环后，由维护者人工合并 |
| **Hot-Fix** | 已发布稳定版的阻断性回归或需立即发布的安全修复 | 非平凡变更至少完成本地独立 CR | 合并至 `main` 打补丁 tag 后，forward-merge 回 `dev` |
| **Release** | 公开发布（Patch / Minor / 预发布） | 至少按 Standard PR 执行；重大里程碑按 Huge 执行 | 完成版本同步、CHANGELOG 核对与评审后合并打 tag |

评审意见统一按四级分类处置：

- **Blocking**：合并前必须修复；
- **Should-fix**：原则上在当前 PR 修复；确需延后须在 PR 中写明理由与后续跟踪 Issue；
- **Nits**：细节打磨建议，酌情处理；
- **Verified claims**：已核实通过的结论，可记录于 PR 或合并说明中。

### 高风险域清单

触及以下任一领域的改动，**最低按 Standard PR（双轨 CR）执行**：

1. **快照存储与安装器**（`ts/src/reading/` 的 `store.ts`、`storeWriter.ts`、`lock.ts`、`install.ts`、`verifyDatabase.ts`、`coverage.ts`、`generation.ts` 与 `ts/src/data/snapshotStore.ts` — 代际指针、单写者锁与残锁接管、清单/覆盖统计/双摘要/库结构校验、启动完整性检查与损坏回退）；
2. **发布发现与下载客户端**（`ts/src/reading/discovery.ts`、`ts/src/reading/updater.ts`、`ts/src/api/readingRelease.ts` — 发布排序与只向前选择、有界 HTTPS 下载、`GITHUB_TOKEN` 只随 API 元数据发送的信任边界）；
3. **MCP 工具契约面**（`ts/src/tools/*` — 工具名、zod 参数 Schema、错误降级与输出格式）；
4. **传输与入口层**（`ts/src/server.ts`、`ts/src/transports/*`、`ts/src/config.ts` — stdio / stateless HTTP、环境变量优先级与版本号）；
5. **外部 Wiki 客户端**（`ts/src/api/endfieldWiki.ts` — `wikiGet()` 速率限制、请求头与解析边界）；
6. **CI/CD 与发布流水线**（`.github/workflows/*`、`ts/scripts/pack-check.ts`、`ts/scripts/release-refs.ts`、`ts/scripts/publish-npm.ts`、`ts/package.json` 发布元数据 — 打包检查闸门、tag/版本闸门与“只发被检查过的 tarball”语义）；
7. **快照验收门禁**（`ts/scripts/reading-accept.ts`、`ts/tests/reading/baseline.json` 与 `baseline-fixture.json` — 随仓基线的比较语义与 `--write-baseline` 再生成规则）。

---

## 4. 双轨 Code Review 与 KHPilot 协同机制

### KHPilot Bot 定位（非阻塞辅助）

KHPilot 是仓库配置的自动代码评审 GitHub App，仅作为辅助审查来源。**Bot 结果不是任何级别 PR 的合并前置条件**：缺失、超时、中断、覆盖不完整或 `action_required` 状态均不阻塞开发、推送或合并，也不需要额外豁免。必需 CI 与本地独立评审要求保持不变；Bot 提出的实质问题经核实后须按严重程度闭环。

运行特征：
1. **仅在 PR 打开时自动触发一次**：推送新提交会中断在途评审且不会自动复审。因此 Standard PR 应**先开 PR 触发 Bot，再立即并行启动本地独立 CR**。
2. **按需手动复审**：仅当修复了重大问题且维护者合并决策确需 Bot 复核时，才在 PR 评论中通过 `@khpilot` 请求复审。

### 本地独立 CR（Clean-context Reviewer）要求

- 由未参与当前实现会话的只读子代理执行，不直接修改代码；
- 将 PR 描述视为待核实的声明（claims），对照 diff 与源码逐项核验：
  - **架构合规**：是否遵守 `STYLE.md` 的分层与依赖方向，无上帝文件/跨层调用；
  - **数据流与快照绑定**：是否经由 `JsonStore` / `SnapshotReader` / `wikiGet()`，进程生命周期内绑定单一不可变快照代际；
  - **错误处理与安全**：缺失数据/网络失败是否返回中文优雅提示，正则输入是否有 ReDoS 边界防护；
  - **测试覆盖**：新增逻辑是否有零网络依赖的单测覆盖；
  - **文档与版本一致性**：`README.md` / `STATUS.md` / `ts/CHANGELOG.md` / `ts/package.json` 是否一致；
- 按 **Blocking / Should-fix / Nits / Verified claims** 四类输出，每条实质问题附带依据与 `file:line`，并给出明确“可合并 / 不可合并”结论。

---

## 5. 标准迭代路径（A–C）

### 路径 A：常规改动（→ `dev`）

1. **对齐计划**：动手前用 1–2 段说明改动目标、commit 拆分与主要风险，等维护者确认。
2. **拉分支**：从 `dev` 创建 `<type>/v<version>-<topic>`。
3. **实现与自测**：按主题分批 commit（bisect-friendly），执行 `./scripts/check-runtime.sh --full`（或 `cd ts && bun install && bun run typecheck && bun test && bun run build`）。改动触及打包或发布元数据时补跑 `cd ts && bun run pack:check`；触及快照消费侧时按 [`docs/admin/text-snapshot-workflow.md`](../admin/text-snapshot-workflow.md) 跑验收门禁 `bun run accept:reading -- <三件套目录>`。live 冒烟脚本清单见 [`AGENTS.md`](../../AGENTS.md) 第 4 节。
4. **推分支 + 开 PR**：目标为 `dev`，PR 正文包含 Summary / Test plan / 未尽事宜（以及 `Closes #N` / `Refs #N`）。
5. **按级别评审**：Quick PR 由维护者审查；Standard PR 立即并行启动本地独立 CR，闭环所有 Blocking 与 Should-fix 后复核增量。
6. **人工合并与清理**：维护者合并后执行 `git checkout dev && git pull && git branch -d <branch> && git remote prune origin`。

### 路径 B：紧急修复（→ `main`，Hot-Fix）

1. 从 `main` 拉取 `fix/vX.Y.Z-<topic>`，完成最小化修复、回归测试与 `ts/CHANGELOG.md` 更新。
2. 推送并开 PR 至 `main`，完成独立 CR 与闭环，由维护者合并。
3. 在 `main` 合并提交上打 tag（`git tag vX.Y.Z && git push origin vX.Y.Z`）触发 CD。
4. 将 `main` forward-merge 回 `dev`（`git checkout dev && git merge main`）。

### 路径 C：发布（`dev` → `main`）

1. 核对 `dev` 上 `ts/CHANGELOG.md` 的 `[Unreleased]` 段落齐全。
2. 去掉 `ts/package.json` 版本号的 `-dev` 后缀，同步更新 `ts/CHANGELOG.md`、`STATUS.md`、`ROADMAP.md`（如有用户可见变化同步更新 `README.md`）。本版发布对象是已通过验收门禁的快照：上游发布受纳、`accept:reading` 门禁与基线再生成按 [`docs/admin/text-snapshot-workflow.md`](../admin/text-snapshot-workflow.md) 第 6 节先行完成。
3. 开 PR `dev` → `main`，按 Standard PR 完成双轨 CR，由维护者合并。
4. 在 `main` 合并提交上打裸 `v` 前缀 tag（`git tag vX.Y.Z && git push origin vX.Y.Z`）触发 `.github/workflows/cd.yml`：verify（`release-refs.ts` tag/版本闸门 + typecheck/test + `pack-check.ts` 打包检查）→ 发布打包检查构建并检查过的同一 tarball（npm OIDC Trusted Publishing）→ GitHub Release 附同一文件。CI 永不 publish。
5. `git checkout dev && git merge main`，将 `dev` 版本号推进至下一目标版本 `-dev.0`。

---

## 6. Commit 与版本号约定

- **Commit 格式**：严格遵守 [Conventional Commits](https://www.conventionalcommits.org/)：`<type>(<scope>): <subject>`（小写祈使、≤72 字符、无句号）。常用 scope：`reading` / `wiki` / `story` / `worldview` / `stores` / `transport` / `config` / `ci` / `docs` / `repo`。
- 不随意 `--amend`（除非维护者明确要求）；不加 `--no-verify` 绕过钩子。
- **版本同步清单**（每次发版必核对）：`ts/package.json`、`ts/CHANGELOG.md`、`STATUS.md`、`ROADMAP.md`（以及涉及公开行为变化时的 `README.md`）。
- **Tag 约定**：单实现使用裸 `v` 前缀（`vX.Y.Z`），仅打在 `main` 的发布合并提交上。
- **SemVer**：`0.x` 阶段允许调整工具形态但尽量平滑；`1.0` 冻结后遵循 [`ROADMAP.md`](../../ROADMAP.md) 的兼容契约。
