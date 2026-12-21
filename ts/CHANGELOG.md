# Changelog

All notable changes to Endfield-MCP (TypeScript implementation) are recorded
here. Format follows [Keep a Changelog](https://keepachangelog.com/),
versioning follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.0] — 2026-12-22 — Artwork Stage A (`efdp-artwork/v1`), `ef_artwork` tool, and reading hardening

### Added

- **Artwork Stage A (`efdp-artwork/v1`) contract, local store, anchor, CLI, and `ef_artwork` tool.** Adds read-only contract/manifest/index/strict non-ZIP64 `STORE` ZIP verification (including `readingPairing` schema/rules validation and full 5-group pairing checks), first-release anchor (`ts/src/artwork/anchor.ts`, pinned to verified `artwork-initial_12641590-7_main_12641590-7-r1` manifest SHA-256 `5e06fb12…`, enforced in `artwork sync` and reported in `artwork status`), content-addressed local store (`EF_ARTWORK_HOME`) with `.store-kind` isolation from `story` stores, immutable `<tag>--<gen12>-<8hex>` generation directories, conservative single-writer locking, cross-process generation read leases, safe quarantine-and-recheck GC (`prune`), early durable `tx-intent.json` protection with deep pre-promotion CAS verification, 128 MiB disk-headroom pre-checks, safe concurrent subscription reconciliation, single-lease `export` (protecting `EF_STORY_DB` and SQLite sidecars), `endfield-mcp artwork <status|sync|import|rollback|verify|prune|export>` CLI subcommands, the ninth MCP tool `ef_artwork` (`list` / `get`, default WebP `preview`/`large` and optional PNG `original` with `EF_ARTWORK_MAX_INLINE_BYTES` / `EF_ARTWORK_MAX_ORIGINAL_BYTES` bounds, symlink-checked bounded CAS reads, and no `outputSchema`/`structuredContent`), ADR-0006 (`Accepted`), `docs/admin/artwork-workflow.md`, updated `README.md`/`STATUS.md`/`ROADMAP.md` 9-tool documentation, and mirrored 3-generation synthetic fixtures (`g1` / `g2` / `g3`).
- **Read-only artwork ID projections on text tools.** When `EF_ARTWORK_MODE=sync` with an active artwork generation, `ef_character` (`basic`), `ef_story` (all page kinds including `main` / `invitation` / `mission` / `chat` / `scene`), and `ef_document` (`lore` / `scene` / `text`, scoped by `contentId`/`textKey` and paired `<image ...>...</image>` tags with strict linear-time matching) attach exact 1,500-byte full-JSON-delta bounded read-only artwork ID projections and pairing status without mutating cursors or embedding binary image payloads.

### Changed

- **9-tool surface, `story` store isolation, and gate baselines.** Registers `ef_artwork` unconditionally (default `EF_ARTWORK_MODE=off`, returning guidance until enabled; Stage B `ondemand` remains gated off), adds `EF_ARTWORK_*` configuration variables (including `EF_ARTWORK_MAX_ORIGINAL_BYTES` and startup config-error isolation so invalid `EF_ARTWORK_*` settings degrade artwork safely without disrupting text tools), always verifies distinct `EF_STORY_HOME` / `EF_ARTWORK_HOME` paths before starting `story` (even when `EF_ARTWORK_MODE=off` or artwork config is invalid), enforces effective `EF_ARTWORK_PIN` generation binding across runtime and `artwork status`, `syncedScopeKeys` readiness checks, and strict HTTP host-path error redaction (covering `UnavailableError`, Windows/Unix/UNC/non-ASCII/spaced paths), writes/checks `.store-kind` (`story`) with backward compatibility for legacy stores, and updates `accept:reading`, `smoke-fixture.ts`, `pack-check.ts`, `smoke-stdio.ts`, `smoke-http.ts`, and reading baselines (`baseline.json`, `baseline-fixture.json`) from 8 to 9 tools.

### Fixed

- **Runtime query guards & tool openers.** Checks snapshot availability before reading character metadata in `ef_character` (returns graceful `UnavailableError`), adds required `section: "basic"` to `ef_catalog(scope="character")` openers, preserves `lang` on `ef_document(kind="text")` continuations, rejects blank `parent`/`query` arguments and non-zero offsets on empty scenes, deduplicates invitation actor discovery hits, prioritizes verified invitation scopes, and fixes the stale `search_mode` hint in `endfieldWiki`.
- **Lease lifecycle & atomic generation promotion.** Records Linux `/proc/<pid>/stat` start time on generation leases to prevent recycled PIDs (e.g. PID 1 after container restart) from blocking retired generation cleanup, releases leases gracefully on `SIGTERM`/`SIGINT`, stages complete generation directories before atomic rename into `generations/`, skips `meta.json` symlink probing on stray non-directory entries inside `generations/`, retries repair renames on Windows locks, checks disk space prior to downloading gzip archives, and separates corrupt gzip errors (`Z_*`) from disk-full diagnostics.
- **Contract, config, and worker hardening.** Enforces canonical `reading-<res>-r<N>` syntax in `parseReadingTag` and `EF_STORY_PIN`, validates `PORT` range, aligns manifest/coverage validation (`inputs.indexes`, `producer.commit`, `coverage.levels`), forwards `AbortSignal` into release discovery, skips regex offsets inside the worker thread, and reports unavailability reasons on `story update`.
- **Cross-generation acceptance gate completeness (`accept:reading`).** Records all forked dialogue and chat scenes deterministically without early truncation, walks full `ef_timeline` pages and records full `.total` counts for timeline/character sections, requires `baselineDatabaseSha256` on `efdp-reading-approval/1` waivers, and emits `strictBaseline`, `baselineDatabaseSha256`, `baselineSha256`, and `approvalSha256` cryptographic bindings in the JSON report.
- **Cross-platform scripts & CD release notes.** Marks `scripts/check-runtime.sh` executable, passes `--timeout 60000` in `scripts/check-runtime.ps1` with clean missing-Bun exits on both scripts, and corrects `.github/workflows/cd.yml` release install instructions to reflect Bun `>= 1.2` and default `stdio` transport.

## [0.5.2] — 2026-12-19 — Strict acceptance baseline keySets and blanked-text detection

### Fixed

- **Blanked text body detection in `accept:reading`.** Records per-language
  `words` completeness counts (`total`, `nonEmpty`, `blank`, no text bodies)
  from the verified SQLite snapshot using the shared blank-character set
  (` \t\r\n\v\f\u00a0\u3000`). `compareBaseline` fails when a language
  disappears, `total` or `nonEmpty` drops, `blank` increases (including when a
  blanked line is offset by an added non-empty line), or required `words` /
  `keySets` sub-fields are missing.
- **Strict baseline enforcement and `r1` baseline completion.**
  `--strict-baseline` now requires complete `keySets` (`mainScenes`,
  `mainSources`, `branches`) and valid per-language `words` integrity counts
  (`nonEmpty + blank === total`) in addition to a valid 64-hex
  `package.snapshot`. Regenerated `tests/reading/baseline.json` (r1) and
  `tests/reading/baseline-fixture.json` to include `keySets` and `words`; all
  previously committed fields in `baseline.json` are unchanged.
- **Local `Set` tracking in `collectKeySets`.** Uses local `Set` instances for
  O(N) deduplication while preserving insertion order.

## [0.5.1] — 2026-12-19 — Default text continuation and cross-generation gate hardening

### Fixed

- **Default text-mode scene continuation and branching.** `renderScene` now
  renders computed page metadata, status (`fork`, `choose`, `cycle`,
  `no-entry`, `missing`, `leaf`, `end`, `records`), active path (`via` /
  `picks`), preferred entry alternatives, missing resource gaps, image
  placeholders alongside caption text, and directly callable `ef_story` JSON
  actions for paging and branch selection without requiring `EF_STRUCTURED=1`.
  Future branch choices are withheld on non-final pages; dialogue-tree forks
  explicitly state that option-to-successor mappings are not recorded in the
  graph, while chat choices show exact 1-based option mappings. Large forks and
  deep paths emit a shared prefix and template to keep responses bounded.
- **Mission paging Markdown action.** `renderStory` appends the exact
  `continue` JSON call beneath `续读 cursor = ...` when another page follows.
- **Snapshot-scoped real integration test baselines.**
  `tests/reading/data/reader.integration.test.ts` keys approved counts by full
  64-hex snapshot ID (separating the historical sample from `reading-…-r1`) and
  always runs semantic assertions; unknown snapshots report pending differences
  instead of silently adopting `r1` counts.

### Changed

- **Cross-generation regression blocking in `accept:reading`.**
  `compareBaseline` treats any count drop, removed invitation chat, changed
  main mission order, or (when `keySets` is present) removed source/branch or
  swapped scene order as a reviewable failure exiting non-zero. Hard structural
  failures (tool list change, missing/empty catalog scope, scope move, missing
  layering) can never be waived. Adds `--approval <path>` for exact,
  non-wildcard `efdp-reading-approval/1` waivers bound to both snapshot IDs and
  the candidate database SHA-256, `--strict-baseline`, and package/baseline
  digests in the JSON report. Pure growth, paging shifts, and gzip-only changes
  remain non-blocking notes.
- **Default text-mode checks in `accept:reading`.** After the structured sweep,
  the gate starts a default-mode client (no `EF_STRUCTURED`) to confirm
  `structuredContent` is absent and that story continuation, timeline opening,
  paged scenes, and forked branches work purely from Markdown text.

### Added

- `tests/reading/scene-text-navigation.test.ts`: black-box stdio and stateless
  HTTP tests covering 33-row paging, 4-branch dialogue forks, empty and nested
  forks, non-CN language preservation, long chat auto-followed picks, media
  placeholders, missing scenes, bad-cursor restart payloads, structured parity,
  and optional real-snapshot spot checks via `EF_STORY_DB`.
- Expanded `tests/reading/acceptCompare.test.ts` covering halved counts,
  removed sources/branches/swapped scenes despite total growth, paging/gzip
  controls, search/domain drops, and generation-bound approval validation.

## [0.5.0] — 2026-12-19 — Text snapshots and the eight-tool surface

### Breaking changes

- **The 19 `ef_*` tools are replaced by 8 task-oriented tools:** `ef_search`,
  `ef_catalog`, `ef_story`, `ef_timeline`, `ef_character`, `ef_document`,
  `ef_wiki_search`, `ef_wiki_page`. Old tool names, parameters, return shapes
  and cursors are not kept as aliases. The per-tool mapping is listed in the
  migration table in `docs/migration-0.5.md` (linked from `README.md`); the
  tool-surface rationale and the recorded `tools/list` size (10,641 bytes)
  are in `docs/dev/adr/ADR-0004-tool-surface.md`.
- **Game text now comes from an installed text snapshot, not synced bundles.**
  The mirror-synced zip assets (`endfield-tables.zip`, `endfield-story-CN.zip`,
  `endfield-worldview.zip`), their GitHub sync with the `GITHUB_MIRRORS`
  cascade, and the npm bundled fallback are removed. Text is read from a
  verified, read-only SQLite snapshot (`efdp-reading/v1`) installed from the
  `reading-<resource version>-r<N>` releases of `3aKHP/endfield-data-pipeline`,
  or imported from a trusted three-file package with
  `endfield-mcp story import <dir>`. The consumer workflow — release
  discovery, trust boundary, installation checks, generation switching — is
  described in `docs/admin/text-snapshot-workflow.md`.
- **The npm package no longer bundles game data.** Local tools answer offline
  once a snapshot is installed; with none installed the server starts as
  `unavailable` until `endfield-mcp story install` or `story import` succeeds.

### Added

- **Text snapshot store.** Each installed snapshot is a generation kept beside
  the previous one; the switch is an atomic pointer move, so a failed or
  interrupted install never touches the generation in use. The generation a
  process starts on is integrity-checked (`quick_check`, ~0.6 s on the current
  365 MB snapshot) and a damaged one is skipped in favor of the previous one.
  Writes are serialized by a single-writer lock with stale-lock takeover: the
  holder refreshes the lock with a heartbeat every 5 minutes, and a lock that
  nothing has refreshed for 30 minutes is taken over; a lock left without an
  owner record is taken over after a 10 s grace, the owner record carries a
  random token, and a writer whose lock was taken over cannot delete the new
  holder's lock. Retired generations are pruned automatically after an
  install or update — a retired generation is deleted only once it has been
  out of use for a day, at the first install or update after that — keeping
  the current, the previous usable, the pinned and the in-use generations.
- **`endfield-mcp story` commands.** `status`, `install`, `update`,
  `import <dir>` and `verify` install, inspect and re-verify snapshots; each
  prints one JSON report to stdout, diagnostics go to stderr, and the server
  is never started by them.
- **Verified installation.** Before a snapshot becomes visible its manifest,
  coverage statistics, archive and database are checked against the
  `efdp-reading/v1` contract: sizes and SHA-256 digests, structure, identity,
  row counts, languages, required resources and representative queries. A
  package with any counted table at 0 rows, or without the contract's indexes,
  is refused. Any failure leaves the installed generation untouched and cleans
  the staging area.
- **Release discovery.** Updates are selected from the pinned repository's
  `reading-<resource version>-r<N>` series by resource version and numeric
  revision only — never by publish time or the Latest flag, and only forward.
  `EF_STORY_PIN` stays on one generation: imports of any other tag are
  refused, updates stop at the pinned tag, the scheduled background check is
  skipped entirely under a pin (the pin is applied by `story install` and
  `story update`), and pruning never drops the pinned generation.
- **New settings.** `EF_STORY_DB` (read one database as-is; its tables and
  contract indexes are checked before use, and it is never installed into),
  `EF_STORY_HOME` (relocate the store), `EF_STORY_AUTO_INSTALL=0`
  (disable the bounded first install), `EF_STORY_UPDATE_HOURS` (period of the
  background check, `0` switches it off, capped at 596), `EF_STORY_PIN`
  (release tag to stay on).
- **Offline acceptance gate** (`cd ts && bun run accept:reading -- <package
  dir>`): installs a candidate through the real installer into a temporary
  store, walks every mission to its last page, runs two real reading questions
  and per-domain representative queries, then compares counts, identifiers and
  digests against the committed baseline (`ts/tests/reading/baseline.json`).
  Zero network; exit codes 0 (pass) / 1 (check or comparison failure) / 2
  (usage). The comparison always runs unless `--no-baseline` is given — and
  that flag is the only way to skip it: a missing, unreadable or malformed
  baseline fails the gate with exit 1 before anything is installed.

### Changed

- **Extraction rules 2.** The consumer now supports snapshot packages built
  with `rules=2`; `rules=1` packages no longer install.
- **Wiki User-Agent.** endfield.wiki.gg's WAF now answers browser-style
  User-Agents with an HTTP 403 JS challenge on every `api.php` action
  (verified 2026-12). The default is now the descriptive bot UA
  `endfield-mcp/<version> (+<project URL>)` (version from `package.json`),
  overridable with `EF_WIKI_UA`; the Referer is still sent but makes no
  measurable difference.
- **`/health` returns 503 while no usable snapshot is bound** (200 once one
  is). HTTP deployments that monitor `/health` should expect this during
  first setup.
- **Reading answers are served through per-reader caches** (the archive actor
  list, character profiles, the reading digest and the timeline assembly),
  and the per-language text index is an LRU capped at two languages
  (~15–20 MB each), so reading many languages no longer grows memory without
  bound.
- **The release pipeline publishes exactly the checked tarball.**
  `scripts/pack-check.ts` rebuilds `dist/` from empty, `npm pack`s once,
  asserts the content list, exec bit and shebang, installs the tarball into a
  clean prefix and exercises the installed binary (fixture import, stdio
  handshake with all eight tools, smoke-http). CI runs that check on every
  push to `main`/`dev` and on pull requests targeting them (new Linux
  `package` job); on `v*` tag pushes CD runs
  it behind a tag/version gate (`scripts/release-refs.ts`: strict SemVer, tag
  must equal `ts/package.json` verbatim) and then publishes that one file via
  OIDC Trusted Publishing and attaches it to the GitHub Release. Manual
  `workflow_dispatch` publishing and the bundled-data build steps are gone;
  `prepublishOnly` now refuses `npm publish` from the package directory.

### Removed

- **Settings:** `EF_DATA_PATH`, `GITHUB_MIRRORS` and `EF_MEMORY_BUDGET_MB` are
  no longer read; startup warns about any of them still set. `EF_PERF_LOG`
  still works but no longer emits cache summaries — the cache-budget system
  they belonged to was part of the removed data layer.
- **The sync/bundled data layer:** the startup sync orchestration, dataset
  specs, zip/JSON stores and bundled-fallback wiring, plus the mirror
  packaging scripts (`build-mirror-zip.ts`, `build-story-zip.ts`,
  `fetch-bundled-data.ts`) and the memory-budget tooling (`cacheStats.ts`,
  `cacheBudget.ts`, `bench-memory.ts`).

### Fixed

- **Wiki access after the WAF change.** The previous default User-Agent
  (browser-style) started receiving HTTP 403 challenges on every `api.php`
  action (observed against 0.4.x in 2026-12); the descriptive bot UA restores
  access — verified live with `ef_wiki_search` (3,679 hits) and all five
  `ef_wiki_page` actions.
- **Hardening found by a fault-injection rehearsal** (10 injected scenarios
  during 0.5.0 development, both fixed before release): a corrupted installed
  generation is no longer served as healthy (startup `quick_check`, fallback
  to the previous generation), and an ownerless stale lock no longer blocks
  every install for the full 30-minute stale window (short-grace takeover).
- **Readable failures on broken transfers and hostile pages.** An interrupted
  download and a full disk now answer with a Chinese message that states the
  installed snapshots are untouched; the release listing body is read with a
  16 MiB cap and a non-JSON answer is reported as a readable Chinese error
  instead of a raw `SyntaxError`; a challenge page served as HTTP 200
  produces the same readable error; and the structural errors inside the
  dialogue graph and level scripts are Chinese now.
- **The first install reports its real outcome.** An install that fails
  within the startup wait budget (refused connection, HTTP 404) is reported
  as failed with its reason and a retry command that can succeed
  (`endfield-mcp story install`; a build whose anchor is empty names
  `story import <package dir>` instead), instead of being announced as an
  install "running in the background".
- **`story install` repairs a store with no usable generation.** When every
  installed generation fails the startup integrity check, the explicit
  command goes on to the anchored install instead of repeating the same
  unavailable hint forever; server startup keeps reporting and never
  re-downloads on its own. The damaged generation stays as `previous` until
  the next pointer move retires it and the prune drops it.
- **A repeated install or import of an already-installed snapshot verifies
  the installed copy first.** A healthy generation is left untouched
  (`changed: false`); a damaged one is replaced by the freshly verified copy,
  with a WARN on stderr saying so.
- **The integrity failure reason stays readable on heavy damage.** When
  `pragma quick_check` reports page damage across many rows, the reason
  carries the first rows plus a total instead of quoting every row.
- **Windows installs failed on file locks.** On Windows a file or directory
  cannot be renamed or removed while any handle to it is open — a virus
  scanner examining a file that was just written and closed, or a close that
  is still pending — and the store's renames and removals hit this on every
  install. On Windows only, those operations (installer, store writer and
  single-writer lock) are now retried while the error is `EBUSY`, `EPERM` or
  `ENOTEMPTY`, with a short backoff: up to 10 s for small files and up to
  60 s for the paths that hold a whole library and its staging area; when
  the retries run out the original error surfaces. Other platforms run each
  operation once and throw at once, unchanged.

### Known issues

- The startup integrity check is `pragma quick_check`, a structural check
  (~0.6 s on the current 365 MB snapshot): byte changes inside a page's
  payload are not detected at startup. The only per-byte check is the
  manifest's SHA-256, computed at download and install time, not at startup.
- The path of the background update (discovery → download → install →
  pointer move) ran against the first real release by hand, through
  `story update` and through the first check of a running server; a periodic
  check has not yet fired in a long-running deployment. The CD chain (real
  tag push → npm → GitHub Release) can only be verified by the first actual
  tag.
- Windows is covered by CI (typecheck / test / build on `windows-latest`,
  green) but has not been verified by hand on a desktop Windows machine, and
  a virus scanner there can hold a freshly written library for seconds, which
  the installer waits out.
- Reading-level limits carried over from the experiment: dialog graphs without
  any edge cannot be entered (3 of 3,243 graph rows on the accepted
  candidate), chat reading skips the option and end nodes' own text, and
  unresolved targets return structured candidates instead of errors. The full
  list is in `STATUS.md`.

## [0.4.1] — 2026-12-17 — Dependency updates, memory budget & governance alignment

### Added

- **Per-call memory & latency logging (`EF_PERF_LOG=1`).** Opt-in wrapper (`withPerfLog` / `withTrackedDataTool` in `ts/src/tools/toolRuntime.ts`) across all 19 `ef_*` tools; logs tool name, privacy-redacted argument summary (`pattern`/`query` reduced to character length), duration, `rss`/`heapUsed`/`external`/`arrayBuffers` deltas, and cache summary to `stderr` only.
- **Read-only cache observability (`ts/src/data/cacheStats.ts`).** Aggregates loaded state, entry counts, and invalidation reasons (`sync_update`, `memory_budget`, `manual`) across `texts`, `characters`, `story`, and `worldview` without triggering lazy loads.
- **Memory budget enforcement (`EF_MEMORY_BUDGET_MB`, default `384`, `0` disables).** `ts/src/data/cacheBudget.ts` evicts rebuildable caches in empirical savings order (non-default i18n languages → `storySearch` → `story` catalog/chapters → `worldview` derived caches) while keeping the default language and `CharacterTable` resident (Closes #23).
- **Memory benchmark script (`ts/scripts/bench-memory.ts`).** Measures `i18n/CN.json` `readJsonInt64Safe` vs plain `readJson`, cold/warm queries, and 8-way concurrent bursts with `--threshold-mb` regression gating.

### Changed

- **Eliminated redundant i18n parsing and Map duplication in `texts.ts`.** Switched `i18n/<LANG>.json` loading from `readJsonInt64Safe` + `Object.entries` + `Map` to plain `readJson` cached directly as a null-prototype object. In the 8-way concurrent cold-burst benchmark (`--sync-tmp`), steady `heapUsed` dropped from **312.5 MiB → 42.0 MiB (-86.6%)**, peak RSS from **763.9 MiB → 510.6 MiB (-253.3 MiB)**, and latency from **1,674.8 ms → 509.8 ms (-69.6%)**.
- **Upgraded core dependencies:** `@modelcontextprotocol/sdk` `^1.29.0` → `^1.32.2`, `adm-zip` `^0.5.16` → `^0.6.1`, `@types/adm-zip` `^0.5.7` → `^0.6.0` (kept `zod ^3.25.0` and `typescript 5.9.x`).
- **Governance & docs alignment:** Added `CLAUDE.md`, `docs/dev/DOCUMENTING.md`, and `docs/dev/adr/README.md`; upgraded `AGENTS.md`, `docs/dev/WORKFLOW.md`, `STATUS.md`, and `README.md` (19 tools across 4 domains).

## [0.4.0] — 2026-06-29 — Worldbuilding (PRTS archive & in-game wiki)

### Added

- **Worldbuilding domain — the in-game lore system.** Exposes the PRTS
  archive (documents/records/multimedia/investigations) and the in-game
  encyclopedia (wiki entries cross-linked to lore documents), previously
  completely inaccessible to creators. Four new `ef_*` tools (count 15 → 19):
  - `ef_list_lore_categories` — browse the PRTS archive + wiki category trees
  - `ef_search_lore` — regex search across all PRTS document bodies
  - `ef_read_lore_document` — read one document's full resolved body
  - `ef_get_wiki_entry` — read a wiki entry + follow its `prtsId` cross-link
- **New data layer** mirroring the story domain's barrel split
  (`worldviewCore`/`Categories`/`Documents`/`Search` + barrel facade). A
  **RichContent bridge** (local to `worldviewCore.ts`) resolves PRTS document
  bodies: `contentId` → `RichContentTable[contentId].contentList[]` → i18n.
  Kept local so `texts.ts` stays hash-only by design.
- **Wiki ↔ Prts cross-link navigation.** `WikiEntryData.prtsId` points into a
  `PrtsDocument`; `ef_get_wiki_entry` surfaces the associated lore document,
  and `ef_read_lore_document` reverse-lists wiki entries referencing it.
- **New mirror Release** `endfield-worldview.zip` (v0.4.0,
  `3aKHP/EndFieldGameData`) — 11 PRTS + 4 Wiki tables +
  `RichContentTable.json` (~126KB). i18n body text reuses the v0.2.0 tables
  bundle's `i18n/CN.json` (not re-bundled).

### Fixed

- **Bundled fallback now includes the worldview dataset.** `fetch-bundled-data.ts`
  previously pulled only tables + story; the worldview bundle was missing, so
  the npm package's offline fallback layer would have shipped without worldview
  data (every offline install would see worldview tools report "unavailable").
- **Wiki-entry cache invalidation.** `_wikiEntryData` (in `worldviewDocuments.ts`)
  was not cleared by `clearDocumentCaches()` — stale wiki entry data would
  persist after a sync refresh. Now reset alongside `_firstLvCategory`. (Found
  by khpilot bot + subagent CR, PR #19.)
- **`isEmptyLoc` numeric-id coercion.** The upstream "absent" marker
  `{id:0, text:""}` arrives with `id` as a number (≤2^53 ids aren't quoted by
  the int64-safe parser); a strict `=== "0"` comparison missed it, leaking the
  literal "0" as a wiki description. Now coerces via `String()`. (Found by
  subagent CR, PR #19.)

### Decisions

- **`listWikiGroups` casing** normalized to always return the canonical map
  key (case-insensitive scan), fixing inconsistent casing between branches.
- **Smoke test deferred** in the CD pipeline — the tool set is still shifting
  pre-1.0; revisit once stabilized.

## [0.3.4] — 2026-06-29 — Sync multi-asset fix

### Fixed

- **Release sync no longer assumes `/releases/latest` carries every asset.**
  `sync.ts:checkLatestRelease` used GitHub's `/releases/latest` endpoint,
  which returns the single newest Release for the whole repo and assumes it
  contains every asset. That assumption held while the mirror shipped one
  asset type per Release, but broke the moment `endfield-worldview.zip`
  (v0.4.0) became the newest Release: the tables and story syncs then went
  looking for their assets in the worldview Release, found none, and reported
  `no_data`. Any production restart after the v0.4.0 mirror release would
  have lost tables/story data on the next sync. Now lists the repo's releases
  (newest first) and picks the first Release that actually contains the
  requested `assetName` — robust to any multi-asset Release layout.

- **`checkLatestRelease` now distinguishes network failure from genuine
  absence.** It throws on network/API errors and returns `null` only when the
  API confirmed no scanned Release carries the asset. `syncRelease` uses this
  to gate the blind-download fallback: the `releases/latest/download/<asset>`
  shortcut now fires only when the API was unreachable (where it's our only
  bootstrap path through a mirror), never when the API confirmed the asset is
  absent (where it would 404 against the wrong release). The distinct error
  messages also make a misconfigured `assetName` diagnosable instead of
  masquerading as "Network unavailable". Addresses CR findings (subagent +
  khpilot bot, PR #18).

- **Defensive `per_page=30` guard.** If a full page of releases is scanned
  without a match, a warning is emitted so an asset on a later page (or a
  mirror that grew past 30 releases) doesn't fail silently as "not found".
  Forward-looking — the mirror currently ships 3 releases.

### Tests

- **`checkLatestRelease` now has unit coverage** (`tests/sync.test.ts`, 5
  tests, network-free via `globalThis.fetch` stubs). Locks in the multi-asset
  matching contract (returns the Release carrying the asset, not the newest;
  null on confirmed absence; throw on network failure) — exactly the
  regression that would have caught the original bug. Test count 157 → 162.

## [0.3.3] — 2026-06-29 — Server-version sync fix

### Fixed

- **Server version no longer drifts from `package.json`.** `server.ts` had a
  hand-maintained `SERVER_VERSION = "0.3.1"` string literal used for the
  startup log line and the MCP `initialize` handshake's `serverInfo.version`.
  It wasn't bumped alongside `package.json` during releases, so v0.3.2 shipped
  with the server reporting "0.3.1" in its logs and protocol handshake despite
  being the 0.3.2 package. Now read dynamically from `package.json` via a JSON
  import (`import pkg from "../package.json"`), making `package.json` the
  single source of truth. Surfaced when updating the production deployment to
  0.3.2 and seeing the stale version in the startup journal.

## [0.3.2] — 2026-06-29 — Code-debt cleanup & tool-description polish

### Changed

- **Improved tool descriptions for better client-side tool selection (RAG
  recall).** All 15 `ef_*` tool descriptions were revised under three
  principles: (1) added reverse-anchor "适用场景" (when-to-use) cues so the
  calling LLM can pick the right tool from a natural-language user request;
  (2) de-duplicated the `ef_get_character_archives` / `ef_get_character_voices`
  / `ef_get_character_basic_info` opening lines, which previously all began
  "获取指定角色的…" and diluted each other's embedding similarity; (3)
  preserved and tightened the existing search→read workflow guidance.
  Description text only — parameter schemas and handler logic unchanged.

- **Unified `{id, text}` localization type across the character domain**:
  `texts.ts`'s exported `LocalizedText` is now the single canonical type for
  every `{id, text}` localization ref. Removed three file-private duplicates:
  `characterProfiles.ts`'s `RecordField` (and its four `as LocalizedText`
  casts at the `resolveText()` call sites), plus `characterTable.ts`'s
  `LocalizedField` (used by `CharacterEntry.name`) and `CvField` (used by the
  four `cvName.*` CV fields). Pure type-layer change; runtime behaviour and
  output are unchanged. Resolves the type-duplication debt item in STATUS.md.
  (#13)

### Decisions

- **Evaluated and declined `characterEnums.ts` enum dynamization (wontfix).**
  The sibling debt item — making the three profession/charType/weaponType name
  maps dynamic instead of hardcoded — was investigated and closed as
  wontfix. Profession and charType have source tables in the mirror
  (`CharProfessionTable` / `CharTypeTable`), but (1) the enum values are
  verified constants that rarely change across game updates (profession /
  attribute / weapon-type are base design, not tuning data); (2) the only real
  benefit of dynamization would be multilingual profession/attribute names,
  which the current tools don't need since they always output Chinese (YAGNI);
  (3) `weaponType` has no source table (the mirror ships `EquipTable` only),
  so dynamization would leave a mixed hardcoded/dynamic shape breaking the
  module's single responsibility; (4) dynamizing would force a deliberately
  pure-data module to take a store dependency, against the layering intent it
  was split out for. The hardcoded maps are the reasonable terminal state.
  Revisit if future character tools gain a `lang` option that needs localized
  profession names.

- **Deferred standardized pagination `{total, offset, limit, items}` and
  structured errors `{error_code, message}` to the 2.0-boundary output-format
  strategy.** Both items were drafted into the 0.3.2 patch line assuming a
  structured-JSON output model, but the project evolved toward markdown text
  content (which is friendlier to the LLM consumers MCP targets). Forcing
  them in now would (a) touch the output format — a 1.0-compatibility surface
  — piecemeal rather than as a coherent strategy, and (b) for structured
  errors, likely *reduce* LLM-friendliness (error codes need a second lookup
  that natural-language Chinese messages don't). Current list sizes (~29
  characters, a few dozen chapters) don't overflow context, so pagination has
  no present payoff. Both belong with the 2.0-boundary `output_format=
  markdown|json` selector decision (ROADMAP.md), not scattered individual-tool
  changes now.

## [0.3.1] — 2026-06-29 — Tech-debt cleanup

### Added

- **Story bundled fallback**: the build-time `fetch-bundled-data.ts` script now also downloads `endfield-story-CN.zip` (extracting into `data/endfield/story/`), so the npm package ships the story bundle as an offline fallback alongside the tables bundle. Previously only tables were bundled — story tools had no offline fallback despite the runtime store wiring (`FallbackStore` with a bundled layer) being in place since v0.3.0. The CD pipeline now verifies `data/endfield/story/index.json` is populated before packing.

### Changed

- **Project rename `EndField`/`EndFiled` → `Endfield`**: corrected the project name to match the official game spelling (Arknights: **Endfield**). Two wrong forms had proliferated since the repo's creation — a transposed-character typo `EndFiled` (the GitHub repo name + derived git URLs, package.json metadata) and a non-canonical capitalization `EndField` (~35 doc/comment/runtime-string occurrences). All unified to `Endfield-MCP`. The npm package name `endfield-mcp`, all `endfield` runtime data paths, and the separate `EndFieldGameData` mirror repo are unchanged (correct or out of scope). Two runtime strings updated: the GitHub-sync User-Agent (`sync.ts`) and the server startup log line (`server.ts`).
- **npm Trusted Publishing**: CD now publishes with `--provenance` and authenticates via GitHub Actions OIDC instead of a long-lived `NPM_TOKEN` secret. The `NODE_AUTH_TOKEN` env binding is removed; npm trust is established through the Trusted Publisher configured on the npm package. `setup-node` is pinned to Node 24 — Trusted Publishing's OIDC PUT flow needs npm ≥ 11.5.1, and Node 24 is the first LTS bundling npm 11.x. (Node 22's npm 10.x can sign provenance but its OIDC PUT is incomplete, returning a misleading E404; Node 20 fails outright. Verified against PRTS-MCP's successful publishes on Node 24.14.0 + npm 11.9.0.) `id-token: write` was already present (declared for provenance in v0.2.0 but unused until now).
- **Mirror contract doc** (`docs/admin/mirror-release-workflow.md`): rewritten from a speculative design draft into a locked consumer-side contract — documents the published zip structures (tables + story), version-numbering policy, and the current manual-export reality, with the self-hosted-runner automation deferred. Three stale `SCHEMA_TODO` comments (`datasets.ts`, `startupSync.ts` ×2) plus one related stale placeholder (`config.ts`) replaced with declarative notes (the mirror is live, requiredFiles are pinned, readers landed in v0.2/v0.3).

### Fixed

- `ef_search_characters` now caps `pattern` at 200 characters (ReDoS hardening), aligning with `ef_search_stories`. Previously only the story tool enforced the limit.

## [0.3.0] — 2026-06-22 — Creation-oriented tools

### Added

- **Character archives**: `ef_get_character_archives` — returns a character's background-story text (3 sections: basic profile / personnel summary / archive material). Data source: CharacterTable.profileRecord. Rich-text tags (`<@...>`, `<#...>`, `</>`) stripped by cleanProfileText.
- **Character voices**: `ef_get_character_voices` — returns voice line text with trigger conditions (55-79 lines per character). Data source: CharacterTable.profileVoice.
- **Story domain** (4 tools): `ef_list_story_chapters` (364 chapters), `ef_list_stories` (scenes within a chapter), `ef_read_story` (full dialogue scene), `ef_search_stories` (full-text search across 9271 scenes). Data source: `endfield-story-CN.zip` (v0.3.0 Release on EndFieldGameData, 19MB).
- **Story data reader** (`data/story.ts`): catalog (index.json) loads eagerly; conv/ files load on-demand per scene read. Chapter derivation via mission-id prefix grouping. Search via pre-built search.json index.
- **Character profile reader** (`data/characterProfiles.ts`): archives + voices projection with rich-text cleaning.
- **Story types** (`data/storyTypes.ts`): StoryLine (dialog/narration/choice), StoryEntry, StoryChapter, StoryScene.
- **Mirror**: `endfield-story-CN.zip` published as v0.3.0 Release on 3aKHP/EndFieldGameData (9275 files, 19MB).
- **Build script**: `build-story-zip.ts` for packing story bundle with forward-slash entry names.
- **Smoke test**: `smoke-creation.ts` for live verification of archives/voices/story tools.

### Changed

- **Character tool surface refactored** to PRTS-MCP three-way split: deleted `ef_get_character_info` (numeric-biased), added `ef_get_character_archives` (story text), `ef_get_character_voices` (voice lines), `ef_get_character_basic_info` (numeric info, renamed from the deleted tool's projection). Matches PRTS-MCP's get_operator_archives / get_operator_voicelines / get_operator_basic_info design.
- `characters.ts`: extracted `resolveCharacterEntry()` from `getCharacterInfo()` so characterProfiles.ts reuses the same id/CN-name/EN-name lookup.
- `startupSync.ts`: added STORY_CN dataset sync (own runner, own retry, clearStoryCaches on update).
- `server.ts`: story store always constructed unconditionally via FallbackStore (matching GameData pattern — never gate binding on directory existence, or background sync data is permanently missed).
- `datasets.ts`: added STORY_CN ReleaseDatasetSpec.
- `withGracefulError` extracted to shared `tools/toolRuntime.ts` (was duplicated in gamedataTools + storyTools).
- Version bumped to 0.3.0 (first public release).

### Fixed

- `cleanProfileText` now strips `<#...>` tag family (870+ i18n values use these status/effect tags), not just `<@...>`. Addresses CR #2 S3.
- Story conv files parsed with `readJsonInt64Safe` (defensive — conv line `id` fields are int64-sized). Addresses CR #2 S4.
- `searchStories` caches the 9271-entry key→entry Map at module level instead of rebuilding on every call. Addresses CR #2 S6.
- Story store bound unconditionally at startup (was gated on directory existence — a regression that would permanently miss background-synced data). Addresses CR #2 B1.

## [0.2.0] — 2026-06-22 — GameData domain

### Added

- **GameData domain**: three new `ef_` tools over the Endfield character table.
  - `ef_list_characters(lang?)` — 29 characters with resolved names, profession, rarity, charType, department.
  - `ef_get_character_info(id_or_name, lang?)` — full detail including 4-language CV names.
  - `ef_search_characters(pattern, max_results?, lang?)` — regex search across names, id, profession, charType, department.
- **Self-hosted mirror** ([3aKHP/EndFieldGameData](https://github.com/3aKHP/EndFieldGameData)): v0.2.0 Release published with `endfield-tables.zip` (10 core tables + 5 localization languages, 23MB).
- **Auto-sync** (`data/sync.ts`): GitHub Release sync with cascade fallback (`GITHUB_MIRRORS`), TTL cache, atomic write, offline fallback to cached data. Hash comparison skips download when release tag unchanged.
- **Bundled fallback** (three-tier availability): `fetch-bundled-data.ts` build-time script populates `ts/data/endfield/`; `server.ts` wires `FallbackStore(primary=synced, fallback=bundled)`; CD pipeline (`.github/workflows/cd.yml`) injects bundled data before npm publish.
- **i18n resolution layer** (`data/texts.ts`): Endfield separates values from localization — tables store `{id, text}` where `text` is empty and `id` is an int64 hash. This module owns the hash→string lookup across CN/EN/JP/TC/KR.
- **int64-safe JSON parsing** (`stores.ts:readJsonInt64Safe`): Endfield's localization ids exceed `Number.MAX_SAFE_INTEGER`; plain `JSON.parse` silently truncates them. String-aware preprocessor wraps large integer literals in quotes before parsing.
- **Character reader** (`data/characters.ts`): list/get/search projections with profession/rarity/charType/weaponType enum mapping and CV resolution.
- **Sync orchestration** (`startupSync.ts`): single-flight locking, exponential backoff retries (30s/120s/600s), cache-clear cascade on successful refresh.
- **CD pipeline** (`.github/workflows/cd.yml`): tag-triggered, fetches bundled data → npm publish.
- **Build/deploy scripts**: `fetch-bundled-data.ts`, `build-mirror-zip.ts` (forward-slash-enforcing packer), three smoke tests (`smoke-live`/`smoke-gamedata`/`smoke-sync`/`smoke-bundled-fallback`).
- **Tests**: +24 (8 int64-safe parsing, 16 character reader). Total 90/90.

### Changed

- `server.ts` version bumped to `0.2.0-dev.0`; binds text store before character store (dependency order); builds FallbackStore based on which data directories exist.
- `startupSync.ts` is no longer a no-op — real implementation with single-flight + retry + cache clearing.
- `.gitignore`: replaced stale PRTS-MCP entries (`gamedata/`, `storyjson/`) with Endfield-specific rules.

### Fixed

- `parseInt64Safe` rewritten to be string-aware (numbers inside JSON string values are no longer corrupted), unbounded digit length (20+ digit literals no longer produce invalid JSON), and float-safe (numbers with `.` or exponent are skipped). Addresses CR #1 B1+B2.
- `startupSync.ts` now calls `clearTextCaches()` + `clearCharacterCaches()` after a successful background refresh. Previously stale data was served until process restart. Addresses CR #1 B3.
- `texts.ts:loadLanguageIndex` uses `readJsonInt64Safe` instead of `readJson` for defense-in-depth against future i18n key format changes. Addresses CR #1 B4.

## [0.1.0] — 2026-06-22 — Skeleton

### Added

Initial project skeleton. End-to-end working Wiki MVP, no GameData domain
yet.

- **Project scaffold**: Bun + TypeScript + MCP SDK project layout with
  strict TS, ESM, NodeNext module resolution.
- **6 Wiki tools** (`ef_` prefix):
  - `ef_search_wiki(query, limit?, search_mode?, filter_technical?)`
  - `ef_read_wiki_page(page_title, section_index?)`
  - `ef_list_wiki_sections(page_title)`
  - `ef_get_wiki_categories(page_title)`
  - `ef_get_wiki_links(page_title, direction?, limit?)`
  - `ef_get_wiki_template(page_title)`
- **Dual transport**: stdio (default, `StdioServerTransport`) and Streamable
  HTTP stateless (`WebStandardStreamableHTTPServerTransport` over
  `Bun.serve`). Selected via `EF_TRANSPORT` env var.
- **Wiki client** (`api/endfieldWiki.ts`): MediaWiki API client with
  built-in WAF bypass (browser UA + Referer + Accept headers), 1.5s rate
  limiter, and parsetree XML parser for template extraction.
- **Store abstraction** (`data/stores.ts`): `JsonStore` interface with
  `DirectoryStore`, `ZipStore`, `FallbackStore` implementations. Path-safety
  invariants (rejects absolute paths, `..` traversal, leading `/`).
- **Config layer** (`config.ts`): env-driven configuration with path
  priority (Docker volume → per-user dir → bundled fallback).
- **Test suite**: 53 tests across stores, sanitizer, config, wiki client
  (mocked fetch). Zero network dependencies in `bun test`.
- **CI**: GitHub Actions workflow (`.github/workflows/ci.yml`) running
  typecheck + test + build on Linux + Windows, Bun 1.3.
- **Runtime audit scripts**: `scripts/check-runtime.{ps1,sh}` for
  cross-platform environment verification.
- **Live smoke test**: `ts/scripts/smoke-live.ts` for manual WAF-bypass
  verification against endfield.wiki.gg (not part of `bun test`).
- **Docs**: README (bilingual), AGENTS.md, STATUS.md, ROADMAP.md,
  `docs/dev/STYLE.md`.

### Architecture decisions

- **Single TS implementation** (no Python sibling). Rationale: PRTS-MCP's
  dual implementation was driven by Python's asyncio friction with
  Streamable HTTP; Bun+TS handles both transports natively, eliminating
  that motivation.
- **Bun runtime** (not Node). Official MCP SDK first-class support;
  native `fetch`, native `Bun.serve`, native `bun:test`.
- **Stateless HTTP transport** (no session tracking). Endfield-MCP has no
  per-session state, so stateless is strictly simpler than PRTS-MCP's
  session-pooled approach with no capability loss.
- **Wiki source: endfield.wiki.gg**. Verified MediaWiki 1.43.6 with live
  `api.php` access (requires WAF bypass headers). endfield.prts.chat and
  endfield.games were evaluated and rejected (RAG tool and pure SPA
  respectively; neither is a wiki nor has a usable API).
- **GameData: self-hosted mirror** (planned for v0.2). Will mirror only
  text-only JSON tables from endfield_research_kit exports, no binary
  assets. Private domain hosting as fallback.

### Known limitations

- GameData domain not wired (v0.2).
- Story / lore domain not wired (v0.5).
- `startupSync.ts` is a no-op placeholder.
- No Docker image yet.
- Not yet published to npm.
- Git repository not yet initialized.
