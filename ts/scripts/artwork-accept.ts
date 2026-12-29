/**
 * Zero-network consumer acceptance gate for an `efdp-artwork/v1` package.
 *
 * Imports a candidate artwork package (optionally after importing its baseline
 * to prove cross-generation CAS reuse and non-downgrade) into a temporary
 * store, runs `verifyArtworkStore`, starts the real Endfield-MCP server over
 * stdio, verifies the 9-tool surface, `ef_artwork` list/get WebP payloads
 * (magic + SHA-256 + no structuredContent), and optional verified pairing with
 * a reading SQLite snapshot.
 *
 * Usage (from `ts/`):
 *   bun run accept:artwork -- <candidate-dir> [options]
 *
 * Options:
 *   --baseline-dir <dir>              previous published artwork release dir
 *   --baseline-tag <tag>              expected baseline tag (when no --baseline-dir)
 *   --baseline-manifest-sha256 <hex>  expected baseline manifest SHA-256
 *   --no-baseline                     initial cold-start release (r0 -> r1)
 *   --parts-dir <dir>                 additional dir(s) holding reused historical part ZIPs (repeatable)
 *   --reading-db <path>               optional paired reading SQLite DB (enforces pairingStatus=verified)
 *   --include-original                also import and verify original PNG variants
 *   --out <path>                      optional path to write the acceptance JSON
 *
 * Exit codes: 0 pass, 1 failed checks, 2 usage error.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_FILES,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES,
  parseArtworkCoverage,
  sha256Hex,
  type ArtworkEntry,
} from "../src/artwork/contract.js";
import { verifyArtworkStore } from "../src/artwork/store.js";
import { importArtwork } from "../src/artwork/sync.js";
import { readBoundedLocalFile, validateAndDecodePackage } from "../src/artwork/syncPlan.js";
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
  pairingStatus: "verified" | "unverified" | "conflict" | "no_story_snapshot" | "unknown";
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

function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => !key.startsWith("EF_") && value !== undefined,
    ),
  ) as Record<string, string>;
}

function isWebpMagic(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

function isPngMagic(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function parsePairingStatusFromList(text: string): AcceptArtworkReport["pairingStatus"] {
  const m = /配对状态：\*\*(verified|unverified|conflict|no_story_snapshot)\*\*/.exec(text);
  if (m?.[1]) return m[1] as AcceptArtworkReport["pairingStatus"];
  if (text.includes("未绑定文本快照")) return "no_story_snapshot";
  return "unknown";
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

export async function acceptArtworkPackage(
  options: AcceptArtworkOptions,
): Promise<AcceptArtworkReport> {
  const t0 = performance.now();
  const problems: string[] = [];
  const candidateDir = resolve(options.candidateDir);
  const partsDirs = (options.partsDirs ?? []).map((d) => resolve(d));
  const includeOriginal = Boolean(options.includeOriginal);

  await assertNotSymlink(candidateDir, "候选图片包目录");
  const [mBytes, cBytes, iGzBytes] = await Promise.all([
    readBoundedLocalFile(join(candidateDir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest),
    readBoundedLocalFile(join(candidateDir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES.coverage),
    readBoundedLocalFile(join(candidateDir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, ARTWORK_FILES.indexGzip),
  ]);
  const pkg = validateAndDecodePackage(mBytes, cBytes, iGzBytes);
  const coverage = parseArtworkCoverage(JSON.parse(Buffer.from(pkg.coverageBytes).toString("utf8")));
  const manifestSha256 = sha256Hex(mBytes);

  // Resolve and check baseline binding
  let expectedBaselineTag: string | null = null;
  let expectedBaselineSha: string | null = null;
  let baselineDirResolved: string | null = null;
  let baselineManifestParts: ReadonlyArray<{ asset: string; variant: string }> = [];

  if (options.noBaseline) {
    if (options.baselineDir || options.baselineTag || options.baselineManifestSha256) {
      throw new Error("--no-baseline 不能与 --baseline-dir / --baseline-tag / --baseline-manifest-sha256 同时使用");
    }
    expectedBaselineTag = null;
    expectedBaselineSha = null;
  } else if (options.baselineDir) {
    baselineDirResolved = resolve(options.baselineDir);
    await assertNotSymlink(baselineDirResolved, "基线图片包目录");
    const [bmBytes, bcBytes, biGzBytes] = await Promise.all([
      readBoundedLocalFile(join(baselineDirResolved, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest),
      readBoundedLocalFile(join(baselineDirResolved, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES.coverage),
      readBoundedLocalFile(join(baselineDirResolved, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, ARTWORK_FILES.indexGzip),
    ]);
    const basePkg = validateAndDecodePackage(bmBytes, bcBytes, biGzBytes);
    expectedBaselineTag = basePkg.tag;
    expectedBaselineSha = sha256Hex(bmBytes);
    baselineManifestParts = basePkg.manifest.parts;
    if (options.baselineTag && options.baselineTag !== expectedBaselineTag) {
      problems.push(`--baseline-tag (${options.baselineTag}) 与 --baseline-dir 标签 (${expectedBaselineTag}) 不一致`);
    }
    if (options.baselineManifestSha256 && options.baselineManifestSha256 !== expectedBaselineSha) {
      problems.push(`--baseline-manifest-sha256 与 --baseline-dir 清单摘要不一致`);
    }
  } else if (options.baselineTag && options.baselineManifestSha256) {
    if (!HEX64.test(options.baselineManifestSha256)) {
      throw new Error("--baseline-manifest-sha256 必须是 64 位小写十六进制 SHA-256");
    }
    expectedBaselineTag = options.baselineTag;
    expectedBaselineSha = options.baselineManifestSha256;
  } else {
    throw new Error("必须提供 --baseline-dir、(--baseline-tag 与 --baseline-manifest-sha256) 或 --no-baseline");
  }

  if (coverage.diff.baselineTag !== expectedBaselineTag) {
    problems.push(
      `coverage.diff.baselineTag (${String(coverage.diff.baselineTag)}) != expected (${String(expectedBaselineTag)})`,
    );
  }
  if (coverage.diff.baselineManifestSha256 !== expectedBaselineSha) {
    problems.push(
      `coverage.diff.baselineManifestSha256 (${String(coverage.diff.baselineManifestSha256)}) != expected (${String(expectedBaselineSha)})`,
    );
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

  const byGroup: Record<string, number> = {};
  for (const g of pkg.manifest.groups) {
    byGroup[g] = pkg.index.artworks.filter((a) => a.group === g).length;
    if (byGroup[g] === 0) {
      problems.push(`启用分组 ${g} 作品数为 0`);
    }
  }

  let client: Client | null = null;
  try {
    const allExtraPartsDirs = [
      ...(baselineDirResolved ? [baselineDirResolved] : []),
      ...partsDirs,
    ];

    if (
      baselineDirResolved &&
      hasPartsAvailable(baselineManifestParts, allExtraPartsDirs, includeOriginal)
    ) {
      await importArtwork(artworkHome, baselineDirResolved, {
        storyHome,
        groups: [...pkg.manifest.groups],
        includeOriginal,
        extraPartsDirs: partsDirs,
      });
      baselineImported = true;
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
      problems.push(
        `importArtwork 结果 (${outcome.tag}/${outcome.generation}) 与候选包 (${pkg.tag}/${pkg.manifest.generation}) 不一致`,
      );
    }

    const verifyRes = await verifyArtworkStore(artworkHome, { deep: true });
    if (verifyRes.tag !== pkg.tag || verifyRes.generation !== pkg.manifest.generation) {
      problems.push(
        `verifyArtworkStore 结果 (${verifyRes.tag}/${verifyRes.generation}) 与候选包不一致`,
      );
    }

    // Start real MCP server over stdio
    const serverEnv: Record<string, string> = {
      ...cleanEnv(),
      EF_STORY_HOME: storyHome,
      EF_STORY_AUTO_INSTALL: "0",
      EF_STORY_UPDATE_HOURS: "0",
      EF_ARTWORK_MODE: "sync",
      EF_ARTWORK_HOME: artworkHome,
      EF_ARTWORK_GROUPS: pkg.manifest.groups.join(","),
      ...(includeOriginal ? { EF_ARTWORK_ORIGINAL: "1" } : {}),
      ...(options.readingDb ? { EF_STORY_DB: resolve(options.readingDb) } : {}),
    };

    const transport = new StdioClientTransport({
      command: entryBin ?? process.execPath,
      args: entryBin ? [] : ["src/server.ts"],
      cwd: pkgDir,
      env: serverEnv,
      stderr: "pipe",
    });
    client = new Client({ name: "endfield-mcp-artwork-accept", version: "1" });
    await client.connect(transport);

    const listedTools = await client.listTools();
    const gotTools = listedTools.tools.map((t) => t.name).sort();
    const expectedTools = [...TOOL_NAMES].sort();
    if (gotTools.join(",") !== expectedTools.join(",")) {
      problems.push(`tools/list 不匹配: got [${gotTools.join(",")}], expected [${expectedTools.join(",")}]`);
    }

    const listRes = (await client.callTool({
      name: "ef_artwork",
      arguments: { action: "list", limit: 20 },
    })) as CallResult;
    const listText = listRes.content[0]?.text ?? "";
    if (listRes.isError) {
      problems.push(`ef_artwork(list) 返回错误: ${listText.slice(0, 200)}`);
    }
    if (listRes.structuredContent !== undefined) {
      problems.push("ef_artwork(list) 不应返回 structuredContent");
    }
    if (!listText.includes(pkg.tag) || !listText.includes(pkg.manifest.generation.slice(0, 12))) {
      problems.push(`ef_artwork(list) 未包含预期标签 ${pkg.tag} 或代际前缀`);
    }
    pairingStatus = parsePairingStatusFromList(listText);
    if (options.readingDb && pairingStatus !== "verified") {
      problems.push(`带 --reading-db 验收要求 pairingStatus=verified，实得 ${pairingStatus}`);
    }

    const samples = pickSamples(pkg.index.artworks, pkg.manifest.groups);
    for (const art of samples) {
      for (const variant of ["large", "preview"] as const) {
        const res = (await client.callTool({
          name: "ef_artwork",
          arguments: {
            action: "get",
            artwork_id: art.id,
            variant,
            expected_generation: pkg.manifest.generation.slice(0, 12),
          },
        })) as CallResult;
        sampledGet++;
        if (res.isError) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) 返回错误: ${(res.content[0]?.text ?? "").slice(0, 160)}`);
          continue;
        }
        if (res.structuredContent !== undefined) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) 不应返回 structuredContent`);
        }
        const img = res.content.find((c) => c.type === "image");
        if (!img || !img.data || !img.mimeType) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) 缺少 ImageContent`);
          continue;
        }
        const expectedVariant = art.variants[variant];
        if (img.mimeType !== expectedVariant.mime) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) mimeType ${img.mimeType} != ${expectedVariant.mime}`);
        }
        const bytes = Buffer.from(img.data, "base64");
        if (bytes.length !== expectedVariant.bytes) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) 字节数 ${bytes.length} != ${expectedVariant.bytes}`);
        }
        const gotSha = createHash("sha256").update(bytes).digest("hex");
        if (gotSha !== expectedVariant.sha256) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) SHA-256 不匹配`);
        }
        const magicOk = expectedVariant.mime === "image/webp" ? isWebpMagic(bytes) : isPngMagic(bytes);
        if (!magicOk) {
          problems.push(`ef_artwork(get ${art.id}/${variant}) 魔数校验失败`);
        }
      }
    }

    // Verify live read-only text->artwork projection when paired with a reading DB
    if (options.readingDb) {
      const charArt = pkg.index.artworks.find(
        (a) => a.group === "character" && a.kind === "portrait" && a.subject?.charId,
      );
      if (charArt?.subject?.charId) {
        const charQuery = charArt.subject.names?.CN ?? charArt.subject.names?.EN ?? charArt.subject.charId;
        const charRes = (await client.callTool({
          name: "ef_character",
          arguments: { name: charQuery, include: ["profile"] },
        })) as CallResult;
        const charText = charRes.content[0]?.text ?? "";
        if (charRes.isError) {
          problems.push(`ef_character(${charQuery}) 联动探针失败: ${charText.slice(0, 160)}`);
        } else if (!charText.includes(charArt.id)) {
          problems.push(`ef_character(${charQuery}) 未投影预期图片标识 ${charArt.id}`);
        } else {
          projectionChecked = true;
        }
      }
    }
  } finally {
    if (client) {
      await client.close().catch(() => undefined);
    }
    await removeScratch(scratchRoot);
  }

  return {
    ok: problems.length === 0,
    schema: "endfield-mcp-artwork-accept/1",
    tag: pkg.tag,
    generation: pkg.manifest.generation,
    manifestSha256,
    baselineTag: expectedBaselineTag,
    baselineManifestSha256: expectedBaselineSha,
    entry: entryLabel,
    pairingStatus,
    counts: {
      artworks: pkg.index.artworks.length,
      byGroup,
      parts: pkg.manifest.parts.length,
      reusedParts: coverage.totals.reusedParts,
      newParts: coverage.totals.newParts,
    },
    importOutcome: {
      baselineImported,
      objectsWritten,
      objectsReusedFromCas,
    },
    sampledGet,
    projectionChecked,
    elapsedMs: Math.round(performance.now() - t0),
    problems,
  };
}

function parseCliArgs(argv: readonly string[]): AcceptArtworkOptions & { out?: string } {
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
    } else if (arg === "--baseline-dir" && argv[i + 1]) {
      opts.baselineDir = argv[++i];
    } else if (arg === "--baseline-tag" && argv[i + 1]) {
      opts.baselineTag = argv[++i];
    } else if (arg === "--baseline-manifest-sha256" && argv[i + 1]) {
      opts.baselineManifestSha256 = argv[++i];
    } else if (arg === "--parts-dir" && argv[i + 1]) {
      opts.partsDirs.push(argv[++i]!);
    } else if (arg === "--reading-db" && argv[i + 1]) {
      opts.readingDb = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg.startsWith("--")) {
      throw new Error(`未知参数或缺少值：${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length !== 1) {
    throw new Error("用法：bun run accept:artwork -- <candidate-dir> [--baseline-dir <dir> | --no-baseline] [--parts-dir <dir>] [--reading-db <db>] [--out <file>]");
  }
  return {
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
    process.stderr.write(`accept:artwork error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
