---
project: "Endfield-MCP"
branch: "dev"
---

# CLAUDE.md — AI 协作者说明

Endfield-MCP 是面向《明日方舟：终末地》同人创作的 MCP Server，采用单一 TypeScript / Bun 实现（位于 `ts/` 目录），一套代码同时覆盖 stdio 与 Streamable HTTP（stateless）两种传输。当前公开稳定版为 `0.6.0`（pre-1.0）：游戏文本由本地文本快照（`efdp-reading/v1`）供数，图片资产由可选本地包（`efdp-artwork/v1`，默认关闭）供数，工具面为 9 个 `ef_*` 工具。日常开发在 `dev` 分支集成。

## 1. 必读文档导航

> **本地私有配置（`CLAUDE.local.md`）**：在维护者本机的常规维护任务中，若仓库根目录存在被 `.gitignore` 忽略的 `CLAUDE.local.md`，请优先阅读它（Claude Code 会自动拼装 `CLAUDE.md` 与 `CLAUDE.local.md`，但通过 `AGENTS.md` 或其他入口启动的 Agent 工具未必自动加载）。洁净上下文独立评审（Clean-context CR）或显式限定仅核查公开契约的任务应跳过它；其中的本地约定不得覆盖公开防泄密与只读权限边界。

动手修改前请按任务查阅对应的单一事实源文档：

| 任务或主题 | 权威文档 |
| --- | --- |
| 运行时环境、验证命令与已知陷阱 | [`AGENTS.md`](AGENTS.md) |
| 架构分层、TypeScript 规范、反模式与工程陷阱 | [`docs/dev/STYLE.md`](docs/dev/STYLE.md) |
| 变更分级、高风险域、双轨 CR 与迭代路径 | [`docs/dev/WORKFLOW.md`](docs/dev/WORKFLOW.md) |
| 公开文档职责、写作分工与文风准则 | [`docs/dev/DOCUMENTING.md`](docs/dev/DOCUMENTING.md) |
| 架构决策记录（ADR）：编号、状态与撰写模板 | [`docs/dev/adr/README.md`](docs/dev/adr/README.md) |
| 文本快照消费侧工作流：发现、信任边界、安装与发版门禁 | [`docs/admin/text-snapshot-workflow.md`](docs/admin/text-snapshot-workflow.md) |
| 当前版本状态、工具清单与验收记录 | [`STATUS.md`](STATUS.md) |
| 路线图、1.0 兼容契约与后续规划 | [`ROADMAP.md`](ROADMAP.md) |
| 用户安装、传输配置与工具说明 | [`README.md`](README.md) |

> **内部过程文档位置**：阶段计划、排查记录、交接备忘与一次性沙箱均存放在被 `.gitignore` 忽略的根目录 `./dev/` 下，不进入 Git 跟踪树；公开文档中严禁悬挂指向 `./dev/` 的链接。

---

## 2. 核心边界与安全准则

1. **Git 与分支纪律**：
   - 未经用户明确指令，不得擅自执行 `git commit` 或 `git push`（若用户明确授权“完成修改并开 PR”，则包含该分支所需的 commit 与 push 授权）。
   - 严禁直接在 `main` 或 `dev` 上开发或直推；所有改动一律从对应基线拉取 `<type>/v<version>-<topic>` 短分支并通过 PR 合并，最终由人类维护者执行合并。
   - 每个 PR 聚焦单一主要意图；提交信息遵循 Conventional Commits（`<type>(<scope>): <subject>`，小写祈使语气，≤72 字符），保持每个中间提交可独立通过类型检查与测试。
2. **契约与架构红线**：
   - `stdout` 仅用于输出 MCP 协议报文，所有日志必须输出到 `stderr`。
   - 业务投影（角色、文本、世界观）只经 `ts/src/data/stores.ts` 的 `JsonStore` 接口读数据，其唯一实现是文本快照上的 `ts/src/data/snapshotStore.ts`；SQLite 只在 `ts/src/reading/` 打开（`SnapshotReader`），安装与代际切换也只在 `ts/src/reading/`（安装器与 store 写侧）；所有外部 Wiki 请求必须经过 `ts/src/api/endfieldWiki.ts` 的 `wikiGet()`；工具层只做参数校验与薄委托，不承载业务逻辑。
   - `1.0` 冻结前允许调整工具形态，但仍需尽量保持平滑；涉及工具名、必填参数或返回结构变化时，须在同一 PR 中同步更新 `README.md`、`STATUS.md` 与 `ts/CHANGELOG.md`。
3. **仓库卫生**：
   - 严禁将 Token、密钥、个人绝对路径、私有代理地址、下载的游戏数据、构建产物（`dist/`）或本地工作目录（`dev/`、`local_dev/`）提交进 Git。
   - 提交前核查 `git diff HEAD -- AGENTS.md CLAUDE.md`，切勿将本机私有路径或临时环境适配混入公共协作文件。
   - 本项目使用 Bun 管理依赖，锁定文件为 `ts/bun.lock`，不要提交 `package-lock.json`。
4. **文档任务分工**：遵循 [`docs/dev/DOCUMENTING.md`](docs/dev/DOCUMENTING.md#ai-协作者的文档分工)（GPT 系模型负责事实核对、审查与局部修正；主体撰写与整篇重写交由人类或维护者指定的非 GPT 模型）。

---

## 3. 本机运行与验证环境

- **WSL2 / Linux（当前主开发环境）**：保持仓库位于 WSL2 原生 Linux 文件系统，在 POSIX `bash` 中使用 Linux 原生 `bun`（要求 `>= 1.2`，当前 `1.3.14`）。
- **Windows 兼容**：保留 `scripts/check-runtime.ps1` 与 CI 的 `windows-latest` 矩阵，改动跨平台脚本时须同步维护 `.sh` 与 `.ps1`。
- **常用验证命令**：
  ```bash
  # 快速检查运行时环境
  ./scripts/check-runtime.sh

  # 完整验证（typecheck + bun test + tsc build）
  ./scripts/check-runtime.sh --full
  ```
- **Live 冒烟测试**（不进 `bun test`，仅在需要验证外部网络或快照链路时手动运行；完整脚本清单见 [`AGENTS.md`](AGENTS.md) 第 4 节）：
  ```bash
  cd ts
  bun run scripts/smoke-live.ts   # endfield.wiki.gg 实测
  bun run scripts/smoke-sync.ts   # 文本快照发布发现与下载实测（临时 store，用完即删）
  ```

---

## 4. 分支与双轨 Code Review 概览

- **双分支模型**：稳定发布在 `main`（裸 `vX.Y.Z` tag 触发发布），日常开发集成在 `dev`；热修复走 `main` 并 forward-merge 回 `dev`。分支命名、迭代路径 A–C 与发布清单见 [`docs/dev/WORKFLOW.md`](docs/dev/WORKFLOW.md)。
- **变更分级与双轨 CR**：Standard PR 及以上级别（或命中高风险域）采用“先开 PR 触发 KHPilot Bot，再立即启动本地 clean-context 只读 Reviewer 并行审查”的双轨 CR；KHPilot 为非阻塞辅助，最终由人类维护者合并。完整分级表、高风险域与审查清单见 [`docs/dev/WORKFLOW.md`](docs/dev/WORKFLOW.md#3-变更分级与高风险域)。
