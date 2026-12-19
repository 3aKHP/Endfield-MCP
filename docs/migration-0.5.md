# 从 0.4.x 迁移到 0.5.0

`0.5.0` 是一次破坏性变更（pre-1.0）：游戏文本不再来自镜像同步与内置兜底数据，改为安装**本地文本快照**（`efdp-reading/v1`）；工具面从 19 个收敛为 8 个。Wiki 两个工具重命名后能力保留。本文列出旧工具的去向、调用方需要适应的行为变化，以及不再提供的能力。快照的发现、信任边界与安装校验见[文本快照工作流](admin/text-snapshot-workflow.md)。

## 升级步骤

1. `npm install -g endfield-mcp`（仍要求 [Bun](https://bun.sh) >= 1.2）。
2. 首次启动会自动安装首份快照（解包后约 350 MB，装好的快照下次启动生效）；想先装好再启动客户端，运行 `endfield-mcp story install`。离线环境用 `endfield-mcp story import <数据包目录>` 导入三件套。
3. （可选）用 `EF_STORY_PIN=reading-<资源版本>-r<修订>` 锁定代际；设置后首次安装装它，定时后台检查整体停用（代际变更只经 `endfield-mcp story install` / `story update`），导入其他标签会被拒绝。
4. 按下表更新客户端里的工具清单与调用参数。

## 工具映射（19 → 8）

| 0.4.x 工具 | 0.5.0 工具 | 说明 |
| --- | --- | --- |
| `ef_search_wiki(query, limit?)` | `ef_wiki_search` | 参数变为 `query`、`mode`（`text`/`title`）、`limit`、`filter_technical` |
| `ef_read_wiki_page(page_title, section_index?)` | `ef_wiki_page(action=read)` | 章节编号来自 `action=sections` |
| `ef_list_wiki_sections(page_title)` | `ef_wiki_page(action=sections)` | |
| `ef_get_wiki_categories(page_title)` | `ef_wiki_page(action=categories)` | |
| `ef_get_wiki_links(page_title, direction?, limit?)` | `ef_wiki_page(action=links)` | `direction`（`outbound`/`inbound`）与 `limit` 保留 |
| `ef_get_wiki_template(page_title)` | `ef_wiki_page(action=template)` | |
| `ef_list_characters(lang?)` | `ef_catalog(scope=character)` | 不带 `query` 列出全部干员 |
| `ef_search_characters(pattern, max_results?, lang?)` | `ef_catalog(scope=character, query=…)` | 改为不区分大小写的子串匹配，**不再支持正则**；分页用 `offset` |
| `ef_get_character_basic_info(id_or_name, lang?)` | `ef_character(section=basic)` | 干员按名字或 ID 定位；另有新增的 `section=stories`（相关任务） |
| `ef_get_character_archives(id_or_name, lang?)` | `ef_character(section=archives)` | |
| `ef_get_character_voices(id_or_name, lang?)` | `ef_character(section=voices)` | |
| `ef_list_story_chapters()` | `ef_catalog(scope=mission)` | 直接列出任务（ID、标题、类型、关联干员）；按前缀分组的章节显示名不再提供 |
| `ef_list_stories(chapter_id)` | `ef_timeline`（`target=任务`，`section=primary`）或 `ef_catalog(scope=mission, query=<任务前缀>)` | `primary` 各步骤的 `scenes` 带场景 ID 与打开方式 |
| `ef_read_story(conv_key, include_narration?)` | `ef_story(kind=scene)` 读完整演出；`ef_document(kind=scene)` 读场景的原始记录 | `include_narration=false` 无对应，见下文 |
| `ef_search_stories(pattern, max_results?)` | `ef_search(mode=literal 或 regex)` | `scope` 可缩小资料域，`speaker` 可按说话人过滤；检索范围是全部游戏文本而不仅是剧情 |
| `ef_list_lore_categories()` | `ef_catalog(scope=lore)` | 用 `parent` 逐级下钻到文档 |
| `ef_search_lore(pattern, max_results?)` | `ef_search`（`scope=table` 或 `all`） | 命中 `origins` 里的 `open` 直接打开文献（`ef_document kind=lore`） |
| `ef_read_lore_document(doc_id)` | `ef_document(kind=lore)` | |
| `ef_get_wiki_entry(entry_id)` | `ef_document(kind=wiki)` | |

`ef_story` 的定位能力比旧的剧情工具宽：`kind` 支持 `main`（版本号）、`invitation`（干员名）、`mission`（任务名或 ID）、`chat`（通讯 ID）、`scene`（对话 ID），配合 `guide`（导读）、`appendix`（其余分支文本）与 `choices`（分支路径）连续阅读。

## 行为变化

1. **未解析的目标返回候选而不是报错。** `ef_story`/`ef_timeline` 遇到未知的主线版本（如 `1.2`）或未找到的任务名时，不再返回错误，而是返回结构化候选（`candidates`）与选择指引，从中选一个按其 `open` 调用。未知干员、非法参数组合（如 mission 范围上用 `parent`、`picks` 与 `via` 混用、越界的 pick）仍然拒绝。
2. **续读游标绑定数据代际。** 游标格式为 `<代际 12 位>.<行程摘要 24 位>.<页位置>`；代际、任务或阅读路径改变后，旧游标会被拒绝。被拒绝的回答附带从首页重新开始的完整调用参数（去掉游标、保留其余参数），照做即可在新代际上重新开始。
3. **未映射来源的计数口径变宽。** 同一份数据上，报告里的 `unmapped` 计数从 139 升到 197：0.5.0 把对话图场景中所有未被阅读路径到达的 `dlg`/`option` 来源记录都计入，而旧实现只计其中一部分。这是报告口径变化（更完整），阅读输出本身不变。
4. **`/health` 在没有可用快照时返回 503**（绑定后 200，附代际标识）。用 `/health` 做存活探测的部署需要相应调整；stdio 模式不受影响，本地工具会返回中文原因与重试命令。
5. **三个设置退役**：`EF_DATA_PATH`、`GITHUB_MIRRORS`、`EF_MEMORY_BUDGET_MB` 不再被读取；仍被设置时启动会在 stderr 输出 WARN 提醒。直接指定数据库改用 `EF_STORY_DB`，store 目录改用 `EF_STORY_HOME`。`EF_PERF_LOG` 保留，但不再输出缓存摘要（缓存统计随旧数据系统删除）。
6. **Wiki 默认 User-Agent 改为描述性 bot UA**：`endfield-mcp/<版本> (+https://github.com/3aKHP/EndField-MCP)`。2026-12 实测，浏览器风格的 UA 在 `endfield.wiki.gg` 的所有 `api.php` action 上会被 WAF 以 403 JS 质询拦截；显式配置了浏览器风格 `EF_WIKI_UA` 的部署应改回默认或换用描述性 UA。`EF_WIKI_REFERER` 仍发送，当前实测无影响。

## 不再有对应能力

以下 0.4.x 能力在 0.5.0 中没有等价物，调用方需要改变预期：

- **`ef_read_story` 的 `include_narration=false`**（只保留台词、跳过场景描写）：`ef_story kind=scene` 总是返回完整对话渲染，没有跳过旁白的参数。
- **按前缀分组的章节显示名**：`ef_catalog(scope=mission)` 直接列出任务，不再提供旧版章节列表的显示名分组。
- **角色字段的正则搜索**：`ef_catalog(scope=character, query=…)` 是子串匹配。
- **镜像级联与内置兜底数据**：`GITHUB_MIRRORS` 与随包分发的数据已随旧数据系统删除。快照只来自固定发布仓，下载有界且逐字节校验；离线部署用 `story import`。
