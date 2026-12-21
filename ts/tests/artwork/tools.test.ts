import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { ArtworkAccess, evaluatePairingStatus } from "../../src/artwork/access.js";
import { ARTWORK_FILES, parseArtworkManifest } from "../../src/artwork/contract.js";
import {
  projectCharacterBasic,
  projectDocumentData,
  projectDocumentOutput,
  projectStoryPage,
} from "../../src/artwork/projection.js";
import { importArtwork } from "../../src/artwork/sync.js";
import { loadArtworkConfig } from "../../src/config.js";
import { bindCharacterStore } from "../../src/data/characters.js";
import { SnapshotStore } from "../../src/data/snapshotStore.js";
import { bindTextStore } from "../../src/data/texts.js";
import { bindWorldviewStore } from "../../src/data/worldview.js";
import { ReadingAccess } from "../../src/reading/access.js";
import { registerTools } from "../../src/tools/index.js";
import { FIXTURE_TAG, openPackage, rmTemp } from "../reading/helpers.js";
import { synthetic } from "../reading/synthetic.js";

const G1_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g1");

interface McpCallRes {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

async function callMcp(
  reading: ReadingAccess,
  artwork: ArtworkAccess | null,
  name: string,
  args: Record<string, unknown>,
): Promise<McpCallRes> {
  const client = new Client({ name: "artwork-test-client", version: "0" });
  const server = new McpServer({ name: "artwork-test-server", version: "0" });
  registerTools(server, reading, artwork);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return (await client.callTool({ name, arguments: args })) as McpCallRes;
  } finally {
    await client.close();
    await server.close();
  }
}

describe("artwork config & off-mode zero-touch", () => {
  test("loadArtworkConfig defaults to off and validates EF_ARTWORK_* env vars", () => {
    const def = loadArtworkConfig({});
    expect(def.mode).toBe("off");
    expect(def.includeOriginal).toBe(false);
    expect(def.cacheMb).toBe(512);
    expect(def.maxInlineBytes).toBe(3_670_016);
    expect(def.pin).toBeNull();

    expect(() => loadArtworkConfig({ EF_ARTWORK_MODE: "invalid" })).toThrow();
    expect(() => loadArtworkConfig({ EF_ARTWORK_PIN: "reading-1-r1" })).toThrow();
    const okPin = loadArtworkConfig({
      EF_ARTWORK_MODE: "sync",
      EF_ARTWORK_ORIGINAL: "1",
      EF_ARTWORK_PIN: "artwork-initial_1000-1_main_1000-1-r1",
    });
    expect(okPin.mode).toBe("sync");
    expect(okPin.includeOriginal).toBe(true);
    expect(okPin.pin).toBe("artwork-initial_1000-1_main_1000-1-r1");
  });

  test("EF_ARTWORK_MODE=off performs zero disk writes even on non-existent EF_ARTWORK_HOME", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ef-art-off-"));
    try {
      const missingHome = join(tmp, "never-created-artwork");
      const cfg = loadArtworkConfig({ EF_ARTWORK_MODE: "off", EF_ARTWORK_HOME: missingHome });
      const access = await ArtworkAccess.open({ config: cfg });
      expect(access.status.state).toBe("off");
      expect(existsSync(missingHome)).toBe(false);
      await access.close();
    } finally {
      rmTemp(tmp);
    }
  });
});

describe("ef_artwork MCP tool, pairing states, and read-only text projections", () => {
  test("list/get work under EF_STRUCTURED=1 without structuredContent, enforce size limits, and keep text cursors invariant", async () => {
    const work = mkdtempSync(join(tmpdir(), "ef-art-tools-"));
    const artHome = join(work, "artwork");
    const readingRoot = join(work, "reading-pkg");

    try {
      // 1. Open synthetic text snapshot first, then import G1 paired to its snapshot id -> verified
      const opened = await openPackage(readingRoot, {
        mutate: (db, snapshot) => {
          synthetic(db, snapshot);
        },
      });
      const reader = opened.reader;
      const store = new SnapshotStore(reader.db, reader.snapshot);
      bindTextStore(store);
      bindCharacterStore(store);
      bindWorldviewStore(store);
      const reading = ReadingAccess.ready(reader, FIXTURE_TAG, opened.manifest.database.bytes);

      // Copy G1 fixture and pair its readingPairing.readingSnapshot to the opened synthetic snapshot
      const g1PairedDir = join(work, "g1-paired");
      const { cpSync } = await import("node:fs");
      cpSync(G1_DIR, g1PairedDir, { recursive: true });
      const g1Manifest = parseArtworkManifest(
        JSON.parse(readFileSync(join(g1PairedDir, ARTWORK_FILES.manifest), "utf8")),
      );
      g1Manifest.readingPairing.readingSnapshot = reader.snapshot;
      writeFileSync(
        join(g1PairedDir, ARTWORK_FILES.manifest),
        `${JSON.stringify(g1Manifest, null, 2)}\n`,
      );
      await importArtwork(artHome, g1PairedDir, { includeOriginal: true });

      const artCfg = loadArtworkConfig({
        EF_ARTWORK_MODE: "sync",
        EF_ARTWORK_HOME: artHome,
        EF_ARTWORK_ORIGINAL: "1",
      });
      const artwork = await ArtworkAccess.open({
        config: artCfg,
        storyHome: join(work, "story-home"),
        reading,
      });

      try {
        expect(artwork.status.state).toBe("ready");
        expect(artwork.pairingStatus).toBe("verified");

        // 3. Mutual-exclusion & parameter validation
        const badList = await callMcp(reading, artwork, "ef_artwork", {
          action: "list",
          artwork_id: "art:character:portrait:chr_0000_fixture",
        });
        expect(badList.isError).toBe(true);

        const badGroupKind = await callMcp(reading, artwork, "ef_artwork", {
          action: "list",
          group: "sns",
          kind: "portrait",
        });
        expect(badGroupKind.isError).toBe(true);

        const badGet = await callMcp(reading, artwork, "ef_artwork", {
          action: "get",
          group: "character",
        });
        expect(badGet.isError).toBe(true);

        // 4. action="list" returns deterministic Markdown metadata and NO ImageContent
        const listed = await callMcp(reading, artwork, "ef_artwork", {
          action: "list",
          group: "character",
        });
        expect(listed.isError).toBeFalsy();
        expect(listed.structuredContent).toBeUndefined();
        expect(listed.content).toHaveLength(1);
        expect(listed.content[0]?.text).toContain("art:character:portrait:chr_0000_fixture");
        expect(listed.content[0]?.text).toContain("**verified**");

        // 5. action="get" under EF_STRUCTURED=1 MUST emit [TextContent, ImageContent] and NEVER structuredContent
        process.env.EF_STRUCTURED = "1";
        try {
          const got = await callMcp(reading, artwork, "ef_artwork", {
            action: "get",
            artwork_id: "art:character:portrait:chr_0000_fixture",
            variant: "large",
            expected_generation: g1Manifest.generation.slice(0, 12),
          });
          expect(got.isError).toBeFalsy();
          expect(got.structuredContent).toBeUndefined();
          expect(got.content).toHaveLength(2);
          expect(got.content[0]?.type).toBe("text");
          expect(got.content[1]?.type).toBe("image");
          expect(got.content[1]?.mimeType).toBe("image/webp");
          expect((got.content[1]?.data?.length ?? 0) > 10).toBe(true);

          // Wrong expected_generation -> isError: true
          const mismatch = await callMcp(reading, artwork, "ef_artwork", {
            action: "get",
            artwork_id: "art:character:portrait:chr_0000_fixture",
            expected_generation: "000000000000",
          });
          expect(mismatch.isError).toBe(true);
        } finally {
          delete process.env.EF_STRUCTURED;
        }

        // 6. Inline size ceiling guard (before disk read): set tiny maxInlineBytes=1024 -> original PNG rejected with isError: false
        const tinyArt = await ArtworkAccess.open({
          config: loadArtworkConfig({
            EF_ARTWORK_MODE: "sync",
            EF_ARTWORK_HOME: artHome,
            EF_ARTWORK_ORIGINAL: "1",
            EF_ARTWORK_MAX_INLINE_BYTES: "1024",
          }),
          reading,
          transport: "http",
        });
        try {
          const oversized = await callMcp(reading, tinyArt, "ef_artwork", {
            action: "get",
            artwork_id: "art:character:portrait:chr_0000_fixture",
            variant: "original",
          });
          expect(oversized.isError).toBeFalsy();
          expect(oversized.content).toHaveLength(1);
          expect(oversized.content[0]?.text).toContain("超过在线内联上限");
          expect(oversized.content[0]?.text).not.toContain(artHome); // HTTP must not leak host path
        } finally {
          await tinyArt.close();
        }

        // 7. Read-only projection invariance: ef_story text/cursor unchanged between off vs ready
        const offStory = await callMcp(reading, null, "ef_story", {
          kind: "mission",
          target: "m_synth",
        });
        const onStory = await callMcp(reading, artwork, "ef_story", {
          kind: "mission",
          target: "m_synth",
        });
        expect(onStory.content[0]?.text).toBe(offStory.content[0]?.text);

        // 8. Projection unit checks: character basic JSON keeps valid JSON & appends optional artwork field
        const charProj = projectCharacterBasic(
          {
            snapshot: reader.snapshot,
            kind: "basic",
            id: "chr_0000_fixture",
            lang: "CN",
            offset: 0,
            total: 1,
            next: null,
            rows: [],
          },
          artwork,
        );
        expect((charProj.artwork as { pairingStatus: string; ids: string[] }).pairingStatus).toBe(
          "verified",
        );
        expect((charProj.artwork as { ids: string[] }).ids).toContain(
          "art:character:portrait:chr_0000_fixture",
        );

        // Story SNS projection appends hint after pagination without modifying rows
        const storyProj = projectStoryPage(
          {
            snapshot: reader.snapshot,
            kind: "chat",
            target: "sns_fixture",
            lang: "CN",
            offset: 0,
            total: 1,
            next: null,
            rows: [{ kind: "sns", at: "1", mediaRefs: ["sns_fixture_img_1"] }] as never,
          },
          "正文 [图片消息 sns_fixture_img_1]",
          artwork,
        );
        expect(storyProj).toContain("art:sns:message_image:sns_fixture_img_1");

        // Document projection matches paired <image>...</image> and ignores <image=emoji>
        const docBase = {
          snapshot: reader.snapshot,
          kind: "lore" as const,
          target: "doc_1",
          lang: "CN",
          offset: 0,
          total: 1,
          next: null,
          rows: [],
          body: "图标 <image=emoji_1> 正文 <image>fm//Reading/reading_fixture_dual</image>",
          markdown: "# 文献\n\n图标 <image=emoji_1> 正文 <image>fm//Reading/reading_fixture_dual</image>",
        };
        const docProj = projectDocumentOutput(docBase, docBase.markdown, artwork);
        expect(docProj).toContain("art:reading:illustration:reading_fixture_dual_m");
        expect(docProj).toContain("art:reading:illustration:reading_fixture_dual_f");

        // JSON-serialized `text` document entry stays valid JSON and attaches artwork IDs
        const textDoc = projectDocumentData(
          {
            snapshot: reader.snapshot,
            kind: "text",
            target: "t_fixture_read_1",
            lang: null,
            offset: 0,
            total: 1,
            next: null,
            rows: [],
            translations: {
              CN: "<image>Reading/reading_fixture_plain</image>",
              EN: "<image>Reading/reading_fixture_plain</image>",
              JP: "<image>Reading/reading_fixture_plain</image>",
            },
          },
          artwork,
        );
        expect((textDoc.artwork as { ids: string[] }).ids).toContain(
          "art:reading:illustration:reading_fixture_plain",
        );
      } finally {
        await artwork.close();
        reading.close();
      }
    } finally {
      rmTemp(work);
    }
  });

  test("evaluatePairingStatus distinguishes verified, unverified, and conflict", () => {
    const manifest = parseArtworkManifest(
      JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.manifest), "utf8")),
    );
    const fakeGen = {
      dirName: "g1",
      dirPath: G1_DIR,
      tag: "artwork-initial_1000-1_main_1000-1-r1",
      generation: manifest.generation,
      manifest,
      index: JSON.parse(gunzipSync(readFileSync(join(G1_DIR, ARTWORK_FILES.indexGzip))).toString("utf8")),
      coverage: JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.coverage), "utf8")),
      synced: { generation: manifest.generation, tag: "t", entries: [] },
    };

    // Exact snapshot match -> verified
    expect(
      evaluatePairingStatus(fakeGen, {
        snapshot: manifest.readingPairing.readingSnapshot,
        indexes: null,
      }),
    ).toBe("verified");

    // Exact matchedIndexGroups match (single-db EF_STORY_DB mode) -> verified
    expect(
      evaluatePairingStatus(fakeGen, {
        snapshot: "0".repeat(64),
        indexes: { ...manifest.readingPairing.indexDigests },
      }),
    ).toBe("verified");

    // Missing index group -> unverified
    expect(
      evaluatePairingStatus(fakeGen, {
        snapshot: "0".repeat(64),
        indexes: {},
      }),
    ).toBe("unverified");

    // Conflicting digest -> conflict (prevents same-path-different-image misbinding)
    const badIndexes = { ...manifest.readingPairing.indexDigests };
    const firstKey = manifest.readingPairing.matchedIndexGroups[0];
    badIndexes[firstKey] = "f".repeat(64);
    expect(
      evaluatePairingStatus(fakeGen, {
        snapshot: "0".repeat(64),
        indexes: badIndexes,
      }),
    ).toBe("conflict");
  });
});
