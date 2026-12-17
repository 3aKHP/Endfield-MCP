# Codex Instructions for Endfield-MCP

## 1. 项目定位与当前状态

Endfield-MCP 是面向《明日方舟：终末地》同人创作的 MCP Server，**单一 TypeScript / Bun 实现**（位于 `ts/` 目录），一套代码同时覆盖 stdio（默认）与 Streamable HTTP stateless（`Bun.serve`）。

| 维度 | 现状（`v0.4.0`） |
| --- | --- |
| 语言 / 运行时 | TypeScript on Bun `>= 1.2`（CI 矩阵锁定 `1.3`） |
| 传输层 | stdio（默认）+ Streamable HTTP stateless（`EF_TRANSPORT=http`） |
| Wiki 源 | `endfield.wiki.gg`（MediaWiki 经典 `api.php`，注意 Cloudflare 质询风险） |
| GameData 源 | `3aKHP/EndFieldGameData`（`endfield-tables.zip`、`endfield-story-CN.zip`、`endfield-worldview.zip`，自动同步 + bundled 兜底） |
| 工具数 | 19 个（6 Wiki + 5 Character + 4 Story + 4 Worldview，`ef_*` 前缀） |
| 分支模型 | `main`（稳定发布）+ `dev`（开发集成），禁止直推 |

## 2. 启动必读

> **本地私有配置（`CLAUDE.local.md`）**：在维护者本机的常规维护任务中，若仓库根目录存在被 `.gitignore` 忽略的 `CLAUDE.local.md`，请优先阅读它（Claude Code 会自动合并 `CLAUDE.md` 与 `CLAUDE.local.md`，但通过 `AGENTS.md` 启动的工具未必自动加载）。洁净上下文独立评审（Clean-context CR）或限定核查公开契约的任务应跳过它；本地约定不得覆盖公开防泄密或只读权限边界。

动手修改前，按需查阅权威文档：

- [`CLAUDE.md`](CLAUDE.md) — 协作总纲、核心边界、双轨 CR 契约与文档导航
- [`docs/dev/WORKFLOW.md`](docs/dev/WORKFLOW.md) — 变更分级、高风险域、双轨 CR 与迭代路径
- [`docs/dev/STYLE.md`](docs/dev/STYLE.md) — 代码架构硬原则、TypeScript 规范与反模式
- [`docs/dev/DOCUMENTING.md`](docs/dev/DOCUMENTING.md) — 公开文档职责、写作分工与文风规范
- [`docs/dev/adr/README.md`](docs/dev/adr/README.md) — 架构决策记录（ADR）编号、状态与模板
- [`STATUS.md`](STATUS.md) 与 [`ROADMAP.md`](ROADMAP.md) — 当前版本状态、工具清单与 1.0 规划

**文档任务分工**：GPT 系模型聚焦事实核对、技术审查与保留原有文风的局部事实修正；新文档主体撰写、整篇重写与文风精修交由人类维护者或维护者指定的非 GPT 模型。本规则同时适用于主 Agent 与子代理，遵循 [`docs/dev/DOCUMENTING.md`](docs/dev/DOCUMENTING.md)，明确的任务级授权优先。

*(注：本地工作笔记、排查记录与一次性沙箱存放在被 `.gitignore` 忽略的根目录 `./dev/` 下；严禁在公开文档中引用 `./dev/`。)*

## 3. 运行时环境与验证

- **WSL2 / Linux（主开发环境）**：保持仓库在 WSL2 原生 Linux 文件系统内（不要放在 `/mnt/c/`），在 POSIX `bash` 中使用原生 `bun`（要求 `>= 1.2`）。
- **Windows 兼容**：保留 `scripts/check-runtime.ps1`（PowerShell 7+ UTF-8 输出）；改动跨平台检查脚本时须同步维护 `.sh` 与 `.ps1`。
- **工具链边界**：本项目日常开发、测试与构建统一使用 `bun install`、`bun run <script>`、`bun test`（锁文件为 `ts/bun.lock`，不要生成或提交 `package-lock.json`）。Node 24 仅在 CD 流水线执行 `npm publish --provenance`（OIDC Trusted Publishing 要求 `npm >= 11.5.1`）时使用；Python 不参与本项目。

快速审计与完整验证：

```bash
# 快速运行时检查
./scripts/check-runtime.sh

# 完整验证（typecheck + bun test + tsc build）
./scripts/check-runtime.sh --full
```

等价手动命令（跨平台）：

```bash
cd ts
bun install
bun run typecheck
bun test
bun run build
```

## 4. Live 冒烟测试（唯一允许访问真实外部网络的入口）

```bash
cd ts
bun run scripts/smoke-live.ts   # 探测 endfield.wiki.gg API
bun run scripts/smoke-sync.ts   # 探测 3aKHP/EndFieldGameData 镜像同步
```

以上脚本会发起真实网络请求，**不进 `bun test`**（CI 单元测试保持零网络依赖）。禁止在单元测试或普通导入路径里访问外部 API。

## 5. 已知陷阱（运行时与协作层面）

代码层面的陷阱见 [`docs/dev/STYLE.md`](docs/dev/STYLE.md)；以下仅记录运行时与外部环境约束：

### Bun / TypeScript 运行时

- 直接 `bun run` 运行 `.ts` 脚本时，若同一模块通过不同解析路径被加载多次，模块级单例状态（如 `endfieldWiki.ts` 的 `bound` 配置）可能失效。需要跨模块共享状态的独立脚本应在入口显式绑定配置（参考 `ts/scripts/smoke-live.ts` 调用 `bindWikiConfig`）。
- `bun test` 默认输出不含堆栈，排查失败时使用 `bun test --loglevel=debug`。
- Windows `cmd.exe` 默认代码页为 GBK，容易把 UTF-8 中文显示成乱码；验证内容请使用 UTF-8 终端或重定向到文件查看。

### `endfield.wiki.gg` API 与 WAF

- `endfield.wiki.gg` 位于 Cloudflare 后方，裸 bot / curl User-Agent 会被拦截，且部分出口或策略收紧时可能返回 `403`（`cf-mitigated: challenge`）。所有请求一律经由 `ts/src/api/endfieldWiki.ts` 的 `wikiGet()`，不要在调用点重复构造请求头。
- 仅使用经典 `api.php`，不使用 `rest.php`。
- Wiki 内容以英文为主，工具原样返回，由调用方 LLM 桥接语言；工具描述与错误提示使用中文。

### Stateless HTTP Transport

- Stateless 模式下每个请求创建新的 `McpServer` 实例。工具注册必须保持纯内存、无 I/O 副作用。
- `/mcp` 仅支持 `POST`；`GET`（SSE）因无 session 状态返回 `405`，属于预期设计。

### 跨平台脚本

- `scripts/check-runtime.sh`（Unix）与 `scripts/check-runtime.ps1`（Windows）必须保持功能对等，修改一边时同步更新另一边。
