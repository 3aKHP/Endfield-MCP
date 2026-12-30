/**
 * Zero-network consumer acceptance gate for an `efdp-artwork/v1` package.
 *
 * Imports a candidate artwork package (optionally after importing its baseline
 * to prove cross-generation CAS reuse and non-downgrade) into a temporary
 * store, runs deep `verifyArtworkStore`, starts the real Endfield-MCP server
 * over stdio with `EF_STRUCTURED=1`, verifies the 9-tool surface (including
 * `ef_artwork` having no `outputSchema` and never returning `structuredContent`),
 * verifies `ef_artwork` list/get WebP/PNG payloads (magic + SHA-256), and
 * verifies `pairingStatus === "verified"` + `ef_character(section="basic")`
 * JSON projection when `--reading-db` is supplied.
 *
 * Usage (from `ts/`):
 *   bun run accept:artwork -- <candidate-dir> [options]
 *
 * Exit codes: 0 pass, 1 failed checks, 2 usage error.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES,
  hasValidImageMagic,
  parseArtworkCoverage,
  sha256Hex,
  type ArtworkEntry,
  type ArtworkVariantName,
} from "../src/artwork/contract.js";
import { verifyArtworkStore } from "../src/artwork/store.js";
import { importArtwork } from "../src/artwork/sync.js";
import {
  compareArtworkTags,
  readBoundedLocalFile,
  validateAndDecodePackage,
  type VerifiedPackage,
} from "../src/artwork/syncPlan.js";
import { DEFAULT_ARTWORK_MAX_ORIGINAL_BYTES } from "../src/config.js";
import { removeScratch } from "../src/reading/fsRetry.js";
import { assertNotSymlink } from "../src/store/storeKind.js";

const pkgDir = join(import.meta.dir, "..");
const TOOL_NAMES = [
  "ef_artwork",
  "ef_catalog",
  "ef_character",
  "ef_document",
  "ef_search",
  "ef_story",
  "ef_timeline",
  "ef_wiki_page",
  "ef_wiki_search",
];
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_STDERR_CHARS = 8_192;

export class AcceptUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcceptUsageError";
  }
}

export interface AcceptArtworkOptions {
  candidateDir: string;
  baselineDir?: string;
  baselineTag?: string;
  baselineManifestSha256?: string;
  noBaseline?: boolean;
  partsDirs?: string[];
  readingDb?: string;
  includeOriginal?: boolean;
  entryBin?: string;
}

export interface AcceptArtworkReport {
  ok: boolean;
  schema: "endfield-mcp-artwork-accept/1";
  tag: string;
  generation: string;
  manifestSha256: string;
  baselineTag: string | null;
  baselineManifestSha256: string | null;
  entry: string;
  pairingStatus: "verified" | "unverified" | "conflict" | "unknown";
  counts: {
    artworks: number;
    byGroup: Record<string, number>;
    parts: number;
    reusedParts: number;
    newParts: number;
  };
  importOutcome: {
    baselineImported: boolean;
    objectsWritten: number;
    objectsReusedFromCas: number;
  };
  sampledGet: number;
  projectionChecked: boolean;
  elapsedMs: number;
  problems: string[];
}

interface CallResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface ResolvedBaseline {
  tag: string | null;
  manifestSha256: string | null;
  dir: string | null;
  pkg: VerifiedPackage | null;
}

function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => !key.toUpperCase().startsWith("EF_") && value !== undefined,
    ),
  ) as Record<string, string>;
}

function parsePairingStatusFromList(text: string): AcceptArtworkReport["pairingStatus"] {
  const m = /配对状态：\*\*(verified|unverified|conflict)\*\*/.exec(text);
  return m?.[1] ? (m[1] as AcceptArtworkReport["pairingStatus"]) : "unknown";
}

function pickSamples(artworks: readonly ArtworkEntry[], groups: readonly string[]): ArtworkEntry[] {
  const picked: ArtworkEntry[] = [];
  for (const group of groups) {
    const inGroup = artworks.filter((a) => a.group === group);
    if (inGroup.length > 0) picked.push(inGroup[0]!);
    if (inGroup.length > 1) picked.push(inGroup[inGroup.length - 1]!);
  }
  return picked;
}

function hasPartsAvailable(
  manifestParts: ReadonlyArray<{ asset: string; variant: string }>,
  searchDirs: readonly string[],
  includeOriginal: boolean,
): boolean {
  const needed = manifestParts.filter((p) => includeOriginal || p.variant !== "original");
  return needed.every((p) => searchDirs.some((d) => existsSync(join(d, p.asset))));
}

function validateBaselineOptionShape(options: AcceptArtworkOptions): void {
  const hasAnyBase = Boolean(
    options.baselineDir || options.baselineTag || options.baselineManifestSha256,
  );
  if (options.noBaseline && hasAnyBase) {
    throw new AcceptUsageError(
      "--no-baseline 不能与 --baseline-dir / --baseline-tag / --baseline-manifest-sha256 同时使用",
    );
  }
  if (!options.noBaseline && !options.baselineDir) {
    if (!options.baselineTag || !options.baselineManifestSha256) {
      throw new AcceptUsageError(
        "必须提供 --baseline-dir、(--baseline-tag 与 --baseline-manifest-sha256) 或 --no-baseline",
      );
    }
  }
  if (options.baselineManifestSha256 && !HEX64.test(options.baselineManifestSha256)) {
    throw new AcceptUsageError("--baseline-manifest-sha256 必须是 64 位小写十六进制 SHA-256");
  }
}

async function loadPackageFromDir(dir: string, label: string): Promise<{
  pkg: VerifiedPackage;
  manifestSha256: string;
}> {
  await assertNotSymlink(dir, label);
  const [mBytes, cBytes, iGzBytes] = await Promise.all([
    readBoundedLocalFile(join(dir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest),
    readBoundedLocalFile(join(dir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES.coverage),
    readBoundedLocalFile(join(dir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, ARTWORK_FILES.indexGzip),
  ]);
  return { pkg: validateAndDecodePackage(mBytes, cBytes, iGzBytes), manifestSha256: sha256Hex(mBytes) };
}

async function resolveBaseline(
  options: AcceptArtworkOptions,
  problems: string[],
): Promise<ResolvedBaseline> {
  validateBaselineOptionShape(options);
  if (options.noBaseline) {
    return { tag: null, manifestSha256: null, dir: null, pkg: null };
  }
  if (options.baselineDir) {
    const dir = resolve(options.baselineDir);
    const loaded = await loadPackageFromDir(dir, "基线图片包目录");
    if (options.baselineTag && options.baselineTag !== loaded.pkg.tag) {
      problems.push(`--baseline-tag (${options.baselineTag}) 与 --baseline-dir 标签 (${loaded.pkg.tag}) 不一致`);
    }
    if (options.baselineManifestSha256 && options.baselineManifestSha256 !== loaded.manifestSha256) {
      problems.push("--baseline-manifest-sha256 与 --baseline-dir 清单摘要不一致");
    }
    return { tag: loaded.pkg.tag, manifestSha256: loaded.manifestSha256, dir, pkg: loaded.pkg };
  }
  return {
    tag: options.baselineTag!,
    manifestSha256: options.baselineManifestSha256!,
    dir: null,
    pkg: null,
  };
}

async function verifyGetSample(
  client: Client,
  art: ArtworkEntry,
  variant: ArtworkVariantName,
  generationPrefix: string,
  problems: string[],
): Promise<void> {
  const res = (await client.callTool({
    name: "ef_artwork",
    arguments: {
      action: "get",
      artwork_id: art.id,
      variant,
      expected_generation: generationPrefix,
    },
  })) as CallResult;

  if (res.isError) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) 返回错误: ${(res.content[0]?.text ?? "").slice(0, 160)}`);
    return;
  }
  if (res.structuredContent !== undefined) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) 在 EF_STRUCTURED=1 下不应返回 structuredContent`);
  }
  const expectedVariant = art.variants[variant];
  const images = res.content.filter((c) => c.type === "image");
  if (variant === "original" && expectedVariant.bytes > DEFAULT_ARTWORK_MAX_ORIGINAL_BYTES) {
    if (images.length !== 0) {
      problems.push(`ef_artwork(get ${art.id}/original) 超限原图不应内联返回 ImageContent`);
    }
    return;
  }
  if (images.length !== 1) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) 应返回恰好 1 个 ImageContent，实得 ${images.length}`);
    return;
  }
  const img = images[0]!;
  if (!img.data || !img.mimeType) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) ImageContent 缺少 data 或 mimeType`);
    return;
  }
  if (img.mimeType !== expectedVariant.mime) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) mimeType ${img.mimeType} != ${expectedVariant.mime}`);
  }
  const bytes = Buffer.from(img.data, "base64");
  if (bytes.length !== expectedVariant.bytes) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) 字节数 ${bytes.length} != ${expectedVariant.bytes}`);
  }
  if (sha256Hex(bytes) !== expectedVariant.sha256) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) SHA-256 不匹配`);
  }
  if (!hasValidImageMagic(bytes, expectedVariant.mime)) {
    problems.push(`ef_artwork(get ${art.id}/${variant}) 魔数校验失败`);
  }
}

async function verifyCharacterProjection(
  client: Client,
  artworks: readonly ArtworkEntry[],
  problems: string[],
): Promise<boolean> {
  const charArt = artworks.find(
    (a) => a.group === "character" && a.kind === "portrait" && a.subject?.charId,
  );
  if (!charArt?.subject?.charId) return false;

  const charId = charArt.subject.charId;
  const charRes = (await client.callTool({
    name: "ef_character",
    arguments: { name: charId, section: "basic" },
  })) as CallResult;
  const charText = charRes.content[0]?.text ?? "";
  if (charRes.isError) {
    problems.push(`ef_character(${charId}, basic) 联动探针失败: ${charText.slice(0, 160)}`);
    return false;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(charText) as Record<string, unknown>;
  } catch {
    problems.push(`ef_character(${charId}, basic) 返回非 JSON 文本`);
    return false;
  }
  const artworkProj = parsed.artwork as
    | { pairingStatus?: unknown; ids?: unknown }
    | undefined;
  if (artworkProj?.pairingStatus !== "verified") {
    problems.push(
      `ef_character(${charId}, basic) artwork.pairingStatus=${String(artworkProj?.pairingStatus)} != verified`,
    );
    return false;
  }
  if (!Array.isArray(artworkProj.ids) || !artworkProj.ids.includes(charArt.id)) {
    problems.push(`ef_character(${charId}, basic) artwork.ids 未包含 ${charArt.id}`);
    return false;
  }
  return true;
}

export async function acceptArtworkPackage(
  options: AcceptArtworkOptions,
): Promise<AcceptArtworkReport> {
  const t0 = performance.now();
  const problems: string[] = [];
  const candidateDir = resolve(options.candidateDir);
  const partsDirs: string[] = [];
  for (const raw of options.partsDirs ?? []) {
    const resolved = resolve(raw);
    await assertNotSymlink(resolved, "历史分片目录");
    partsDirs.push(resolved);
  }
  let readingDbResolved: string | undefined;
  if (options.readingDb) {
    readingDbResolved = resolve(options.readingDb);
    await assertNotSymlink(readingDbResolved, "配对阅读数据库");
  }

  const includeOriginal = Boolean(options.includeOriginal);
  const { pkg, manifestSha256 } = await loadPackageFromDir(candidateDir, "候选图片包目录");
  const coverage = parseArtworkCoverage(
    JSON.parse(Buffer.from(pkg.coverageBytes).toString("utf8")),
  );
  const baseline = await resolveBaseline(options, problems);

  if (coverage.diff.baselineTag !== baseline.tag) {
    problems.push(
      `coverage.diff.baselineTag (${String(coverage.diff.baselineTag)}) != expected (${String(baseline.tag)})`,
    );
  }
  if (coverage.diff.baselineManifestSha256 !== baseline.manifestSha256) {
    problems.push(
      `coverage.diff.baselineManifestSha256 (${String(coverage.diff.baselineManifestSha256)}) != expected (${String(baseline.manifestSha256)})`,
    );
  }
  if (baseline.tag !== null) {
    const tagCmp = compareArtworkTags(pkg.tag, baseline.tag);
    if (tagCmp === null || tagCmp <= 0) {
      problems.push(`候选标签 ${pkg.tag} 必须严格高于基线标签 ${baseline.tag}（禁止降级或重复标签）`);
    }
  }

  const byGroup: Record<string, number> = {};
  for (const g of pkg.manifest.groups) {
    byGroup[g] = pkg.index.artworks.filter((a) => a.group === g).length;
    if (byGroup[g] === 0) problems.push(`启用分组 ${g} 作品数为 0`);
  }

  const scratchRoot = mkdtempSync(join(tmpdir(), "ef-accept-artwork-"));
  const artworkHome = join(scratchRoot, "artwork-home");
  const storyHome = join(scratchRoot, "story-home");
  const entryBin = options.entryBin ?? process.env.EF_BIN;
  const entryLabel = entryBin ?? "bun src/server.ts";

  let baselineImported = false;
  let objectsWritten = 0;
  let objectsReusedFromCas = 0;
  let pairingStatus: AcceptArtworkReport["pairingStatus"] = "unknown";
  let sampledGet = 0;
  let projectionChecked = false;
  let stderrLog = "";
  let client: Client | null = null;

  try {
    const allExtraPartsDirs = [...(baseline.dir ? [baseline.dir] : []), ...partsDirs];
    if (baseline.dir && baseline.pkg) {
      if (hasPartsAvailable(baseline.pkg.manifest.parts, allExtraPartsDirs, includeOriginal)) {
        await importArtwork(artworkHome, baseline.dir, {
          storyHome,
          groups: [...baseline.pkg.manifest.groups],
          includeOriginal,
          extraPartsDirs: partsDirs,
        });
        baselineImported = true;
      } else {
        problems.push(
          `--baseline-dir (${baseline.dir}) 缺少导入基线所需的分片文件，无法验证跨代 CAS 复用`,
        );
      }
    }

    const outcome = await importArtwork(artworkHome, candidateDir, {
      storyHome,
      groups: [...pkg.manifest.groups],
      includeOriginal,
      extraPartsDirs: allExtraPartsDirs,
    });
    objectsWritten = outcome.objectsWritten;
    objectsReusedFromCas = outcome.objectsReusedFromCas;
    if (outcome.tag !== pkg.tag || outcome.generation !== pkg.manifest.generation) {
      problems.push(`importArtwork 结果 (${outcome.tag}/${outcome.generation}) 与候选包不一致`);
    }

    const verifyRes = await verifyArtworkStore(artworkHome, { deep: true });
    if (verifyRes.tag !== pkg.tag || verifyRes.generation !== pkg.manifest.generation) {
      problems.push(`verifyArtworkStore 结果 (${verifyRes.tag}/${verifyRes.generation}) 与候选包不一致`);
    }

    const serverEnv: Record<string, string> = {
      ...cleanEnv(),
      EF_STORY_HOME: storyHome,
      EF_STORY_AUTO_INSTALL: "0",
      EF_STORY_UPDATE_HOURS: "0",
      EF_STRUCTURED: "1",
      EF_ARTWORK_MODE: "sync",
      EF_ARTWORK_HOME: artworkHome,
      EF_ARTWORK_GROUPS: pkg.manifest.groups.join(","),
      ...(includeOriginal ? { EF_ARTWORK_ORIGINAL: "1" } : {}),
      ...(readingDbResolved ? { EF_STORY_DB: readingDbResolved } : {}),
    };

    const transport = new StdioClientTransport({
      command: entryBin ?? process.execPath,
      args: entryBin ? [] : ["src/server.ts"],
      cwd: pkgDir,
      env: serverEnv,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      if (stderrLog.length < MAX_STDERR_CHARS) {
        stderrLog += chunk.toString("utf8").slice(0, MAX_STDERR_CHARS - stderrLog.length);
      }
    });

    client = new Client({ name: "endfield-mcp-artwork-accept", version: "1" });
    await client.connect(transport);

    const listedTools = await client.listTools();
    const gotTools = listedTools.tools.map((t) => t.name).sort();
    if (gotTools.join(",") !== [...TOOL_NAMES].sort().join(",")) {
      problems.push(`tools/list 不匹配: got [${gotTools.join(",")}]`);
    }
    const artworkTool = listedTools.tools.find((t) => t.name === "ef_artwork") as
      | { outputSchema?: unknown }
      | undefined;
    if (artworkTool?.outputSchema !== undefined) {
      problems.push("ef_artwork 禁止声明工具级 outputSchema");
    }

    const listRes = (await client.callTool({
      name: "ef_artwork",
      arguments: { action: "list", limit: 20 },
    })) as CallResult;
    const listText = listRes.content[0]?.text ?? "";
    if (listRes.isError) problems.push(`ef_artwork(list) 返回错误: ${listText.slice(0, 200)}`);
    if (listRes.structuredContent !== undefined) {
      problems.push("ef_artwork(list) 在 EF_STRUCTURED=1 下不应返回 structuredContent");
    }
    if (listRes.content.some((c) => c.type === "image")) {
      problems.push("ef_artwork(list) 不应返回 ImageContent");
    }
    if (!listText.includes(pkg.tag) || !listText.includes(pkg.manifest.generation.slice(0, 12))) {
      problems.push(`ef_artwork(list) 未包含预期标签 ${pkg.tag} 或代际前缀`);
    }
    pairingStatus = parsePairingStatusFromList(listText);
    if (pairingStatus === "unknown") {
      problems.push("ef_artwork(list) 未输出可解析的配对状态");
    } else if (readingDbResolved && pairingStatus !== "verified") {
      problems.push(`带 --reading-db 验收要求 pairingStatus=verified，实得 ${pairingStatus}`);
    }

    const variantsToSample: ArtworkVariantName[] = includeOriginal
      ? ["large", "preview", "original"]
      : ["large", "preview"];
    const genPrefix = pkg.manifest.generation.slice(0, 12);
    for (const art of pickSamples(pkg.index.artworks, pkg.manifest.groups)) {
      for (const variant of variantsToSample) {
        await verifyGetSample(client, art, variant, genPrefix, problems);
        sampledGet++;
      }
    }

    if (readingDbResolved) {
      projectionChecked = await verifyCharacterProjection(client, pkg.index.artworks, problems);
    }
  } finally {
    if (client) await client.close().catch(() => undefined);
    await removeScratch(scratchRoot);
    if (problems.length > 0 && stderrLog.trim()) {
      process.stderr.write(`[accept:artwork server stderr]\n${stderrLog.trim()}\n`);
    }
  }

  return {
    ok: problems.length === 0,
    schema: "endfield-mcp-artwork-accept/1",
    tag: pkg.tag,
    generation: pkg.manifest.generation,
    manifestSha256,
    baselineTag: baseline.tag,
    baselineManifestSha256: baseline.manifestSha256,
    entry: entryLabel,
    pairingStatus,
    counts: {
      artworks: pkg.index.artworks.length,
      byGroup,
      parts: pkg.manifest.parts.length,
      reusedParts: coverage.totals.reusedParts,
      newParts: coverage.totals.newParts,
    },
    importOutcome: { baselineImported, objectsWritten, objectsReusedFromCas },
    sampledGet,
    projectionChecked,
    elapsedMs: Math.round(performance.now() - t0),
    problems,
  };
}

function readFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const next = argv[idx + 1];
  if (next === undefined || next.length === 0 || next.startsWith("--")) {
    throw new AcceptUsageError(`参数 ${flag} 缺少有效值`);
  }
  return next;
}

export function parseCliArgs(argv: readonly string[]): AcceptArtworkOptions & { out?: string } {
  const positionals: string[] = [];
  const opts: Partial<AcceptArtworkOptions> & { out?: string; partsDirs: string[] } = {
    partsDirs: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--no-baseline") {
      opts.noBaseline = true;
    } else if (arg === "--include-original") {
      opts.includeOriginal = true;
    } else if (arg === "--baseline-dir") {
      opts.baselineDir = readFlagValue(argv, i++, arg);
    } else if (arg === "--baseline-tag") {
      opts.baselineTag = readFlagValue(argv, i++, arg);
    } else if (arg === "--baseline-manifest-sha256") {
      opts.baselineManifestSha256 = readFlagValue(argv, i++, arg);
    } else if (arg === "--parts-dir") {
      opts.partsDirs.push(readFlagValue(argv, i++, arg));
    } else if (arg === "--reading-db") {
      opts.readingDb = readFlagValue(argv, i++, arg);
    } else if (arg === "--out") {
      opts.out = readFlagValue(argv, i++, arg);
    } else if (arg.startsWith("--")) {
      throw new AcceptUsageError(`未知参数：${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length !== 1) {
    throw new AcceptUsageError(
      "用法：bun run accept:artwork -- <candidate-dir> [--baseline-dir <dir> | --no-baseline] [--parts-dir <dir>] [--reading-db <db>] [--include-original] [--out <file>]",
    );
  }
  const result: AcceptArtworkOptions & { out?: string } = {
    candidateDir: positionals[0]!,
    baselineDir: opts.baselineDir,
    baselineTag: opts.baselineTag,
    baselineManifestSha256: opts.baselineManifestSha256,
    noBaseline: opts.noBaseline,
    partsDirs: opts.partsDirs,
    readingDb: opts.readingDb,
    includeOriginal: opts.includeOriginal,
    out: opts.out,
  };
  validateBaselineOptionShape(result);
  return result;
}

if (import.meta.main) {
  let parsed: AcceptArtworkOptions & { out?: string };
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`accept:artwork: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  try {
    const report = await acceptArtworkPackage(parsed);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (parsed.out) {
      const outPath = resolve(parsed.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, json, "utf8");
    }
    process.stdout.write(json);
    if (!report.ok) {
      process.stderr.write(`accept:artwork failed (${report.problems.length} problem(s)):\n`);
      for (const p of report.problems) process.stderr.write(`  - ${p}\n`);
      process.exit(1);
    }
    process.exit(0);
  } catch (err) {
    const code = err instanceof AcceptUsageError ? 2 : 1;
    process.stderr.write(`accept:artwork error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(code);
  }
}
