# Endfield-MCP 项目状态

_Last updated: 2026-12-22_

## 当前版本

| 实现 | 版本 | 状态 |
|------|------|------|
| TypeScript（Bun） | `0.5.2`（`main`）/ `0.6.0-dev.0`（`dev` 候选） | `main` 稳定版为 `0.5.2`（8 工具 + 文本快照 `r1`）；`dev` 已完成 `0.6.0` 图片资产阶段 A（`efdp-artwork/v1`、第 9 工具 `ef_artwork`、只读投影联动、首发 `r1` 锚点及 Codex / Claude Code / Gemini / Streamable HTTP 实测；RikkaHub 与 Antigravity UI 展示按维护者裁定留待上线后观察） |

- 当前工具：`dev` 为 **9 个**（6 快照 + 1 图片 + 2 Wiki；`main` `v0.5.2` 为 8 个）
- 单实现：仅 TypeScript / Bun（不搞双实现——TS 一套覆盖 stdio + HTTP）
- 兼容性预期：1.0 前工具名/必填参数可变；1.0 后冻结（参考 PRTS-MCP 政策）。本轮为破坏性切换：19 个旧工具不保留别名

## 当前分支

- `main` — `v0.5.2`（最新公开发布，8 工具 + 文本快照 `r1`）
- `dev` — `0.6.0-dev.0`，已完成 `0.6.0` 图片资产阶段 A、`r1` 首发锚点与门禁升级，待合并至 `main` 发版 `v0.6.0`

## 数据源

| 数据源 | 用途 | 接入方式 | 状态 |
|--------|------|----------|------|
| 文本快照三件套（`efdp-reading/v1`） | 剧情对话、干员档案/语音、文献与百科、通讯、时间线与全局检索等全部本地游戏文本 | 安装自 `3aKHP/endfield-data-pipeline` 的 `reading-<资源版本>-r<N>` 系列 GitHub Release；或 `endfield-mcp story import <数据包目录>` 导入受信任三件套；或 `EF_STORY_DB` 直读单个库 | ✅ 0.5.0 |
| 图片资产包（`efdp-artwork/v1`） | 干员全身立绘、潜能插画、通讯配图、文献与阅读物插图 | 默认关闭（`EF_ARTWORK_MODE=off`）；通过 `endfield-mcp artwork sync` 从 `3aKHP/endfield-data-pipeline` 的 `artwork-<资源版本>-r<N>` Release 同步，或 `artwork import` 离线导入；首发锚点 `ts/src/artwork/anchor.ts` | ✅ 0.6.0（阶段 A） |
| [endfield.wiki.gg](https://endfield.wiki.gg/api.php) | 世界观词条、页面（英文原文） | 实时 HTTP，默认描述性 bot UA（`endfield-mcp/<版本> (+<项目 URL>)`，`EF_WIKI_UA` 可覆盖） | ✅ 0.1 起；0.5.0 更换默认 UA |

当前文本消费口径：schema `efdp-reading/v1`、提取规则 `rules=2`、地区 `CN`。`0.5.0` 受纳候选为快照 `869ef717…`（365,023,232 B，tag `reading-initial_12641590-7_main_12641590-7-r1`）。该发布已受纳并正式发布，首发锚点（`ts/src/reading/anchor.ts`）指向它：清单 SHA-256 `0630a84a93ef50f3…f7ffd9aeec91`（1,481 B）；全新安装的第一份快照即由此锚定，不参与发现。

当前图片消费口径（`0.6.0` 阶段 A）：schema `efdp-artwork/v1`、提取规则 `rules=1`、地区 `CN`。首个正式图片发布为 `artwork-initial_12641590-7_main_12641590-7-r1`（代际 `2ccaeabcdc37…`，331 件作品 / 355 条绑定 / 10 个确定性 `STORE` ZIP 分片共 677 MiB；默认 `preview+large` 静态 WebP 同步约 37.65 MiB，`large` 实测 P50 89.9 KB / P99 316.9 KB / Max 422.2 KB），首发锚点（`ts/src/artwork/anchor.ts`）固定其清单 SHA-256 `5e06fb12deacef44…9e773f39339953`。图片模块默认关闭（`EF_ARTWORK_MODE=off`，零网络零磁盘占用），独立 store 目录经 `.store-kind` 与文本快照强隔离，跨进程读租约 + 隔离区 GC 保护活跃会话，并与 `reading-r1` 实证配对为 `verified`；阶段 B（严格 HTTP `206` 按需冷读 `EF_ARTWORK_MODE=ondemand`）保持门禁关闭。详情见 [ADR-0006](docs/dev/adr/ADR-0006-artwork-delivery-and-tool-surface.md) 与 [`docs/admin/artwork-workflow.md`](docs/admin/artwork-workflow.md)。

快照生命周期：安装（`story install` / `update` / `import`）经单写者锁串行，全部校验通过后才原子移动指针，任何一步失败都不动现役代际；运行中的进程始终读取启动时绑定的那一代，新代际重启后生效；退役代际在安装或更新后自动清理，保留当前、上一可用、`EF_STORY_PIN` 锁定与在用代际。无快照且锚点就绪时，首次安装在后台进行，启动数秒内先以 `unavailable` 状态就绪；`EF_STORY_PIN` 锁定时后台更新不会改变下一次启动绑定的代际。发布发现、信任边界、安装校验与发版门禁见 [`docs/admin/text-snapshot-workflow.md`](docs/admin/text-snapshot-workflow.md)。

Wiki 内容以英文为主；调用方 LLM 负责桥接到用户语言。快照按语言逐语言核对覆盖统计，工具描述与项目文档使用中文。

## 工具清单（9 个，`0.6.0` 候选；`v0.5.2` 为 8 个）

| # | 工具 | 数据源 | 版本 |
|---|------|--------|------|
| 1 | `ef_search` | 文本快照 | 0.5.0 |
| 2 | `ef_catalog` | 文本快照 | 0.5.0 |
| 3 | `ef_story` | 文本快照 | 0.5.0 |
| 4 | `ef_timeline` | 文本快照 | 0.5.0 |
| 5 | `ef_character` | 文本快照 | 0.5.0 |
| 6 | `ef_document` | 文本快照 | 0.5.0 |
| 7 | `ef_artwork` | 本地图片资产（默认关闭） | 0.6.0 |
| 8 | `ef_wiki_search` | endfield.wiki.gg | 0.5.0 |
| 9 | `ef_wiki_page` | endfield.wiki.gg | 0.5.0 |

- 19 个旧工具不保留别名；按调用任务组织的工具面决策见 [ADR-0004](docs/dev/adr/ADR-0004-tool-surface.md)，图片资产工具与互操作决策见 [ADR-0006](docs/dev/adr/ADR-0006-artwork-delivery-and-tool-surface.md)。
- `tools/list` 序列化字节数：**12,928 B**（`0.6.0` 九工具实测；`0.5.2` 八工具为 10,641 B，符合 ADR-0004 与 ADR-0006 记录要求）。

## 仓库结构

```
Endfield-MCP/
├── ts/                          # 唯一实现
│   ├── src/
│   │   ├── server.ts            # 入口：快照运行时绑定 + 按 EF_TRANSPORT 选 stdio / http
│   │   ├── config.ts            # env 解析（Wiki / transport / EF_STORY_* 与退役设置警告）
│   │   ├── api/
│   │   │   ├── endfieldWiki.ts  # MediaWiki 客户端（描述性 bot UA + 速率限制）
│   │   │   ├── parsetreeParser.ts # parsetree XML 解析（独立纯函数）
│   │   │   └── readingRelease.ts # 快照发布下载客户端（HTTPS、有界重定向与大小）
│   │   ├── data/
│   │   │   ├── stores.ts        # JsonStore 抽象
│   │   │   ├── snapshotStore.ts # JsonStore 在文本快照上的唯一实现
│   │   │   ├── texts.ts / languages.ts / characterTable.ts / characters.ts / characterEnums.ts
│   │   │   └── worldview*.ts    # 世界观投影（文献 / 百科 / 分类）
│   │   ├── store/               # 中立存储隔离层（fsRetry / process / `.store-kind` 互斥）
│   │   ├── artwork/             # 图片资产域（contract / anchor / store / lock / leases / prune / sync / pairing / projection / cli）
│   │   ├── reading/             # 快照域（唯一打开 SQLite 的模块）
│   │   │   ├── contract.ts / anchor.ts / discovery.ts   # 契约、首发锚点、发布发现与选择
│   │   │   ├── install.ts / verifyDatabase.ts / coverage.ts / generation.ts # 安装校验
│   │   │   ├── store.ts / storeWriter.ts / lock.ts      # 代际存储、原子指针、单写者锁
│   │   │   ├── runtime.ts / updater.ts / cli.ts         # 启动绑定、后台更新、`story` 命令
│   │   │   ├── reader.ts / queries/ / dialog/           # 阅读编排（检索 / 目录 / 剧情 / 时间线 / 文档）
│   │   │   └── scopes.ts / scopeCatalog.ts / guide.ts / timeline.ts
│   │   ├── tools/               # 9 个 ef_ 工具注册（textTools / storyTools / artworkTools / wikiTools / toolRuntime）
│   │   ├── transports/
│   │   │   ├── stdio.ts         # StdioServerTransport 封装
│   │   │   └── http.ts          # Stateless Streamable HTTP（`/health` 无可用快照时 503）
│   │   └── utils/
│   ├── tests/                   # bun:test（0.6.0-dev.0 实测 305 pass / 28 skip，零网络；含 `tests/reading/` 与 `tests/artwork/` 门禁基线）
│   ├── scripts/
│   │   ├── build.ts             # tsc emit 构建
│   │   ├── pack-check.ts        # 打包检查：pack → 内容清单 → 干净安装 → 夹具导入与工具握手
│   │   ├── release-refs.ts / publish-npm.ts # CD tag 闸门与 OIDC Trusted Publishing
│   │   ├── reading-accept.ts    # 验收门禁（`accept:reading`，零网络）
│   │   └── smoke-live.ts / smoke-sync.ts / smoke-fixture.ts / smoke-stdio.ts / smoke-http.ts
│   ├── package.json             # type: module, Bun scripts, bin: endfield-mcp
│   ├── tsconfig.json
│   └── CHANGELOG.md
├── docs/
│   ├── migration-0.5.md         # 0.4.x → 0.5.x 迁移指南
│   ├── dev/
│   │   ├── STYLE.md             # 代码规范与架构硬原则
│   │   ├── WORKFLOW.md          # 变更分级、双轨 CR 与开发工作流
│   │   ├── DOCUMENTING.md       # 公开文档职责、协作分工与文风准则
│   │   └── adr/                 # 架构决策记录（ADR-0001..0006）
│   └── admin/
│       ├── text-snapshot-workflow.md # 快照消费侧工作流：发现、信任边界、安装与发版门禁
│       └── artwork-workflow.md       # 图片资产消费端设计：`ef_artwork`、配对、存储隔离与 CLI
├── scripts/
│   ├── check-runtime.ps1        # Windows 环境审计
│   └── check-runtime.sh         # Unix 环境审计
├── .github/workflows/
│   ├── ci.yml                   # Bun test + typecheck + build（Linux + Windows 矩阵）+ Linux 打包检查
│   └── cd.yml                   # 仅 v* tag 触发：tag 闸门 + verify + 发布被打包检查过的同一 tarball
├── CLAUDE.md                    # AI 协作者总纲与双轨 CR 契约
├── AGENTS.md                    # 运行时环境、验证命令与已知陷阱
├── STATUS.md                    # 本文件
├── ROADMAP.md                   # 路线图
└── README.md                    # 面向用户的说明
```

## 验收状态（`0.5.2`，`r1` 正式发布快照实测）

受纳快照：`869ef717…`（365,023,232 B，`rules=2`，tag `reading-initial_12641590-7_main_12641590-7-r1`）；跨代际对照为旧代 `b2fed4e0…`（363,864,064 B，同规则旧游戏构建）。下表包含 `v0.5.2` 复测结果及 `v0.5.0` 首发全量演练的延续项（各自标注版本）。

| 检查项 | 结果 |
|--------|------|
| `bun run typecheck` | ✅ 零错误（Bun 1.3.14，`v0.5.2`） |
| `bun test` | ✅ **245 pass / 28 skip / 0 fail**（Linux，零网络；Windows CI 矩阵 **243 pass / 30 skip / 0 fail**，2 条平台专属用例按设计跳过；真库腿 `EF_STORY_DB=<库> bun test` 0 fail，其中 `reader.integration.test.ts` + `scene-text-navigation.test.ts` 36/36 通过） |
| CI 矩阵（GitHub Actions `v0.5.2` `a95bc9d`：ubuntu + windows 双平台 test job 与 Linux package job） | ✅ 三 job 全过：Linux test ~53 s（**245 pass / 28 skip / 0 fail**）、Windows test ~2m43s（**243 pass / 30 skip / 0 fail**，传 `--timeout 60000` 适配文件锁释放等待）、打包检查 ~1m10s |
| 验收门禁 `accept:reading`（`v0.5.0` 候选三件套，零网络） | ✅ exit 0；安装 10.6 s + 检查 20.6 s，共 2167 次调用，墙钟 34.7 s（共享机器带载测量）。数字：591 任务 / 1983 页 / 50295 行；主线 1.1 默认 63 页/2014 行 + guide+appendix 68 页/2174 行/149 步；邀约提弗洛斯 13 页/392 行/38 步；与随仓基线比较 `failures=[] notes=[] problems=[]` |
| 打包检查 `pack-check.ts --smoke-db`（`v0.5.0` 真快照腿） | ✅ exit 0（80 s）；tarball `endfield-mcp-0.5.0.tgz` 200587 B（sha256 `2f82324b…61280`，226 entries），三次运行逐字节相同；安装后的 0.5.0 bin 依次过 stdio 握手（8 工具）、smoke-fixture（24 项）、smoke-http 两腿、smoke-stdio（真库 111 次调用）。复测曾因 `smoke-http.ts` 未跟进 `retryHint()` 改动的一条旧断言失败，断言已修复，修复后同一代码上复跑通过 |
| 全量驱动遍历（`v0.5.0` loopback HTTP） | ✅ 6089 次调用 0 错误（墙钟 2:59）；592 范围 / 58007 行 / 2186 页遍历 0 失败；ADR-0003 对照 219/220 可检索并打开（唯一缺失 `cutscene_e0m2_2_03`，所属场景仍可解析）；150 条未知引用集合与上一轮逐条一致，阅读内容与上一轮逐字节一致（报告对比零内容差异）。延迟 p50 12.2 ms / p95 57.5 ms / max 531 ms，RSS ≈215 MiB（共享机器带载，仅作参考） |
| 启动到可用（`v0.5.0` 真快照，5 次） | ✅ 中位 863 ms（678–1269 ms，共享机器带载波动；含绑定代际时的 `quick_check`），五次均正确报告代际 `869ef7172a82` |
| 跨代际行为（`v0.5.0`） | ✅ 运行中导入新代际不切换当前进程（重启后生效）；重启后服务新代际；旧代游标被拒并附重开参数，按参数重读首页成功；双代际共存、`previous` 指针就位、`story verify` 通过。`EF_STORY_PIN` 锁定旧代际实测有效（两个候选包同 tag；tag≠pin 的拒绝分支已在复测中经真实 CLI 验证，导入被拒且不写任何文件） |
| 离线行为（`v0.5.0`） | ✅ 断网下六个快照工具与 `/health` 200 全部可用；wiki 工具快速失败且不影响后续本地调用；退役设置 `EF_DATA_PATH` 启动 WARN，指向的旧目录逐字节未动 |
| 故障演练（`v0.5.0`，10 项注入复测） | ✅ 10 项按设计（交叉配对包、错 schema/rules、截断/翻转/摘要不符下载、SIGINT/SIGKILL 中断、磁盘满、损坏代际、store 杂物、只读 `EF_STORY_DB`、双导入并发、断电式杀循环）；上一轮的 2 项缺陷经真实路径复核已修复——损坏代际被启动 `quick_check` 跳过并回退上一代（当前 365 MB 快照约 0.6 s），无主残锁短宽限接管（busy 消息带属主 pid 与重试时机，不再阻塞 30 分钟）；修复轮新增行为逐项实测通过（首装失败即报真因、全部代际不可用时 `story install` 经锚点修复、重复导入先校验已装副本且损坏即替换、写锁 5 分钟心跳、pin 拒绝分支） |
| 发版候选对已发布包（版本 0.5.0，锚点已填） | ✅ 门禁 `accept:reading -- <已发布三件套>` exit 0（23 s：安装 7.0 s + 检查 13.5 s，2167 次调用，与已提交基线比对 `failures=[] notes=[]`）；锚定首装（空目录、真实网络、无凭据、无锁代）63 秒就绪，装上的库摘要与发布清单一致；空目录启动的服务如实报告“后台首装进行中”、装完后就绪；装有夹具的运行中服务首查后装上真实新代际，本次运行仍读旧代际，重启后生效 |
| live Wiki 探测（`smoke-live.ts`） | ✅ 描述性 bot UA 实测 `ef_wiki_search` 3679 hits、`ef_wiki_page` 五种 action 全过（2026-12-18 实测）；浏览器风格 UA 同环境收到 403 JS 质询（旧默认已弃用） |
| live 发布发现（`smoke-sync.ts`） | ✅ 首个 `reading-` 发布上线后实测：发现 `reading-initial_12641590-7_main_12641590-7-r1`，经正式发布客户端下载校验并装入临时 store（exit 0，安装 107 s），随后对已装入的代际完成 stdio 冒烟 |
| 生产部署 | ✅ `endfield-mcp@0.5.2` 已通过 CD 流水线（npm OIDC Trusted Publishing + GitHub Release）正式发布并配合 `r1` 快照在线运行 |
| 图片资产首发 `r1` 实测（`0.6.0-dev.0`，2026-12-21） | ✅ 正式发布 `artwork-initial_12641590-7_main_12641590-7-r1`（331 件作品 / 355 条绑定 / 10 分片共 677 MiB，`large` WebP P50 89.9 KB / P99 316.9 KB / Max 422.2 KB，0 解码失败）；真实 `endfield-mcp artwork sync` 从 GitHub Releases 同步 6 个 `preview+large` 分片（37.65 MiB，662 对象）+ 同代增补 `--original` 复用 662 CAS 对象 + `artwork verify --deep` 993/993 对象全过，与 `reading-r1` 配对状态为 `verified` |
| 多客户端 `tools/call` 与视觉识图实测（`0.6.0-dev.0`，`EF_STRUCTURED=1`） | ✅ **已实测**：Codex（`gpt-6.3-astra`，7/7 成功，5/5 收到 `image/webp`，`PreferStructured` 零丢失，主体识图准确）、Claude Code（7/7 成功，5/5 收到 `image/webp`，主体识图准确）、Gemini 直接目视核验（5/5 清晰无暗边）及 Streamable HTTP 传输链路（`/health` 200、`tools/list` 9 工具 12,928 B、超 3.5 MiB 原图软拒且不泄露本地路径）。**上线后延后项**：RikkaHub 与 Antigravity UI 实机展示验证经维护者裁定留待 `0.6.0` 部署后线上实测（默认 `EF_ARTWORK_MODE=off`，可零成本回退）。注：不按 Alpha 合成的视觉后端（OpenAI）会在透明立绘/阅读插图外围显露 `alpha=0` 区域残留 RGB 色块，但不影响主体识图，后续可通过编码器版本升级清理 `alpha=0` 像素 RGB 优化 |

## 已知遗留

### 阅读能力边界（代码如此，属设计或实验既有行为）

- 零边对话图走不到入口（路由要求入口有出边），其正文只以未映射行出现在附录；候选库口径 3 / 3243 条 graph 行。
- 有边但无来源记录的对话图（样本库 348 条，其中零边且无来源 3 条）与无来源记录的通讯（样本库 10 条）：`ef_document` 返回空页并带 `read` 入口，可按 ID 直达，但不出现在任何来源引用里。
- 通讯阅读不读选项节点与结束节点自身的正文。
- `review` 清单按设计包含停在分支或选择点的场景与缺文本的场景；翻完不保证完整演出（候选库上主线 1.1 review 46、邀约 3）。
- 未映射计数口径：图中所有未被路径到达的 `dlg/option` 来源记录都计入 `unmapped`（候选全量遍历 rows 58007 / missing 150 / unmapped 197 / review 1211，failures `[]`）。是报告口径变化（更完整），不是数据退化。
- 无法解析的目标（未知主线版本、未知任务名）返回结构化候选 + 重开参数而非报错；6 个拒绝探针中 4 个仍拒绝（未知角色、mission 上用 parent、picks+via 混用、越界 pick）。

### 契约与度量

- 语言集合（14 码）是消费侧能力假设，打包契约不背书；安装校验按快照覆盖统计逐语言核对，不强制 14 码。
- `/health` 在没有可用快照时返回 503（有快照 200）；systemd 不会因此重启，生产监控口径待确认。
- 正则预算确有必要：JSC 对经典灾难回溯自带上限，但长正文被简单模式逐位重扫的线性串绕不受限——探针实测 20 万字符正文配 `a+b` 需 19.7 s。检索因此在 worker 内执行（预算 1500 ms、并发 ≤2、模式长 ≤120），单测断言超预算扫描在预算内被截断（`ts/tests/reading/regex.test.ts`）。
- `tools/list` 12,928 字节（`0.6.0` 九工具实测；`0.5.2` 八工具为 10,641 字节，见工具清单一节）。
- 透明 WebP `alpha == 0` 像素残留 RGB：Unity 原始 BC7 纹理在全透明区域保留了边缘填充 RGB，正常按 Alpha 合成的客户端（浏览器 / Gemini）完全不可见，但直接忽略 Alpha 的视觉后端（如 OpenAI / Codex）会在透明主体外围看到块状色斑或横向拖纹；实测不影响主体识图，留待后续编码器版本递增时在编码前清零/中性化 `alpha == 0` 像素 RGB 统一改善。
- 阶段 B（`EF_ARTWORK_MODE=ondemand` 严格 HTTP `206` 单图冷读）尚未开放，待真实分发链路与并发缓存压力通过独立门禁后再启用。
- 启动对所选代际的 `quick_check` 只查库结构（当前 365 MB 快照约 0.6 s），不覆盖每一个字节：页内载荷的字节损坏启动时查不出，要等读取该页时才可能暴露。逐字节校验只有清单的 SHA-256，且它在下载与安装时计算，启动不重算。

- 首发锚点固定指向首个 `reading-` 发布（`r1`），不随后续发布推进；后续新代际仅经发现规则到达。

### 待实机长期验证项

- 定时后台更新（首查 1 分钟后、之后每 `EF_STORY_UPDATE_HOURS` 小时）的发现→下载→安装→指针切换路径，除单测外已对首个真实发布手工运行过两次（`story update`；装有夹具的运行中服务首查后装上新代际、本次运行仍读旧代际、重启后生效）；按小时的周期性触发尚未在长期运行的部署里经历完整周期。
- RikkaHub 与 Antigravity 客户端 UI 图片展示实测：Codex、Claude Code、Gemini 直接目视与 Streamable HTTP 传输均已于发版前完成实测；RikkaHub 与 Antigravity 客户端界面渲染留待 `0.6.0` 部署上线后结合真实使用补录（图片模块默认 `EF_ARTWORK_MODE=off`，可随时切换回退）。
- Windows 验证口径：CI 的 `windows-latest` 矩阵覆盖 typecheck/test/build 且通过——该矩阵曾暴露一处仅 Windows 可见的安装缺陷（文件关闭后可能短暂被锁导致重命名/删除失败，已随 Windows 限定的重试修复），但尚未在桌面 Windows 实机人工验证，跨平台 `.ps1` 脚本也未实跑。Windows 上杀毒软件可能让刚写入的整库短暂保持锁定，安装器会等待其释放（至多 1 分钟），首次安装可能明显慢于 Linux。 另有一处待在 Windows 上定位的现象（[CI 运行 50437306450](https://github.com/3aKHP/Endfield-MCP/actions/runs/50437306450)，仅出现一次）：一条灾难正则扫描在 1.5 秒预算到点后没有被中止，跑到自然结束（约 19.9 秒）才返回，期间主线程未被阻塞；Linux 上未出现过。
- 门禁对 quest 行数与 steps 的全量一致性目前为致命断言（591/591 实测全符）；若未来官方数据出现合法例外，放宽为 note 需维护者裁定。
- 范围目录与导读中的部分依据文字（官方公告链接、任务标题）为人工核定，后续版本如新增范围须继续人工复核。
