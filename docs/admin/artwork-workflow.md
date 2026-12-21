# EndField-MCP Artwork 消费端与工具契约设计

- **目标版本**：`EndField-MCP 0.6.0`（阶段 A；首发锚点 `artwork-initial_12641590-7_main_12641590-7-r1`，清单 SHA-256 `5e06fb12deacef44…9e773f39339953`）
- **关联文档**：[ADR-0004](../dev/adr/ADR-0004-tool-surface.md)、[ADR-0005](../dev/adr/ADR-0005-text-snapshots-and-artwork.md)、[ADR-0006](../dev/adr/ADR-0006-artwork-delivery-and-tool-surface.md)、[文本快照工作流](text-snapshot-workflow.md)、[`efdp-artwork/v1` 契约](https://github.com/3aKHP/endfield-data-pipeline/blob/main/docs/artwork-contract.md)

---

## 1. 设计目标与隔离边界

1. **纯文本模式图片零负担**：默认 `EF_ARTWORK_MODE=off` 时，**图片模块**零网络请求、零额外磁盘占用，既有 8 个工具的输出、分页与游标保持逐字一致（注：文本快照自身的自动首装与后台检查仍按 `text-snapshot-workflow.md` 独立运行）。
2. **故障隔离**：图片模块初始化失败、损坏、缺失或晚到，绝不阻断任何既有文本工具或 HTTP `/health` 检查；HTTP 模式下图片模块所有文件系统/存储错误须转换为安全的中文业务提示，严禁泄露宿主机路径。
3. **进程级生命周期（适配 Stateless HTTP）**：在 `ts/src/server.ts` 进程启动时按配置根目录初始化单一的 `ArtworkAccess` 实例并注入工具注册器（工具注册本身零 I/O）。阶段 A 采用与文本快照一致的进程级固定代际（重启生效，确保长生命周期 HTTP/stdio 进程读视图稳定、内存占用不随请求放大）。
4. **纯 TypeScript / Bun 运行时**：消费端零原生图像编解码依赖，仅执行严格 `STORE` ZIP 区间切片、流式 SHA-256 校验、PNG/WebP 魔数验证与 Base64 编码。

---

## 2. MCP 工具契约：`ef_artwork`

### 2.1 输入参数 Schema

```json
{
  "name": "ef_artwork",
  "description": "查询并获取《明日方舟：终末地》游戏图片资产（干员全身立绘、干员潜能插画、通讯配图、文献与阅读物插图）。先用 action=\"list\" 按分类或关联对象（干员名、场景 ID、文献 ID）获取不透明 artwork_id 与元数据（不返回图片）；再用 action=\"get\" 传入 artwork_id 获取单张图片（默认 large 档 WebP；original 无损 PNG 主要用于本地存档与 CLI 导出，多数立绘原图超过在线内联上限）。单次 get 最多返回一张图片。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "action": {
        "type": "string",
        "enum": ["list", "get"],
        "description": "操作（必填）：list=列出匹配作品的元数据与 artwork_id；get=按 artwork_id 获取单张图片。"
      },
      "group": {
        "type": "string",
        "enum": ["all", "character", "sns", "reading"],
        "description": "仅 action=list 生效：筛选资产分组，默认 all。"
      },
      "kind": {
        "type": "string",
        "enum": ["portrait", "potential", "message_image", "illustration"],
        "description": "仅 action=list 生效：按子类型细筛；与 group 同时传入时须属于同一分组。"
      },
      "query": {
        "type": "string",
        "maxLength": 120,
        "description": "仅 action=list 生效：按干员中文/英文名、charId、场景 ID（如 sns_c13m1_1）、文献/正文引用（如 Reading/document_hubBase_intro）或标题关键词筛选。"
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 50,
        "description": "仅 action=list 生效：单页条数上限，默认 20，最大 50。"
      },
      "offset": {
        "type": "integer",
        "minimum": 0,
        "description": "仅 action=list 生效：分页偏移，默认 0。"
      },
      "artwork_id": {
        "type": "string",
        "maxLength": 160,
        "description": "仅 action=get 必填：由 action=list 或文本工具引用提示返回的不透明标识，原样回传。"
      },
      "variant": {
        "type": "string",
        "enum": ["large", "preview", "original"],
        "description": "仅 action=get 生效：图片档位。large=长边≤1024px WebP（默认）；preview=长边≤256px WebP；original=原始分辨率无损 PNG（需本地已同步且体积在在线内联上限内，超限时请用本地 CLI 导出）。"
      },
      "expected_generation": {
        "type": "string",
        "maxLength": 64,
        "description": "仅 action=get 可选：校验当前激活图片代际（或前缀）是否与 list 阶段一致，避免跨代读到变化后的图片。"
      }
    },
    "required": ["action"]
  }
}
```

### 2.2 参数校验、排序与 `isError` 语义

- **双向互斥校验**：
  - `action="list"` 禁止传入 `artwork_id`、`variant`、`expected_generation`；
  - `action="get"` 禁止传入 `group`、`kind`、`query`、`limit`、`offset`，且必须传 `artwork_id`；
  - `group` 与 `kind` 组合不合法（如 `group="sns"` + `kind="portrait"`）直接拒绝。
- **确定性排序**：`action="list"` 固定按 `group`（`character` → `sns` → `reading`）、`kind`、`id` UTF-16 码元升序排列，并在响应头中输出当前 `generation`（前 12 位与完整标识）及分页续读参数。
- **`isError` 分层约定**：
  - 参数非法、未知 `artwork_id`、预期代际不匹配、文件完整性异常 → `isError: true` + 可执行纠正提示；
  - 业务态不可用（模块未启用、未安装索引、分组未同步、原图未开启、原图超在线内联上限）→ `isError: false` + 结构化可读指引（不触发客户端工具故障重试循环）。

### 2.3 返回类型与协议互操作硬约束

1. **独立返回类型与禁填 `structuredContent`**：
   - 扩展 `ts/src/tools/toolRuntime.ts` 的结果联合类型（或为 `ef_artwork` 建立独立图片响应构造器），**不经过**会自动附加 `structuredContent` 的 `replyWith`（即使进程开启 `EF_STRUCTURED=1` 也不附加）。
   - `ef_artwork` **不得声明工具级 `outputSchema`**（MCP TypeScript SDK 1.32+ 在声明 `outputSchema` 时会强制要求成功响应带 `structuredContent`，而 Codex 默认 `PreferStructured` 模式会在非空 `structuredContent` 存在时丢弃 `ImageContent`）。
2. **`action="list"` 返回**：单条 `TextContent`（Markdown），列出当前代际、与文本快照的配对状态（`verified` / `unverified` / `conflict`）、匹配作品表（含 `artwork_id`、标题、`group/kind`、`variantHint`、序列帧提示、原图尺寸、各档本地就绪状态与体积）与下一跳调用示例；绝不返回图片字节。
3. **`action="get"` 返回**：`content: [TextContent, ImageContent]`（至多 1 张图）：
   - 读盘或发起按需请求**之前**先检查索引声明的 `variant.bytes` 是否 ≤ `EF_ARTWORK_MAX_INLINE_BYTES`（默认 `3_670_016` = **3.5 MiB**，Base64 约 4.89 MB，低于 5 MB 网关红线）；超限时立刻拒绝内联并提示改用 `large` / `preview` 或使用本机 `endfield-mcp artwork export <artwork_id>` 导出（HTTP 部署严禁输出宿主机路径）。
   - 读盘后再校验实际字节数、PNG/WebP 魔数与 `mimeType` 一致；若介于 `716_800` B（700 KiB 警戒线）与 3.5 MiB 之间，正常返回并在 `TextContent` 中温和提示体积与 `large`/`preview` 选项。
   - **未来 2.0 兼容备注**：若未来引入 `output_format=json`，`list` 与 `get` 的伴随 `TextContent` 可序列化为 JSON 元数据，仍保持独立的 `ImageContent` 且不启用冲突的 `structuredContent`。

---

## 3. 跨快照两级绑定与现有文本工具联动

### 3.1 配对状态判定（零改动 `efdp-reading/v1`）

`ArtworkAccess` 初始化并获知当前已绑定的阅读库（来自 `ReadingAccess`）后，按以下规则确定跨快照配对状态 `pairingStatus`：

1. 读取当前图片清单 `readingPairing.matchedIndexGroups` 与 `readingPairing.indexDigests`。
2. 从当前阅读库读取 `provenance.indexes`（无论多代 store 模式还是 `EF_STORY_DB` 单库模式，该表均为 `efdp-reading/v1` 必填结构）：
   - 若图片清单声明的 `readingSnapshot` 与当前阅读库 `snapshot.id` 完全一致，**或** `matchedIndexGroups` 对应的全部 VFS 目录摘要与当前阅读库 `provenance.indexes` 逐项一致 → **`verified`**；
   - 若当前阅读库缺少上述对比组之一或运行在无文本快照状态 → **`unverified`**；
   - 若任一比对组的目录摘要与阅读库 `provenance.indexes` 不等 → **`conflict`**（明确表明文本与图片来自不同底层资源目录，存在同名换图风险）。

### 3.2 只读展示投影规则（严禁污染游标与缓存）

所有文本工具联动必须作为**分页与游标计算完成之后、最终序列化输出之前的只读展示投影**实现：

- 严禁修改缓存中的 `StoryRow`、`assembled.data`、行 JSON 长度分页预算（10,000 字符）或游标绑定摘要。
- 必须通过回归单测验证：同一查询在 `EF_ARTWORK_MODE=off`、未安装图片、安装不同图片代际三种状态下，纯文本正文、行数、分页边界与 `cursor` 逐字符一致。
- 仅在 `pairingStatus === "verified"` 时输出可直接调用的 `artwork_id` 提示；`unverified` 仅提示“图片与当前文本未核验同版，可用 `ef_artwork(action=\"list\")` 独立浏览”；`conflict` 禁止自动建立关联。
- 对附加提示设置独立预算上限（单次响应最多附注 10 条引用、增量 ≤ 1,500 字节），超出时截断提示并引导调 `ef_artwork(action="list")`，绝不挤压正文与续读参数。

### 3.3 三个文本工具的具体投影点

| 既有工具 | 实际返回形态与精准锚点 | 投影方式（仅 `verified` 附加精确 ID） |
| --- | --- | --- |
| `ef_character` | `section="basic"` 返回 JSON 文本（`ts/src/tools/storyTools.ts`） | **在既有 JSON 对象中追加可选字段** `artwork: { pairingStatus, count, queryHint, ids? }`，严禁在 JSON 字符串末尾拼接纯文本破坏解析 |
| `ef_story` | 单场景 SNS 行含 `at`（场景 ID 取外层 `target`）；任务与附录行含 `scene` + `at` + `mediaRefs` | 在渲染层（分页后）按 `(scene, at, refIndex, rawRef)` 反查索引；命中则在原 `[图片消息 <ref>]` 后紧跟提示或文末汇总表，未命中保持原占位 |
| `ef_document` | 必须同时覆盖 **`lore`**（文献）、**`scene`**（场景）、**`text`**（单键多语言）三条入口；14 语正文中的成对标签 `<image ...>...</image>` 均有效 | 仅匹配线性时间成对 `<image(?:\s[^<>]*)?>([^<>]+)</image>` 标签（**严禁匹配** `<image=...>` 类内嵌小图标标记或无成对标签的纯文本），按 `(textKey, rawTag)` / `(richContentId, rawTag)` 反查；在文末追加「关联插图」小节（不改写原正文） |

---

## 4. 本地存储、跨进程租约、事务提交与安全 GC

### 4.1 独立目录布局与类型隔离

默认根目录位于 `EF_ARTWORK_HOME`（未设置时取平台应用数据根目录下 `endfield-mcp/artwork/`——容器内为 `/data/endfield/artwork/`——与默认 `endfield-mcp/reading/` 同级，且独立于显式覆盖的 `EF_STORY_HOME`）。

**硬性防混用机制**：在文本快照目录与图片目录根部各自写入 `.store-kind`（内容固定为 `story` 或 `artwork`）。启动、同步、导入、清理前先解析 `realpath`，凡发现两目录相同、互为父子嵌套或 `.store-kind` 不匹配，立即硬失败拒绝任何写入或删除操作，防止两类清理器互相误删。

```text
<EF_ARTWORK_HOME>/
├── .store-kind                        # 固定文本 "artwork\n"
├── .lock                              # 单写者锁
├── state.json                         # 单一原子状态文件（current / previous / pin / synced 订阅）
├── leases/
│   └── <pid>-<bootId>-<rand>.json     # 持久化跨进程读租约（保护对应代际与同步对象集合）
├── generations/
│   └── <tag>--<gen12>-<8hex>/         # 每次提交使用不可变目录名（读取兼容 <tag>--<gen12>）
│       ├── artwork.manifest.json
│       ├── artwork.index.json
│       ├── artwork.coverage.json
│       └── synced.json                # 本代际经完整校验已落盘的 (group, variant) 清单
├── objects/                           # 全局内容寻址对象仓（跨代际、跨分组去重）
│   └── <sha256[0..2]>/
│       └── <sha256>.<webp|png>
├── cache/
│   └── ondemand-lru.json              # 阶段 B 可淘汰按需缓存记录（仅记录非受保护对象）
├── quarantine/                        # 待删除对象隔离区（供失败重试）
└── tmp/
    └── tx-<uuid>/                     # 每笔事务独立随机目录（禁止清空整个 tmp/）
```

### 4.2 跨进程读保护与提交协议

1. **读租约（对齐 `ts/src/reading/generation.ts` 机制）**：
   - 进程启动初始化 `ArtworkAccess` 时，先读取 `state.json` 确定目标代际，写入 `leases/<pid>-<bootId>-<rand>.json`（含 `generationDir`、`pid`、`processStartTime`、`bootId`、`createdAt`），随后**复查**目标代际目录与 `synced.json` 仍完整存在（防租约写入前瞬间被 `prune` 移走）；正常退出时删除租约。
2. **两阶段事务与最短持锁**：
   - 阶段 1（锁外）：在校验清单与索引后、检查本地 CAS 复用或预估磁盘空间**之前**，先在独立事务目录 `tmp/tx-<uuid>/` 中持久化写入 `tx-intent.json`（声明全部依赖对象键，避免并发 `prune` 在规划/下载期间回收可复用对象），再执行磁盘余量预检（待写/待修复对象 + 最大在途单片 + 128 MiB 余量）、分片整片校验与对象提取至 `tmp/tx-<uuid>/staged-objects/`（每个事务使用独立随机目录，绝不清扫其他事务的 `tmp/`）；
   - 阶段 2（持 `.lock`）：核对并发订阅合并结果（若并发写入新增了本次未拉取的分组或 `original` 档则安全中止并提示重试），将已校验的暂存对象经原子 `rename`（Windows 经 `fsRetry` 包装）迁入 `objects/`（同 `sha256` 有效对象跳过覆盖），发布不可变代际目录 `generations/<tag>--<gen12>-<8hex>/`，在切换前对全量必需 CAS 对象执行深度完整性校验（全量 SHA-256 与魔数），最后单一原子替换 `state.json`（`state.json.tmp` → `fsync` → `rename`）。
   - **保守锁接管**：不凭单纯时间窗接管仍可能存活的写者；仅当能可靠确认原属主进程已退出（PID 不存在或进程启动时间不匹配）或使用 OS 级独占锁时才回收陈旧锁，否则保守报告锁冲突，杜绝旧写者复活覆写新状态。
3. **三步安全 GC（`prune`）**：
   - 仅在单写锁内执行；
   - **构建保护集**：`current` 代际同步对象 ∪ `previous` 代际同步对象 ∪ 显式 `pin` 代际同步对象 ∪ 全部存活跨进程租约指向代际的同步对象 ∪ 正在进行事务的声明集合。任一活跃租约或状态文件读取异常时**立即中止删除**；
   - **隔离 → 复核 → 删除**：将保护集外的孤立对象先重命名移入 `quarantine/`，二次复查租约后删除；Windows 上遇瞬时锁失败的对象保留在 `quarantine/` 供下次 `prune` 重试。

### 4.3 磁盘与缓存分账预算

明确分开计算四类空间，避免 512 MiB 缓存上限误拒 700–900 MiB 的原图全量同步：

1. **受保护同步容量**：`current` 已同步 `(group, variant)` 占用的唯一对象总量（不受 `EF_ARTWORK_CACHE_MB` 限制）；
2. **回滚与租约额外容量**：`previous` / `pin` / 活跃租约独有的额外唯一对象；
3. **可淘汰缓存容量**：阶段 B 按需缓存与孤立对象，受 `EF_ARTWORK_CACHE_MB`（默认 `512` MiB）约束；
4. **同步在途峰值**：分片串行下载释放时为 `待增或待修复唯一对象 + 待下最大单片 + 128 MiB 余量`；并发下载时须计入全部同时在途分片总字节。

---

## 5. 环境变量与 CLI 契约

### 5.1 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EF_ARTWORK_MODE` | `off` | `off`（图片模块禁用）/ `sync`（仅本地已同步或导入资产）/ `ondemand`（阶段 B 独立验收后开放） |
| `EF_ARTWORK_HOME` | `<应用数据根>/endfield-mcp/artwork` | 图片资产根目录（容器内为 `/data/endfield/artwork`，与默认 `reading` 同级且独立于显式 `EF_STORY_HOME`；硬拒与 `EF_STORY_HOME` 同目录或嵌套） |
| `EF_ARTWORK_GROUPS` | `character,sns,reading` | 首次同步默认订阅分组 |
| `EF_ARTWORK_ORIGINAL` | `0` | 设为 `1` 时允许同步与读取 `original` 无损 PNG 档 |
| `EF_ARTWORK_CACHE_MB` | `512` | 仅约束阶段 B 可淘汰缓存与孤立对象预算（MiB），不限制显式 `sync` |
| `EF_ARTWORK_MAX_INLINE_BYTES` | `3670016` | MCP `ImageContent` 单图原始字节硬上限（默认 3.5 MiB） |
| `EF_ARTWORK_MAX_ORIGINAL_BYTES` | `3500000` | `original` 无损 PNG 内联原始字节上限（实际生效上限取与 `EF_ARTWORK_MAX_INLINE_BYTES` 的较小值） |
| `EF_ARTWORK_PIN` | （空） | 进程级环境变量锁定（优先级高于 `state.json` 持久 pin） |

### 5.2 CLI 子命令（`endfield-mcp artwork`）

- `endfield-mcp artwork status`：输出当前代际、配对状态、订阅分组与档位、四类分账空间占用、活跃租约数与 pin 状态。
- `endfield-mcp artwork sync [--groups g1,g2] [--replace-groups] [--original] [--pin <tag> | --unpin]`：
  - 同代际再次执行默认**增补**新分组或 `--original` 档位（不被“同版本跳过”拦截）；跨代际更新按持久化订阅列表同步；`--replace-groups` 显式收缩订阅范围；`--pin` 写入 `state.json` 持久化（环境变量 `EF_ARTWORK_PIN` 优先）。
- `endfield-mcp artwork import <本地目录> [--groups ...]`：按 `efdp-artwork/v1` 第 8.2 节零网络导入完整依赖分片（本地对象仓已通过完整校验的对象可免重提旧分片）。
- `endfield-mcp artwork rollback`：主动将 `current` 回退至 `previous`（校验完整后原子切换 `state.json`）。
- `endfield-mcp artwork export <artwork_id> --out <文件路径> [--variant original|large|preview]`：面向本机创作者的本地高保真原图导出命令（校验摘要后落盘）。
- `endfield-mcp artwork verify [--deep]`：核验清单、索引、跨文件不变量与对象存在性；`--deep` 全量重算 SHA-256 与魔数。
- `endfield-mcp artwork prune [--dry-run]`：按保护集与分账预算安全回收孤立对象与过期代际。

---

## 6. 验收与回归门禁升级清单

除完整执行 `efdp-artwork/v1` 第 9 节的多代与负例夹具矩阵外，引入第 9 个工具 `ef_artwork` 须同步更新并验证以下既有门禁：

- `ts/scripts/reading-accept.ts`、`ts/scripts/smoke-fixture.ts`、`ts/scripts/pack-check.ts`、`ts/scripts/smoke-http.ts`、`ts/scripts/smoke-stdio.ts`、`ts/tests/reading/tools.test.ts`：从固定 8 工具升级至 9 工具基线，同时保持既有 8 工具输入输出零回归；
- 独立验证 `EF_ARTWORK_MODE=off`、`sync`（未安装 / 同版 / 跨版 / 冲突）、`EF_STRUCTURED=0/1`、单库 `EF_STORY_DB` 模式与 Stateless HTTP 无快照 503 链路；
- 实机验证真实样本（含暗色/浅色透明立绘、SNS、阅读物）的 `tools/call` 传输与模型视觉识图，独立记录客户端 UI 展示与模型视觉识图两项结果（`0.6.0` 发版前已完成 Codex、Claude Code、Gemini 目视与 Streamable HTTP 实测；RikkaHub 与 Antigravity UI 渲染经维护者裁定于 `0.6.0` 部署后补录，见 [`STATUS.md`](../../STATUS.md)）；
- 阶段 B 按需 `206` 冷读在真实分发链路、重定向与并发缓存压力验收通过前保持关闭。
