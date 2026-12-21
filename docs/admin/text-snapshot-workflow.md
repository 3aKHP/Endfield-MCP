# 文本快照消费侧工作流

_本文记录 Endfield-MCP 侧的文本快照工作流：发布如何被发现与选择、信任边界在哪里、
安装校验什么、代际如何存储与切换，以及本仓发版与上游发布的关系。_

打包契约（`efdp-reading/v1`）由生产端仓库 [`3aKHP/endfield-data-pipeline`](https://github.com/3aKHP/endfield-data-pipeline)
维护，是唯一的契约事实源；本文只描述消费侧行为，字段级细节以生产端契约为准。
消费侧对契约的理解集中在 `ts/src/reading/contract.ts`（兼容性只由 schema、提取规则
与能力决定，从不比较生产者与消费者的版本号）。

## 1. 快照是什么

一个快照发布是三个固定文件名的资产，合称三件套：

| 文件 | 作用 |
| --- | --- |
| `endfield.sqlite.manifest.json` | 清单：上游版本、发布修订、输入指纹、提取规则、大小与摘要 |
| `endfield.sqlite.coverage.json` | 覆盖统计：各表行数与逐语言正文计数 |
| `endfield.sqlite.gz` | 压缩的只读 SQLite 查询库 |

当前消费侧支持的口径：schema `efdp-reading/v1`、提取规则 `rules=2`、地区 `CN`。

## 2. 发布如何被发现与选择

- **发布仓固定**：`3aKHP/endfield-data-pipeline`，写死在 `ts/src/reading/anchor.ts`，不可配置。
- **tag 语法**：`reading-<资源版本>-r<N>`，如 `reading-initial_12641590-7_main_12641590-7-r1`。
  资源版本形如 `initial_<编号>-<序号>_main_<编号>-<序号>`。`EF_STORY_PIN` 必须是这一形式，否则启动即报错。
- **排序只看数字**：资源版本里的数字逐段比较，再比较修订号（`r10` 高于 `r9`）。
  API 返回顺序、发布时间与 Latest 标志都不参与判断，旧资源版本补发新修订也不会顶掉更新的资源版本。
- **跳过并说明**：草稿、预发布与非 `reading-` 系列标签被跳过，原因逐条列出；资源版本里没有数字、无法排序的发布同样跳过。
- **只向前**：只有候选严格新于当前代际才安装；当前代际无法排序时绝不盲目替换。
- **锁定**：`EF_STORY_PIN=reading-…-r…` 时，首次安装装这个代际，更新停在它；`story import`
  导入与锁定不一致的包会被拒绝。

发现与选择的纯规则在 `ts/src/reading/discovery.ts`，编排（列出发布、下载、安装）在 `ts/src/reading/updater.ts`。

## 3. 信任边界

1. **首发锚点**。全新安装的第一份快照不参与发现：它固定为锚点里的发布仓、tag 与清单
   SHA-256（`anchor.ts`）。清单摘要又固定另两个文件，因此首装只依赖这个包和被锚定的发布。
   锚点未填充时自动首装保持关闭，服务会给出 `endfield-mcp story import <数据包目录>` 的指路。
2. **元数据来自发布仓 API**。`GITHUB_TOKEN` 只附加在 API 元数据请求上，绝不随资产下载发送；
   API 请求出现重定向视为异常并拒绝。
3. **字节由摘要决定**。清单最先到达并决定一切：首装以锚点摘要背书清单，更新以发布自身列表背书；
   清单与所选 Release 的 tag 不一致直接拒绝；清单再以长度与 SHA-256 背书覆盖统计与压缩包。
4. **下载有界**。只接受 HTTPS；重定向至多 3 跳且每跳都必须是 HTTPS；清单与覆盖统计上限 1 MiB、
   压缩包 1 GiB、解压后 4 GiB。超限即断，失败的下载不落盘。
5. **显式 pin 与本地受信任包**。`story import` 走操作者担保的目录，仍要完整通过第 4 节的全部校验。

## 4. 安装校验什么

`ts/src/reading/install.ts` 与 `verifyDatabase.ts` 在替换任何文件之前依次执行：

1. 清单逐字段校验（schema、规则、地区、版本、输入指纹、修订号、producer），并复核清单内
   `snapshot` 确为 `rules + region + inputs.selected` 的推导值；
2. 覆盖统计与清单逐字节逐字段一致；
3. 压缩包长度与清单一致，流式校验压缩与解压两侧的 SHA-256；
4. 库结构校验（契约第 9 节，细节以生产端契约为准）：`user_version`、`quick_check`、库内代际与
   来源指纹和清单一致、契约要求的表齐全且行数与覆盖统计一致、逐语言正文计数一致、必需资源存在
   且可解析，最后跑一组所有能力都依赖的抽样查询。

全部通过后库文件原子改名落位；任何一步失败都不动现役代际，并清理临时文件。

## 5. 代际如何存储与切换

store 目录（`EF_STORY_HOME` 可覆盖；默认在平台数据目录下的 `endfield-mcp/reading`，见 `ts/src/config.ts`）：

```
<home>/current                  # 指向当前代际的指针（纯文本，原子改名）
<home>/previous                 # 上一代，供回退
<home>/generations/<snapshot>/  # 一个代际一个目录，完整后即不再改动（损坏被重装替换除外）
<home>/staging/                 # 安装暂存区，对读者不可见
<home>/lock/                    # 单写者锁
```

- 读取无锁：进程启动时按 `current`（损坏则 `previous`，再不行取最新的完整代际）绑定**一个**代际，
  一直读到退出；绑定前每个候选都要通过 `quick_check` 结构完整性检查（当前规模约 0.6 秒，见第 4 节），
  身份完好但库体结构损坏的代际会像其他失败一样被跳过并告警；全部代际不可用时启动为 unavailable，
  并如实给出 `story verify` 与重装提示。之后安装的新代际只移动指针，重启后生效。
- 写侧（安装、清理）由单写者锁串行：锁目录创建后数毫秒内写入属主（pid 与随机令牌）；属主进程
  运行期间每 5 分钟改写锁内的 `beat` 文件刷新锁龄，因此 `story install --timeout` 允许的慢速
  安装不会因超时被接管。属主进程消亡、最近一次刷新（锁目录或 `beat`）距今超过 30 分钟（无心跳
  的滞留、挂死或重启前残留），或锁目录存在而属主信息超过 10 秒仍未落盘（中断残留），锁都会被
  原子接管。已失去锁的旧写者释放时只认自己的令牌，不会误删新持有者的锁。
- 重装同一代际（再次 `story import` 同一数据包目录，或锚点安装装回同一代际）时，先对现有副本
  执行与 `story verify` 相同的完整校验：通过则原样保留（报告的 `changed` 为 false）；损坏则记
  WARN 后以本次校验通过的副本整体替换；副本被进程占用而无法移开时安装失败，并提示停止服务后
  重试。
- 接管的残留边界：被接管的旧写者不会被取消，仍可能把自己的安装做完；但它释放时删不掉后继者的
  锁，指针写入始终是原子改名，最坏结果只是两个代际并存、留待下次安装清理，已安装的代际不受损。
- 磁盘预算：安装前检查剩余空间，需要「压缩包 + 解包库 + 64 MiB 余量」（`install.ts` 的
  `packageDiskBytes`），不足即拒绝、不落盘。当前候选包压缩包 132,517,924 B（约 126 MiB）、
  解包库 365,023,232 B（约 348 MiB）。store 长期保留 current 与 previous 两代（约 700 MiB），
  安装期间 staging 还要同时容纳压缩包与解包库（峰值约 474 MiB）——为一次更新预留约 1.2 GiB
  空间是稳妥口径。
- 回到上一代没有专门命令：把旧三件套目录用 `endfield-mcp story import <目录>` 重新导入即可
  （导入只受 `EF_STORY_PIN` 一致性约束，不受「只向前」规则限制）；或在更新前就设 `EF_STORY_PIN`
  停在旧代。清理永远保留当前、上一可用、锁定与在用四类代际，其余退役满 24 小时后在下一次
  安装或更新时删除——更新后磁盘占用不会立刻回落。
- 管理命令：`endfield-mcp story status | install | update | import <目录> | verify`，每条命令
  输出一份 JSON 到 stdout，诊断走 stderr。

## 6. 本仓发版流程（消费侧）

上游先行：本仓的发版对象是「已通过验收门禁的快照 + 对应的代码与文档」。顺序如下。

1. **上游发布与受纳**。生产端发布 `reading-<资源版本>-r<N>`；维护者取得三件套目录后跑验收门禁
   （见下）。首个发布被受纳时，把它的 tag 与清单 SHA-256 填入 `anchor.ts` 的首发锚点并提交——
   这是自动首装能工作的前提。两个字段都非空锚点才算就绪（`anchorReady()`）：`tag` 填发布 tag，
   `manifestSha256` 填清单文件的 64 位小写十六进制摘要。计算命令：Linux
   `sha256sum endfield.sqlite.manifest.json`；macOS `shasum -a 256 endfield.sqlite.manifest.json`；
   Windows PowerShell `(Get-FileHash endfield.sqlite.manifest.json -Algorithm SHA256).Hash.ToLower()`。
   锚点未填充时自动首装保持关闭，用户路径是 `story import`。
2. **版本提交**。按 `docs/dev/WORKFLOW.md` 的发布路径：`ts/package.json` 去掉 `-dev` 后缀，
   同步 `ts/CHANGELOG.md`、`STATUS.md`、`ROADMAP.md`；tag 必须与包版本逐字相等
   （`scripts/release-refs.ts` 是 CD 的 tag 闸门，`v0.5.0` 配 `0.5.0-dev.0` 会被拒绝）。
3. **验收门禁**（零网络，`cd ts` 下运行）：

   ```bash
   bun run accept:reading -- <三件套目录的绝对路径> [--baseline <path>] [--strict-baseline] [--approval <path>] [--write-baseline] [--no-baseline] [--fixture]
   ```

   它经正式安装器把包装入临时 store，遍历全部任务到末页，跑两道真实阅读题、全页时间线、全量分叉采集与各域代表性查询（并在默认纯文本模式下复核无 `structuredContent` 的翻页与分支调用），再与基线比较。比较是默认行为且不可静默失败：基线缺失、不可读或格式不对时，门禁在安装开始前以 `1` 退出；`--no-baseline` 是唯一跳过比较的方式。退出码：`0` 通过；`1` 检查或比较失败；`2` 用法错误。stdout 恰好一份 JSON 摘要（含 `baseline.strictBaseline`、`baselineSnapshot`、`baselineDatabaseSha256`、`baselineSha256` 与 `approvalSha256` 绑定摘要），进度全在 stderr。

   - **硬性失败（不可豁免）**：工具列表变更、目录范围消失或归零、语种消失、范围迁移、分层消失或审批记录与两代摘要不匹配；
   - **可复核退化（默认阻塞，需显式审批放行）**：任何计数下降、邀约通讯/主线来源/场景/分支选项移除、主线任务或场景顺序变化、逐语种非空数下降或空白数上升；只能经 `--approval <path>` 传入严格绑定双代 `snapshot` 与双代 `database.sha256` 且不含通配符的 `efdp-reading-approval/1` 文件逐条放行；
   - **纯新增、页数变化与仅 gzip 变化**记入 `notes`，不阻塞。
   - `--strict-baseline` 额外要求基线带有合法 64-hex `package.snapshot`、`package.database.sha256`、完整 `keySets` 与逐语种 `words` 计数。
   - `EF_BIN` 可指定被测可执行文件；默认跑源码入口（无需构建），验收打包产物时把它指向安装后的 `endfield-mcp` bin。
4. **基线与跨代演进**。`ts/tests/reading/baseline.json` 与 `baseline-fixture.json` 只含计数、标识与三件摘要，供本地离线对照与单测使用。上游 CI 跨代发版（`r1 → r2 → r3`）在 `gate` 阶段实时下载上一代已发布三件套，用同一受审 `EndField-MCP` 提交运行 `--write-baseline --baseline <临时路径>` 生成当轮基线，再以 `--strict-baseline`（及可选 `--approval`）门禁新候选，无需在每次数据更新时跨仓锁步提交 `baseline.json`。更新本地随仓基线时，须先确保门禁零失败，再用 `--write-baseline` 重建并以 `--strict-baseline` 复跑确认 `exit 0`。
5. **打 tag 发版**。`v*` tag 推送触发 CD：verify（tag 闸门 + typecheck/test + 打包检查）→
   `publish-npm.ts`（OIDC Trusted Publishing，重跑安全）→ GitHub Release 附上同一个经检查的
   tarball。CI 永不 publish。

### 验证状态（如实记录）

- 首个正式发布 `reading-initial_12641590-7_main_12641590-7-r1` 已受纳，首发锚点 `ts/src/reading/anchor.ts` 已填入其 tag 与清单 SHA-256（`0630a84a…f7ffd9aeec91`）。
- 门禁（含 `--strict-baseline` 与默认纯文本模式复核）、打包检查及真实 `v0.5.0`–`v0.5.2` tag 推送后的完整 CD 链路（npm OIDC publish + GitHub Release）均已实测通过；`story update` 与首装后切代已在首个真实发布上人工跑通，按小时周期性后台触发仍待长期运行部署进一步观察。
