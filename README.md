# Endfield MCP Server

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-000000)](https://bun.sh)

面向《[明日方舟：终末地](https://endfield.hypergryph.com/)》同人创作的 MCP Server。为任何 MCP 兼容客户端（Claude Desktop、Claude Code、Codex、RikkaHub 等）提供三类能力：

- **本地游戏文本**：安装一份经校验的文本快照（`efdp-reading/v1`）后即可离线检索与连续阅读——主线与邀约剧情、任务时间线、干员档案与语音、游戏内文献与百科，支持十四种语言（默认中文）。
- **可选本地图片资产**：启用并同步 `efdp-artwork/v1` 图片资产包后，可按分类或关联对象查询与获取干员全身立绘、潜能插画、通讯配图与文献插图（默认 `EF_ARTWORK_MODE=off`，零网络、零磁盘占用）。
- **在线 Wiki**：实时检索 [Endfield Talos Wiki](https://endfield.wiki.gg)（英文，内容由调用方 LLM 桥接语言）。

本项目是 [PRTS-MCP](https://github.com/3aKHP/prts-mcp) 的姊妹项目，单一 TypeScript 实现（`ts/` 目录），一套代码同时覆盖本地 stdio 传输与远程 Streamable HTTP（stateless）传输。

> 从 0.4.x 升级：工具面已收敛为按任务组织的 `ef_*` 工具，游戏文本改为本地文本快照。请先读[迁移指南](docs/migration-0.5.md)。

## 安装

```bash
npm install -g endfield-mcp
```

运行要求 [Bun](https://bun.sh) **>= 1.2**：包的入口 `dist/server.js` 带 `#!/usr/bin/env bun` 解释器声明，`package.json` 的 `engines` 要求 `bun >= 1.2`；运行时不使用 Node.js。

MCP 客户端配置（全局安装后直接用命令名；`bun` 须在 `PATH` 上）：

```json
{
  "mcpServers": {
    "endfield": {
      "command": "endfield-mcp"
    }
  }
}
```

从源码运行（开发者）：克隆仓库后在 `ts/` 目录执行 `bun install`，再 `bun run src/server.ts`。

## 首次运行

游戏文本不随包分发。首次启动时本地还没有任何快照，服务会**自动进行首次安装**：启动至多等待 8 秒，装完即直接可用；未装完则安装继续在后台进行，本次启动以「不可用」状态照常运行，装好的快照在**下次启动**时生效；若安装在这 8 秒内就失败，服务会如实报告失败原因和重试命令（`endfield-mcp story install`，离线环境可用 `endfield-mcp story import <数据包目录>`；Wiki 工具不受影响）。

- **规模与耗时**：快照发布于 [`3aKHP/endfield-data-pipeline`](https://github.com/3aKHP/endfield-data-pipeline) 的 GitHub Releases，解包后的查询库约 350 MB。安装与校验（摘要、结构、抽样查询）实测约 10 秒；下载时间取决于网络。每次启动会对所选代际做一次 SQLite 结构完整性检查（`quick_check`，当前规模约 0.6 秒），结构损坏的代际会被跳过并回退到上一可用代际。该检查不覆盖每一个字节，逐字节的 SHA-256 校验在下载与安装时进行（边界见 [`STATUS.md`](STATUS.md) 已知遗留）。
- **首份快照从哪来**：全新安装的第一份快照不参与自动发现，它由内置的首发锚点固定（发布 tag 与清单 SHA-256，写死在代码里）；后续更新按发布标签里的数字只向前选择。机制细节见[文本快照工作流](docs/admin/text-snapshot-workflow.md)。
- **显式预取**（推荐：先装好再启动客户端）：

  ```bash
  endfield-mcp story install
  ```

- **离线导入**：拿不到外网时，把受信任的三件套（`endfield.sqlite.manifest.json`、`endfield.sqlite.coverage.json`、`endfield.sqlite.gz`）放进一个目录，然后：

  ```bash
  endfield-mcp story import <数据包目录>
  ```

  导入与下载走同一套完整校验，任何一步失败都不改动已安装的代际；存在计数为 0 的数据表、或缺少契约要求索引的包，会在安装时被直接拒绝。
- **失败之后**：看启动 stderr 或本地工具返回的中文原因；用 `endfield-mcp story status` 查看安装状态；已安装代际全部不可用时，`endfield-mcp story install` 会经首发锚点重新下载修复（离线场景可用 `endfield-mcp story import <数据包目录>`，重复导入同一受信任包也会先校验已装代际、损坏则替换）；`endfield-mcp story verify` 对当前代际重跑完整校验。

## 九个工具

| 工具 | 解决的问题 | 主要参数 |
|------|------------|----------|
| `ef_search` | 全文检索游戏内文本，命中可直接打开 | `scope`（资料域或 `all`）、`query`（连续原文或正则）、`mode`（`literal`/`regex`）、`lang`、`speaker`、`offset` |
| `ef_catalog` | 浏览可读资料的目录：任务、通讯、干员、文献、百科，以及主线/邀约的范围清单 | `scope`、`parent`（lore/wiki 逐级下钻）、`query`（定位任务、筛选干员）、`offset` |
| `ef_story` | 定位剧情并连续阅读：主线、邀约、单个任务、通讯、对话树 | `kind`、`target`、`cursor`（续读）、`guide`（导读）、`appendix`（其余分支文本）、`choices`（分支路径）、`lang`（仅 `kind=scene`，其余阅读只有中文） |
| `ef_timeline` | 查任务步骤、场景归属及其依据 | `kind`、`target`、`section`（`primary`/`unplaced`）、`offset` |
| `ef_character` | 查干员：基本信息、档案、语音、相关任务 | `name`、`section`（`basic`/`archives`/`voices`/`stories`）、`lang`、`offset` |
| `ef_document` | 按标识读资料：游戏内文献、百科条目、场景的原始记录、某个本地化键的全部译文与引用 | `kind`（`lore`/`wiki`/`scene`/`text`）、`target`、`lang`、`offset` |
| `ef_artwork` | 查询并获取游戏 2D 图片资产（立绘、潜能、通讯配图、阅读插图）；默认关闭，需设 `EF_ARTWORK_MODE=sync` 并先同步 | `action`（`list`/`get`）、`group`、`kind`、`query`、`artwork_id`、`variant`（`large`/`preview`/`original`）、`expected_generation`、`limit`、`offset` |
| `ef_wiki_search` | 在线搜索英文 Wiki 页面，返回标题与摘要 | `query`、`mode`（`text`/`title`）、`limit`、`filter_technical` |
| `ef_wiki_page` | 读取英文 Wiki 页面的正文、章节、链接、分类或模板数据 | `title`、`action`（`read`/`sections`/`links`/`categories`/`template`）、`section`、`direction`、`limit` |

列表类回答都用 `continue`/`next`/`offset` 分页；剧情用 `cursor` 续读，游标绑定数据代际，被拒绝时会附带从首页重新开始的完整调用参数。默认返回文本（Markdown 或 JSON）；设 `EF_STRUCTURED=1` 后文本工具同时返回 `structuredContent`（`ef_artwork` 为保证跨客户端 `ImageContent` 兼容始终不附带 `structuredContent`）。当启用 `EF_ARTWORK_MODE=sync` 且与当前文本快照校验为 `verified` 同版时，`ef_character`、`ef_story`、`ef_document` 会自动附带只读图片引用提示而不改变既有正文与游标。参数的完整定义以 `ts/src/tools/` 里各工具的 schema 与描述为准。

## 传输

**stdio（默认）**：本地客户端直接使用，无需额外配置。

**Streamable HTTP（stateless）**：远程或共享部署：

```bash
EF_TRANSPORT=http PORT=3000 HOST=0.0.0.0 endfield-mcp
# MCP 端点：  http://localhost:3000/mcp   （仅 POST；GET 返回 405）
# 健康检查：  http://localhost:3000/health （已绑定快照 200；未绑定 503，附原因与重试命令）
```

无状态模式下每个请求独立处理，跨请求续读只靠游标本身，不依赖服务端记忆。

注意：`/mcp` 与 `/health` 没有任何鉴权，能访问到端口的客户端都能调用全部工具。`HOST` 默认即 `0.0.0.0`（监听所有网卡）——只在本机使用时请显式设 `HOST=127.0.0.1`，需要对外时把它放到带鉴权的反向代理后面。

## 配置（环境变量）

| 变量 | 默认值 | 用途 |
|------|--------|------|
| `EF_TRANSPORT` | `stdio` | 传输方式；`http`（或 `streamable-http`）启用 Stateless Streamable HTTP |
| `PORT` | `3000` | HTTP 监听端口（仅 `http`） |
| `HOST` | `0.0.0.0` | HTTP 监听地址（仅 `http`） |
| `EF_STORY_DB` | （未设置） | 直接只读打开指定的快照数据库，不安装、不更新；设置后 `story update`/`story import` 会拒绝执行，`story install` 只报告该数据库就绪并照常退出 `0`，不安装任何代际 |
| `EF_STORY_HOME` | 平台数据目录下的 `endfield-mcp/reading` | 代际 store 目录 |
| `EF_STORY_AUTO_INSTALL` | 开启 | 设为 `0` 关闭自动首装 |
| `EF_STORY_UPDATE_HOURS` | `24` | 后台检查快照更新的间隔（小时）；`0` 关闭，最大 `596` |
| `EF_STORY_PIN` | （未设置） | 锁定的发布标签（`reading-<资源版本>-r<修订>` 形式）：首次安装装它，定时后台检查整体停用，代际变更只经 `story install`/`story update`，导入其他标签被拒绝；格式不对启动即报错 |
| `EF_ARTWORK_MODE` | `off` | 图片资产模式：`off`（禁用，零网络零磁盘）/ `sync`（读取本地已同步或导入的图片资产）；阶段 B `ondemand` 尚未开放 |
| `EF_ARTWORK_HOME` | 平台数据目录下的 `endfield-mcp/artwork` | 图片资产 store 目录（容器内为 `/data/endfield/artwork`；严禁与 `EF_STORY_HOME` 重合或嵌套） |
| `EF_ARTWORK_GROUPS` | `character,sns,reading` | 首次同步默认订阅的图片分组 |
| `EF_ARTWORK_ORIGINAL` | `0` | 设为 `1` 时允许同步与读取 `original` 无损 PNG 档（默认仅 `preview` + `large` WebP，全量约 38 MiB） |
| `EF_ARTWORK_CACHE_MB` | `512` | 仅约束阶段 B 可淘汰缓存与孤立对象预算（MiB）；当前阶段 A 仅解析与展示，不限制显式 `artwork sync` |
| `EF_ARTWORK_MAX_INLINE_BYTES` | `3670016` | `ef_artwork` 单图内联原始字节上限（默认 3.5 MiB） |
| `EF_ARTWORK_MAX_ORIGINAL_BYTES` | `3500000` | `original` 无损 PNG 内联上限（实际生效取与 `EF_ARTWORK_MAX_INLINE_BYTES` 较小值） |
| `EF_ARTWORK_PIN` | （未设置） | 进程级图片发布标签锁定（`artwork-<资源版本>-r<修订>`，优先级高于 `state.json` 持久 pin） |
| `GITHUB_TOKEN` | （未设置） | 仅用于提高发布发现 API 的速率上限，绝不随快照或图片分片下载发送 |
| `EF_STRUCTURED` | （未设置） | 设为 `1` 时每个文本工具在文本之外再返回 `structuredContent`（`ef_artwork` 始终不附带） |
| `EF_PERF_LOG` | （未设置） | `1` 或 `true` 时在 stderr 输出每次调用的耗时与内存摘要 |
| `EF_WIKI_ENDPOINT` | `https://endfield.wiki.gg/api.php` | Wiki API 地址覆盖 |
| `EF_WIKI_UA` | `endfield-mcp/<版本> (+https://github.com/3aKHP/EndField-MCP)` | Wiki 请求的 User-Agent |
| `EF_WIKI_REFERER` | `https://endfield.wiki.gg/` | Wiki 请求的 Referer |

默认 store 目录：Linux/macOS 在 `XDG_DATA_HOME`（或 `~/.local/share`）下，Windows 在 `%LOCALAPPDATA%` 下；容器镜像内（`EF_MCP_ROOT=/app`）固定为 `/data/endfield/reading`。

## 快照管理命令（`endfield-mcp story …`)

```bash
endfield-mcp story status              # 安装状态、代际清单、锁定与配置
endfield-mcp story install             # 确保已安装一代快照（执行首次安装规则）
endfield-mcp story update              # 检查并安装更新的代际（重启后生效）
endfield-mcp story import <数据包目录>  # 导入受信任的三件套
endfield-mcp story verify              # 对当前代际重跑完整结构校验
```

五条命令各向 stdout 输出一份 JSON，诊断走 stderr；退出码 `0` 成功、`1` 失败、`2` 用法错误（不带子命令的 `story` 与 `story help` 打印的用法文本除外）。`install` 与 `update` 支持 `--timeout <分钟>` 限定整体耗时。安装或更新只会移动 store 的指针，正在运行的服务继续读取启动时绑定的那一代，重启后生效；安装或更新成功后，退役的旧代际会被自动清理——退役代际要在闲置满 24 小时后、于下一次安装或更新时才真正删除，当前代际、上一可用代际、被 `EF_STORY_PIN` 锁定的代际和正被进程读取的代际始终保留。

## 图片资产管理命令（`endfield-mcp artwork …`）

图片资产默认关闭（`EF_ARTWORK_MODE=off`）。启用前先显式同步到本地（默认 `preview` + `large` 静态 WebP，全 3 组约 38 MiB；如需本地高保真存档可加 `--original`）：

```bash
endfield-mcp artwork status                               # 代际、首发锚点、与文本配对状态与分账磁盘占用
endfield-mcp artwork sync [--groups character,sns,reading] [--original] [--pin <tag> | --unpin]
endfield-mcp artwork import <本地包目录> [--groups ...] [--original]
endfield-mcp artwork verify [--deep]                      # 核验元数据与对象；--deep 重算全量 SHA-256 与魔数
endfield-mcp artwork export <artwork_id> --out <路径> [--variant original|large|preview]
endfield-mcp artwork rollback                             # 回退到上一代际
endfield-mcp artwork prune [--dry-run]                    # 按保护集与跨进程读租约安全回收孤立对象
```

同步完成后以 `EF_ARTWORK_MODE=sync` 启动服务即可在 `ef_artwork` 及已配对文本工具中使用；详细契约、跨快照配对与存储隔离规则见[图片资产消费端设计](docs/admin/artwork-workflow.md)。

## 验证与冒烟

```bash
cd ts
bun run typecheck                     # TypeScript 零错误
bun test                              # 单元测试（零网络）
bun run build                         # 构建 dist/

# 冒烟脚本（手动运行，不进 bun test）
bun run scripts/smoke-live.ts         # endfield.wiki.gg 实测（真实网络）
bun run scripts/smoke-sync.ts         # 快照发布发现、下载与安装实测（临时 store，用完即删）
bun run scripts/smoke-fixture.ts      # 零网络：合成夹具包经被测 bin 走全部九个工具
bun run scripts/smoke-stdio.ts        # 零网络：需 EF_STORY_DB=<数据库> 或 EF_STORY_HOME=<store>
bun run scripts/smoke-http.ts         # 零网络：同上，测 HTTP 传输与 /health
```

发版侧的 `bun run pack:check`（打包检查）与 `bun run accept:reading -- <三件套目录>`（快照验收门禁）见 [`AGENTS.md`](AGENTS.md) 与[文本快照工作流](docs/admin/text-snapshot-workflow.md)。

## 文档导航

- [从 0.4.x 迁移到 0.5.0](docs/migration-0.5.md) —— 19 → 8 工具映射、行为变化与不再提供的能力
- [文本快照消费侧工作流](docs/admin/text-snapshot-workflow.md) —— 发布发现、信任边界、安装校验与代际切换
- [图片资产消费端设计](docs/admin/artwork-workflow.md) —— `ef_artwork` 契约、跨快照配对、本地存储与 CLI 管理
- [`STATUS.md`](STATUS.md) —— 当前版本状态与验收记录
- [`ROADMAP.md`](ROADMAP.md) —— 路线图与 1.0 兼容契约
- [`ts/CHANGELOG.md`](ts/CHANGELOG.md) —— 按版本的用户可感知变更
- [`AGENTS.md`](AGENTS.md) / [`CLAUDE.md`](CLAUDE.md) —— 协作者运行环境与核心边界
- [`docs/dev/`](docs/dev) —— 开发规范、工作流与[架构决策记录](docs/dev/adr/README.md)

## 相关项目

- [PRTS-MCP](https://github.com/3aKHP/prts-mcp) —— 明日方舟本体的姊妹 MCP Server，本项目架构蓝本。
- [3aKHP/endfield-data-pipeline](https://github.com/3aKHP/endfield-data-pipeline) —— 文本快照的生产端仓库，打包契约的唯一事实源。
- [Endfield Talos Wiki](https://endfield.wiki.gg) —— 本项目 Wiki 数据来源。

## License

MIT
