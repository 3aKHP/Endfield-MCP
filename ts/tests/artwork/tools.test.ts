import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { ArtworkAccess, evaluatePairingStatus } from "../../src/artwork/access.js";
import { ARTWORK_FILES, ARTWORK_SCHEMA, parseArtworkManifest, type ArtworkEntry } from "../../src/artwork/contract.js";
import {
  MAX_PROJECTION_BYTES, projectCharacterBasic, projectDocumentData, projectDocumentOutput, projectStoryPage,
} from "../../src/artwork/projection.js";
import { objectPathFor, type InstalledArtworkGeneration } from "../../src/artwork/store.js";
import { importArtwork } from "../../src/artwork/sync.js";
import { loadArtworkConfig } from "../../src/config.js";
import { bindCharacterStore } from "../../src/data/characters.js";
import { SnapshotStore } from "../../src/data/snapshotStore.js";
import { bindTextStore } from "../../src/data/texts.js";
import { bindWorldviewStore } from "../../src/data/worldview.js";
import { ReadingAccess } from "../../src/reading/access.js";
import { registerTools } from "../../src/tools/index.js";
import { sanitizeHttpErrorMessage, withTool } from "../../src/tools/toolRuntime.js";
import { FIXTURE_TAG, openPackage, rmTemp } from "../reading/helpers.js";
import { synthetic } from "../reading/synthetic.js";

const G1_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g1");
const G2_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g2");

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

function makeFakeArtworkStub(opts: {
  charHits?: ArtworkEntry[];
  snsExact?: Map<string, ArtworkEntry[]>;
  readingKeyTag?: Map<string, ArtworkEntry[]>;
}): ArtworkAccess {
  return {
    status: { state: "ready", tag: "artwork-initial_1000-1_main_1000-1-r1", generation: "a".repeat(64), dirName: "g1", pairingStatus: "verified" },
    pairingStatus: "verified",
    findCharacterArtworks: () => opts.charHits ?? [],
    findSnsArtworks: (scene: string, at: string | number, rawRef: string, refIndex?: number) =>
      opts.snsExact?.get(`${scene}\x00${String(at)}\x00${refIndex ?? ""}\x00${rawRef}`) ?? [],
    findReadingByKeyAndTag: (k: string, tag: string) => opts.readingKeyTag?.get(`${k}\x00${tag.toLowerCase()}`) ?? [],
    findReadingByRichContentAndTag: () => [],
    findReadingByRichContentId: () => [],
    findReadingByRawTag: () => [],
    findReadingByTextKey: () => [],
  } as unknown as ArtworkAccess;
}

describe("artwork config, off-mode, configError & HTTP path redaction", () => {
  test("loadArtworkConfig defaults, validation, off zero-touch, and configError isolation", async () => {
    const def = loadArtworkConfig({});
    expect(def.mode).toBe("off");
    expect(def.includeOriginal).toBe(false);
    expect(def.cacheMb).toBe(512);
    expect(def.maxInlineBytes).toBe(3_670_016);
    expect(def.maxOriginalBytes).toBe(3_500_000);
    expect(def.pin).toBeNull();
    expect(() => loadArtworkConfig({ EF_ARTWORK_MODE: "invalid" })).toThrow();
    expect(() => loadArtworkConfig({ EF_ARTWORK_PIN: "reading-1-r1" })).toThrow();

    const tmp = mkdtempSync(join(tmpdir(), "ef-art-off-"));
    try {
      const missingHome = join(tmp, "never-created-artwork");
      const cfg = loadArtworkConfig({ EF_ARTWORK_MODE: "off", EF_ARTWORK_HOME: missingHome });
      const access = await ArtworkAccess.open({ config: cfg });
      expect(access.status.state).toBe("off");
      expect(existsSync(missingHome)).toBe(false);
      await access.close();

      const badCfg = { ...cfg, configError: "EF_ARTWORK_MODE 非法 (/srv/secret/cfg)" };
      const stdioBad = await ArtworkAccess.open({ config: badCfg, transport: "stdio" });
      expect(stdioBad.status.state).toBe("unavailable");
      expect(stdioBad.status.state === "unavailable" && stdioBad.status.reason).toContain("配置无效");

      const httpBad = await ArtworkAccess.open({ config: badCfg, transport: "http" });
      expect(httpBad.status.state).toBe("unavailable");
      if (httpBad.status.state === "unavailable") {
        expect(httpBad.status.reason).not.toContain("/srv/secret");
      }
    } finally {
      rmTemp(tmp);
    }
  });

  test("HTTP error redaction strips arbitrary Unix/Windows/UNC paths in runtime and toolRuntime", async () => {
    const samples = [
      "ENOENT: open '/memory/artwork/objects/aa/bb.webp'",
      "EACCES: open '/srv/data/my dir/state.json'",
      "failed reading /workspace/endfield/objects/cc.png",
      "stat /app/store/artwork.manifest.json failed",
      "open C:\\Users\\foo\\artwork\\a.png failed",
      'open "C:\\Users\\foo bar\\artwork\\a.png" failed',
      "open \\\\server\\share\\artwork\\a.png failed",
    ];
    for (const s of samples) {
      const out = sanitizeHttpErrorMessage(s);
      expect(out).not.toMatch(/\/memory\/|\/srv\/|\/workspace\/|\/app\/|C:\\|\\\\server\\/);
      expect(out).toContain("<本地存储>");
    }
    expect(sanitizeHttpErrorMessage("请求 https://endfield.wiki.gg/api.php 超时")).toBe(
      "请求 https://endfield.wiki.gg/api.php 超时",
    );

    // toolRuntime generic catch redacts fs/errno errors over HTTP
    const prevTransport = process.env.EF_TRANSPORT;
    process.env.EF_TRANSPORT = "http";
    try {
      const wrapped = withTool("ef_test", () => {
        const err = new Error("EACCES: open '/memory/artwork/secret.png'") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      });
      const res = await wrapped({});
      expect(res.isError).toBe(true);
      const txt = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(txt).not.toContain("/memory/artwork");
      expect(txt).toContain("服务端日志");
    } finally {
      if (prevTransport === undefined) delete process.env.EF_TRANSPORT;
      else process.env.EF_TRANSPORT = prevTransport;
    }

    const tmp = mkdtempSync(join(tmpdir(), "ef-art-http-redact-"));
    try {
      const badHome = join(tmp, "corrupt-store");
      mkdirSync(badHome, { recursive: true });
      writeFileSync(join(badHome, ".store-kind"), "artwork\n");
      writeFileSync(join(badHome, "state.json"), "{corrupt");
      const httpAcc = await ArtworkAccess.open({
        config: loadArtworkConfig({ EF_ARTWORK_MODE: "sync", EF_ARTWORK_HOME: badHome }),
        transport: "http",
      });
      expect(httpAcc.status.state).toBe("unavailable");
      if (httpAcc.status.state === "unavailable") {
        expect(httpAcc.status.reason).not.toContain(badHome);
        expect(httpAcc.status.reason).toContain("服务端日志");
      }
    } finally {
      rmTemp(tmp);
    }
  });
});

describe("ef_artwork MCP tool, pin/scope/size hardening, and text projections", () => {
  test("list/get, EF_ARTWORK_MAX_ORIGINAL_BYTES, expected_generation, projections, and cursor invariance", async () => {
    const work = mkdtempSync(join(tmpdir(), "ef-art-tools-"));
    const artHome = join(work, "artwork");
    const readingRoot = join(work, "reading-pkg");

    try {
      const opened = await openPackage(readingRoot, { mutate: (db, snapshot) => synthetic(db, snapshot) });
      const reader = opened.reader;
      const store = new SnapshotStore(reader.db, reader.snapshot);
      bindTextStore(store);
      bindCharacterStore(store);
      bindWorldviewStore(store);
      const reading = ReadingAccess.ready(reader, FIXTURE_TAG, opened.manifest.database.bytes);

      const g1PairedDir = join(work, "g1-paired");
      cpSync(G1_DIR, g1PairedDir, { recursive: true });
      const g1Manifest = parseArtworkManifest(
        JSON.parse(readFileSync(join(g1PairedDir, ARTWORK_FILES.manifest), "utf8")),
      );
      g1Manifest.readingPairing.readingSnapshot = reader.snapshot;
      writeFileSync(join(g1PairedDir, ARTWORK_FILES.manifest), `${JSON.stringify(g1Manifest, null, 2)}\n`);
      await importArtwork(artHome, g1PairedDir, { includeOriginal: true });

      const artCfg = loadArtworkConfig({
        EF_ARTWORK_MODE: "sync",
        EF_ARTWORK_HOME: artHome,
        EF_ARTWORK_ORIGINAL: "1",
      });
      const artwork = await ArtworkAccess.open({ config: artCfg, storyHome: join(work, "story-home"), reading });

      try {
        expect(artwork.status.state).toBe("ready");
        expect(artwork.pairingStatus).toBe("verified");

        // Mutual exclusion & blank/whitespace/non-hex/short expected_generation rejected
        expect((await callMcp(reading, artwork, "ef_artwork", { action: "list", artwork_id: "x" })).isError).toBe(true);
        expect((await callMcp(reading, artwork, "ef_artwork", { action: "list", group: "sns", kind: "portrait" })).isError).toBe(true);
        expect((await callMcp(reading, artwork, "ef_artwork", { action: "get", group: "character" })).isError).toBe(true);
        for (const badGen of ["", "   ", "not-hex!", "abc12"]) {
          const r = await callMcp(reading, artwork, "ef_artwork", {
            action: "get",
            artwork_id: "art:character:portrait:chr_0000_fixture",
            expected_generation: badGen,
          });
          expect(r.isError).toBe(true);
          expect(r.content[0]?.text).toContain("expected_generation");
        }

        // list + get under EF_STRUCTURED=1 MUST omit structuredContent
        process.env.EF_STRUCTURED = "1";
        try {
          const listed = await callMcp(reading, artwork, "ef_artwork", { action: "list", group: "character" });
          expect(listed.isError).toBeFalsy();
          expect(listed.structuredContent).toBeUndefined();
          expect(listed.content[0]?.text).toContain("art:character:portrait:chr_0000_fixture");

          const got = await callMcp(reading, artwork, "ef_artwork", {
            action: "get",
            artwork_id: "art:character:portrait:chr_0000_fixture",
            variant: "large",
            expected_generation: g1Manifest.generation.slice(0, 12),
          });
          expect(got.isError).toBeFalsy();
          expect(got.structuredContent).toBeUndefined();
          expect(got.content).toHaveLength(2);
          expect(got.content[1]?.type).toBe("image");
          expect(got.content[1]?.mimeType).toBe("image/webp");

          const mismatch = await callMcp(reading, artwork, "ef_artwork", {
            action: "get",
            artwork_id: "art:character:portrait:chr_0000_fixture",
            expected_generation: "000000000000",
          });
          expect(mismatch.isError).toBe(true);
        } finally {
          delete process.env.EF_STRUCTURED;
        }

        // EF_ARTWORK_MAX_ORIGINAL_BYTES rejects original PNG before reading (even with large maxInlineBytes)
        const origCapArt = await ArtworkAccess.open({
          config: loadArtworkConfig({ EF_ARTWORK_MODE: "sync", EF_ARTWORK_HOME: artHome, EF_ARTWORK_ORIGINAL: "1", EF_ARTWORK_MAX_ORIGINAL_BYTES: "1024" }),
          reading,
          transport: "http",
        });
        try {
          const oversized = await callMcp(reading, origCapArt, "ef_artwork", { action: "get", artwork_id: "art:character:portrait:chr_0000_fixture", variant: "original" });
          expect(oversized.isError).toBeFalsy();
          expect(oversized.content[0]?.text).toContain("超过在线内联上限");
          expect(oversized.content[0]?.text).not.toContain(artHome);
        } finally {
          await origCapArt.close();
        }

        // Character basic + SNS numeric `at` + standalone `scene`
        const charProj = projectCharacterBasic({ snapshot: reader.snapshot, kind: "basic", id: "chr_0000_fixture", lang: "CN", offset: 0, total: 1, next: null, rows: [] }, artwork);
        expect((charProj.artwork as { ids: string[] }).ids).toContain("art:character:portrait:chr_0000_fixture");

        const snsNumeric = projectStoryPage(
          { snapshot: reader.snapshot, kind: "scene", target: "sns_fixture", lang: "CN", offset: 0, total: 1, next: null, rows: [{ kind: "line", at: 1, mediaRefs: ["sns_fixture_img_1"] }] },
          "正文 [图片消息 sns_fixture_img_1]",
          artwork,
        );
        expect(snsNumeric).toContain("art:sns:message_image:sns_fixture_img_1");

        // Document `lore` paired tag, ignores <image=emoji>, and linear-time ReDoS safety (< 50 ms)
        const docBase = {
          snapshot: reader.snapshot, kind: "lore" as const, target: "doc_1", lang: "CN", offset: 0, total: 1, next: null, rows: [],
          body: "图标 <image=emoji_1> 正文 <image>fm//Reading/reading_fixture_dual</image>",
          markdown: "# 文献\n\n图标 <image=emoji_1> 正文 <image>fm//Reading/reading_fixture_dual</image>",
        };
        const docProj = projectDocumentOutput(docBase, docBase.markdown, artwork);
        expect(docProj).toContain("art:reading:illustration:reading_fixture_dual_m");
        expect(docProj).toContain("art:reading:illustration:reading_fixture_dual_f");

        const redos = `<image${" ".repeat(50_000)}`;
        const t0 = performance.now();
        projectDocumentOutput({ ...docBase, body: redos, markdown: redos }, redos, artwork);
        expect(performance.now() - t0).toBeLessThan(50);

        // Document textKey isolation: unrelated textKey with matching rawTag MUST NOT bleed
        expect(projectDocumentData({ snapshot: reader.snapshot, kind: "text", target: "t_unrelated_key", lang: null, offset: 0, total: 1, next: null, rows: [], translations: { CN: "<image>Reading/reading_fixture_plain</image>" } }, artwork).artwork).toBeUndefined();
        expect(projectDocumentData({ snapshot: reader.snapshot, kind: "scene", target: "sc_other", lang: "CN", offset: 0, total: 1, next: null, rows: [{ k: "t_unrelated_key", body: "<image>Reading/reading_fixture_plain</image>" }] }, artwork).artwork).toBeUndefined();
        const matchedText = projectDocumentData({ snapshot: reader.snapshot, kind: "text", target: "t_fixture_read_1", lang: null, offset: 0, total: 1, next: null, rows: [], translations: { CN: "<image>Reading/reading_fixture_plain</image>" } }, artwork);
        expect((matchedText.artwork as { ids: string[] }).ids).toContain("art:reading:illustration:reading_fixture_plain");

        // Cursor & output invariance across off / unavailable / g1 / g2
        const unavailArt = await ArtworkAccess.open({
          config: loadArtworkConfig({ EF_ARTWORK_MODE: "sync", EF_ARTWORK_HOME: join(work, "missing-art") }),
          reading,
        });
        await importArtwork(artHome, G2_DIR);
        const g2Art = await ArtworkAccess.open({ config: artCfg, reading });
        try {
          const results = await Promise.all(
            [null, unavailArt, artwork, g2Art].map((a) =>
              callMcp(reading, a, "ef_story", { kind: "mission", target: "tmain1" }),
            ),
          );
          for (const res of results.slice(1)) {
            expect(res.content[0]?.text).toBe(results[0]!.content[0]?.text);
            expect(res.structuredContent?.next).toBe(results[0]!.structuredContent?.next);
          }
        } finally {
          await unavailArt.close();
          await g2Art.close();
        }
      } finally {
        await artwork.close();
        reading.close();
      }
    } finally {
      rmTemp(work);
    }
  });

  test("EF_ARTWORK_PIN binds non-current generation and reports unavailable when missing", async () => {
    const work = mkdtempSync(join(tmpdir(), "ef-art-pin-"));
    const artHome = join(work, "artwork");
    try {
      const g1Manifest = parseArtworkManifest(JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.manifest), "utf8")));
      const g2Manifest = parseArtworkManifest(JSON.parse(readFileSync(join(G2_DIR, ARTWORK_FILES.manifest), "utf8")));
      await importArtwork(artHome, G1_DIR);
      await importArtwork(artHome, G2_DIR);

      const cur = await ArtworkAccess.open({
        config: loadArtworkConfig({ EF_ARTWORK_MODE: "sync", EF_ARTWORK_HOME: artHome }),
      });
      expect(cur.status.state === "ready" && cur.status.generation).toBe(g2Manifest.generation);
      await cur.close();

      const pinned = await ArtworkAccess.open({
        config: loadArtworkConfig({
          EF_ARTWORK_MODE: "sync",
          EF_ARTWORK_HOME: artHome,
          EF_ARTWORK_PIN: "artwork-initial_1000-1_main_1000-1-r1",
        }),
      });
      expect(pinned.status.state).toBe("ready");
      if (pinned.status.state === "ready") expect(pinned.status.generation).toBe(g1Manifest.generation);
      await pinned.close();

      const missingPin = await ArtworkAccess.open({
        config: loadArtworkConfig({
          EF_ARTWORK_MODE: "sync",
          EF_ARTWORK_HOME: artHome,
          EF_ARTWORK_PIN: "artwork-initial_9999-1_main_9999-1-r1",
        }),
      });
      expect(missingPin.status.state).toBe("unavailable");
      if (missingPin.status.state === "unavailable") {
        expect(missingPin.status.reason).toContain("EF_ARTWORK_PIN");
        expect(missingPin.status.retryHint).toContain("artwork sync --pin");
      }
    } finally {
      rmTemp(work);
    }
  });

  test("syncedScopeKeys blocks unsynced lingering CAS objects and bounded read rejects oversized files", async () => {
    const work = mkdtempSync(join(tmpdir(), "ef-art-scope-"));
    const fullHome = join(work, "full");
    const partialHome = join(work, "partial");
    try {
      await importArtwork(fullHome, G1_DIR);
      await importArtwork(partialHome, G1_DIR, { groups: ["character"] });

      const index = JSON.parse(gunzipSync(readFileSync(join(G1_DIR, ARTWORK_FILES.indexGzip))).toString("utf8"));
      const snsArt = index.artworks.find((a: ArtworkEntry) => a.group === "sns") as ArtworkEntry;
      const charArt = index.artworks.find((a: ArtworkEntry) => a.group === "character") as ArtworkEntry;
      const snsObjSrc = objectPathFor(fullHome, snsArt.variants.large.sha256, snsArt.variants.large.mime);
      const snsObjDst = objectPathFor(partialHome, snsArt.variants.large.sha256, snsArt.variants.large.mime);
      mkdirSync(join(partialHome, "objects", snsArt.variants.large.sha256.slice(0, 2)), { recursive: true });
      cpSync(snsObjSrc, snsObjDst);

      const partial = await ArtworkAccess.open({
        config: loadArtworkConfig({ EF_ARTWORK_MODE: "sync", EF_ARTWORK_HOME: partialHome, EF_ARTWORK_MAX_INLINE_BYTES: "1024" }),
      });
      try {
        expect(partial.listArtworks({ group: "sns" }).items[0]?.readyVariants.large).toBe(false);
        const unsynced = await partial.getArtworkImage({ artworkId: snsArt.id, variant: "large" });
        expect(unsynced.ok).toBe(false);
        if (!unsynced.ok) {
          expect(unsynced.isError).toBe(false);
          expect(unsynced.message).toContain("尚未同步");
        }

        const charObj = objectPathFor(partialHome, charArt.variants.large.sha256, charArt.variants.large.mime);
        writeFileSync(charObj, Buffer.alloc(2048, 0x41));
        const oversizedActual = await partial.getArtworkImage({ artworkId: charArt.id, variant: "large" });
        expect(oversizedActual.ok).toBe(false);
        if (!oversizedActual.ok) expect(oversizedActual.isError).toBe(true);

        rmSync(charObj);
        const missingSynced = await partial.getArtworkImage({ artworkId: charArt.id, variant: "large" });
        expect(missingSynced.ok).toBe(false);
        if (!missingSynced.ok) {
          expect(missingSynced.isError).toBe(true);
          expect(missingSynced.message).toContain("缺失或损坏");
        }
      } finally {
        await partial.close();
      }
    } finally {
      rmTemp(work);
    }
  });

  test("SNS refIndex precision, JSON projection 1500B UTF-8 cap, and evaluatePairingStatus", () => {
    const mkEntry = (id: string, title: string): ArtworkEntry => ({ id, title } as ArtworkEntry);
    const stub = makeFakeArtworkStub({
      charHits: Array.from({ length: 12 }, (_, i) => mkEntry(`art:character:portrait:${"x".repeat(160)}_${i}`, `T${i}`)),
      snsExact: new Map([
        ["sns_multi\x0042\x000\x00img_a", [mkEntry("art:sns:first", "图一")]],
        ["sns_multi\x0042\x001\x00img_b", [mkEntry("art:sns:second", "图二")]],
      ]),
      readingKeyTag: new Map([
        ["k_big\x00tag_big", Array.from({ length: 12 }, (_, i) => mkEntry(`art:reading:illustration:${"y".repeat(160)}_${i}`, `R${i}`))],
      ]),
    });

    const md = projectStoryPage(
      { snapshot: "s", kind: "chat", target: "sns_multi", lang: "CN", offset: 0, total: 1, next: null, rows: [{ kind: "line", at: 42, mediaRefs: ["img_a", "img_b"] }] },
      "body",
      stub,
    );
    expect(md.indexOf("art:sns:first")).toBeGreaterThan(-1);
    expect(md.indexOf("art:sns:second")).toBeGreaterThan(md.indexOf("art:sns:first"));
    expect(
      projectStoryPage(
        { snapshot: "s", kind: "chat", target: "sns_multi", lang: "CN", offset: 0, total: 1, next: null, rows: [{ kind: "line", at: 42, mediaRefs: ["img_b", "img_a"] }] },
        "body",
        stub,
      ),
    ).toBe("body");

    const charArt = projectCharacterBasic(
      { snapshot: "s", kind: "basic", id: "chr_big", lang: "CN", offset: 0, total: 1, next: null, rows: [] },
      stub,
    ).artwork as { ids: string[]; truncated?: boolean; hint?: string };
    expect(charArt.truncated).toBe(true);
    expect(charArt.hint).toBeTruthy();
    expect(charArt.ids.length).toBeLessThan(12);
    expect(new TextEncoder().encode(JSON.stringify(charArt)).length).toBeLessThanOrEqual(MAX_PROJECTION_BYTES);

    const docArt = projectDocumentData(
      { snapshot: "s", kind: "text", target: "k_big", lang: null, offset: 0, total: 1, next: null, rows: [], translations: { CN: "<image>tag_big</image>" } },
      stub,
    ).artwork as { ids: string[]; truncated?: boolean; hint?: string };
    expect(docArt.truncated).toBe(true);
    expect(docArt.hint).toBeTruthy();
    expect(docArt.ids.length).toBeLessThan(12);
    expect(new TextEncoder().encode(JSON.stringify(docArt)).length).toBeLessThanOrEqual(MAX_PROJECTION_BYTES);

    // evaluatePairingStatus (full InstalledArtworkGeneration typing)
    const manifest = parseArtworkManifest(JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.manifest), "utf8")));
    const fakeGen: InstalledArtworkGeneration = {
      dirName: "g1",
      dir: G1_DIR,
      tag: "artwork-initial_1000-1_main_1000-1-r1",
      generation: manifest.generation,
      manifest,
      index: JSON.parse(gunzipSync(readFileSync(join(G1_DIR, ARTWORK_FILES.indexGzip))).toString("utf8")),
      coverage: JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.coverage), "utf8")),
      synced: { schema: ARTWORK_SCHEMA, generation: manifest.generation, tag: "artwork-initial_1000-1_main_1000-1-r1", entries: [] },
    };
    expect(evaluatePairingStatus(fakeGen, { snapshot: manifest.readingPairing.readingSnapshot, indexes: null })).toBe("verified");
    expect(evaluatePairingStatus(fakeGen, { snapshot: "0".repeat(64), indexes: { ...manifest.readingPairing.indexDigests } })).toBe("verified");
    expect(evaluatePairingStatus(fakeGen, { snapshot: "0".repeat(64), indexes: {} })).toBe("unverified");
    const badIndexes = { ...manifest.readingPairing.indexDigests };
    badIndexes[manifest.readingPairing.matchedIndexGroups[0]!] = "f".repeat(64);
    expect(evaluatePairingStatus(fakeGen, { snapshot: "0".repeat(64), indexes: badIndexes })).toBe("conflict");
  });
});
