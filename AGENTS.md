# Endfield-MCP Agent 运行环境与验证说明

## 1. 项目定位与当前状态

Endfield-MCP 是面向《明日方舟：终末地》同人创作的 MCP Server，**单一 TypeScript / Bun 实现**（位于 `ts/` 目录），一套代码同时覆盖 stdio（默认）与 Streamable HTTP stateless（`Bun.serve`）。

| 维度 | 现状（`0.6.0-dev.0`；公开稳定版 `v0.5.2`） |
| --- | --- |
| 语言 / 运行时 | TypeScript on Bun `>= 1.2`（CI 矩阵锁定 `1.3`） |
| 传输层 | stdio（默认）+ Streamable HTTP stateless（`EF_TRANSPORT=http`） |
| Wiki 源 | `endfield.wiki.gg`（MediaWiki 经典 `api.php`；注意 WAF 质询风险，见第 5 节） |
| 游戏文本源 | 本地文本快照（`efdp-reading/v1` 三件套，安装自 `3aKHP/endfield-data-pipeline` 的 GitHub Releases；消费侧流程见 [`docs/admin/text-snapshot-workflow.md`](docs/admin/text-snapshot-workflow.md)） |
| 工具数 | 9 个（6 快照 + 1 图片 + 2 Wiki，`ef_*` 前缀：`ef_search`、`ef_catalog`、`ef_story`、`ef_timeline`、`ef_character`、`ef_document`、`ef_artwork`、`ef_wiki_search`、`ef_wiki_page`；公开稳定版 `v0.5.2` 为 8 个） |
| 分支模型 | `main`（稳定发布）+ `dev`（开发集成），禁止直推 |

## 2. 启动必读

- 常规本机维护任务若检测到根目录存在被 `.gitignore` 忽略的 `CLAUDE.local.md`，请按 [`CLAUDE.md`](CLAUDE.md#1-必读文档导航) 的约定优先加载（Clean-context CR 或纯公开契约核查任务跳过）。
- 协作总纲、核心边界与双轨 CR：[`CLAUDE.md`](CLAUDE.md) · [`docs/dev/WORKFLOW.md`](docs/dev/WORKFLOW.md)
- 代码架构与 TypeScript 规范：[`docs/dev/STYLE.md`](docs/dev/STYLE.md)
- 公开文档规范与 AI 撰稿分工：[`docs/dev/DOCUMENTING.md`](docs/dev/DOCUMENTING.md)
- 架构决策记录（ADR）：[`docs/dev/adr/README.md`](docs/dev/adr/README.md)
- 当前版本状态与路线图：[`STATUS.md`](STATUS.md) · [`ROADMAP.md`](ROADMAP.md)

*(注：本地工作笔记与一次性沙箱存放在被 `.gitignore` 忽略的根目录 `./dev/` 下；严禁在公开文档中引用 `./dev/`。)*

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

## 4. Live 冒烟测试与发布门禁脚本

```bash
cd ts
bun run scripts/smoke-live.ts    # 探测 endfield.wiki.gg API（ef_wiki_search + ef_wiki_page 五种 action）
bun run scripts/smoke-sync.ts    # 快照发布实测：正式 release client 发现最新 reading- 发布，下载校验后装入临时 store
bun run scripts/smoke-fixture.ts # 零网络：合成夹具包经被测 bin 走全部九个工具
bun run pack:check               # 发布打包检查：重建 dist → npm pack → 干净安装 → 夹具导入与九工具握手（网络面仅 npm registry）
```

除注明「零网络」外，以上脚本会发起真实网络请求，**不进 `bun test`**（CI 单元测试保持零网络依赖）。禁止在单元测试或普通导入路径里访问外部 API。

- `smoke-sync.ts`：通过正式发布客户端发现最新 `reading-` 发布、下载校验并装入临时 store（若上游尚未存在 `reading-` 发布则以 exit 2 列出跳过标签与原因）；临时 store 用完即删。
- `smoke-stdio.ts`：需要一个本地快照（`EF_STORY_DB=<数据库>` 或 `EF_STORY_HOME=<store>`），零网络。
- `smoke-http.ts`：快照腿只用 `EF_STORY_DB=<数据库>`（环境里的 `EF_STORY_HOME` 不会传给它）；不带快照也能跑，此时只测无快照的 503 腿并以 0 退出——CI 打包检查正是这样运行的，exit 0 不代表快照链路已被测过。零网络。
- 验收门禁 `bun run accept:reading -- <数据包目录>`：零网络，用法与退出码见 [`docs/admin/text-snapshot-workflow.md`](docs/admin/text-snapshot-workflow.md)。

## 5. 已知陷阱（运行时与协作层面）

代码层面的陷阱见 [`docs/dev/STYLE.md`](docs/dev/STYLE.md)；以下仅记录运行时与外部环境约束：

### Bun / TypeScript 运行时

- 直接 `bun run` 运行 `.ts` 脚本时，若同一模块通过不同解析路径被加载多次，模块级单例状态（如 `endfieldWiki.ts` 的 `bound` 配置）可能失效。需要跨模块共享状态的独立脚本应在入口显式绑定配置（服务入口 `ts/src/server.ts` 启动时统一调用 `bindWikiConfig`）。
- `bun test` 默认输出不含堆栈，排查失败时使用 `bun test --loglevel=debug`。
- `ts/tests` 与 `ts/scripts` 不在 `tsc` 检查范围内（包内 `tsconfig.json` 只 include `src`），测试里「用了但没 import」的名字要到该测试真正运行时才失败。一次性排查：写一个临时 tsconfig `extends` 包内配置、include `src` + `tests` + `scripts` 后跑 `tsc`——tests 里会有既有 strict 报错，只需找 TS2304 "Cannot find name"。
- Windows `cmd.exe` 默认代码页为 GBK，容易把 UTF-8 中文显示成乱码；验证内容请使用 UTF-8 终端或重定向到文件查看。

### `endfield.wiki.gg` API 与 WAF

- `endfield.wiki.gg` 位于 Cloudflare 后方，WAF 的 User-Agent 规则会变化：2026-12 实测，浏览器风格 UA 在所有 `api.php` action 上收到 `403` JS 质询，描述性 bot UA（`endfield-mcp/<版本> (+<项目 URL>)`）可用。默认 UA 即后者（`config.ts` 的 `DEFAULT_WIKI_UA`，版本取自 package.json），可用 `EF_WIKI_UA` 覆盖。所有请求一律经由 `ts/src/api/endfieldWiki.ts` 的 `wikiGet()`，不要在调用点重复构造请求头。
- 仅使用经典 `api.php`，不使用 `rest.php`。
- Wiki 内容以英文为主，工具原样返回，由调用方 LLM 桥接语言；工具描述与错误提示使用中文。

### Stateless HTTP Transport

- Stateless 模式下每个请求创建新的 `McpServer` 实例。工具注册必须保持纯内存、无 I/O 副作用。
- `/mcp` 仅支持 `POST`；`GET`（SSE）因无 session 状态返回 `405`，属于预期设计。

### 跨平台脚本

- `scripts/check-runtime.sh`（Unix）与 `scripts/check-runtime.ps1`（Windows）必须保持功能对等，修改一边时同步更新另一边。

### Windows 文件锁定

- Windows 上文件刚写入并关闭后可能仍被短暂锁定（CI 上是杀毒软件扣住的刚写完、连接已关闭的数据库），句柄未关的路径则完全无法重命名或删除（CI 上还有刻意把 reader 开到进程退出才放手的套件的数据库）；POSIX 无此限制，Linux 上不可见，只在 Windows CI 上暴露。store 的重命名与删除一律经 `ts/src/reading/fsRetry.ts` 的重试包装（仅 Windows 对 `EBUSY`/`EPERM`/`ENOTEMPTY` 退避重试），测试清理一律用 `ts/tests/reading/helpers.ts` 的 `rmTemp()`；不要在测试里 shell 出 `rm`，也不要在关闭数据库后立刻 `unlink`。
- Bun 默认单测超时（5 s）短于 store 的 Windows 重试：在开着杀毒软件的 Windows 上，测试可能只是在等锁释放就超过默认超时。CI 的 Windows job 已给 `bun test` 传 `--timeout 60000`（Linux 保持默认）；在 Windows 上手动跑整套测试同样要带这个参数。
