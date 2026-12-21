/**
 * Process-level runtime access to installed artwork assets (`efdp-artwork/v1`).
 *
 * Mirrors `ReadingAccess`: opened once at process startup in `server.ts`,
 * holds a persistent cross-process read lease for the life of the process, and
 * degrades safely on any initialization error so text tools and `/health` are
 * never disrupted. When `EF_ARTWORK_MODE=off`, touches zero files and zero
 * network endpoints.
 */
import { existsSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ARTWORK_LARGE_WARN_BYTES,
  DEFAULT_ARTWORK_MAX_ORIGINAL_BYTES,
  type ArtworkConfig,
  type Transport,
} from "../config.js";
import type { ReadingAccess } from "../reading/access.js";
import { createLogger } from "../utils/log.js";
import { hasValidImageMagic, sha256Hex, type ArtworkEntry, type ArtworkVariantName } from "./contract.js";
import { acquireArtworkLease, type ArtworkLeaseHandle } from "./leases.js";
import {
  evaluatePairingStatus,
  readProvenanceFromReading,
  type PairingStatus,
  type ReadingProvenanceInfo,
} from "./pairing.js";
import { compareArtworksForList, matchesArtworkQuery } from "./query.js";
import {
  loadInstalledGeneration,
  objectPathFor,
  readArtworkState,
  type InstalledArtworkGeneration,
} from "./store.js";
import {
  assertDistinctStorePaths,
  assertNotSymlink,
  assertStoreKind,
  lstatNotSymlink,
} from "./storeKind.js";

export { evaluatePairingStatus, readProvenanceFromReading, type PairingStatus, type ReadingProvenanceInfo };

const log = createLogger("ef.artwork");
const EXPECTED_GENERATION_RE = /^[a-f0-9]{6,64}$/i;
const HTTP_CONFIG_ERROR = "图片模块配置无效，请检查服务端环境变量配置。";
const HTTP_STORAGE_INIT_ERROR = "本地图片存储初始化失败，请检查服务端日志或联系管理员。";
const HTTP_STORAGE_READ_ERROR = "本地图片存储读取失败，请检查服务端日志或联系管理员。";

export type ArtworkRuntimeState =
  | { state: "off" }
  | { state: "unavailable"; reason: string; retryHint: string }
  | { state: "ready"; tag: string; generation: string; dirName: string; pairingStatus: PairingStatus };

export interface ArtworkListFilter {
  group?: "all" | "character" | "sns" | "reading";
  kind?: "portrait" | "potential" | "message_image" | "illustration";
  query?: string;
  limit?: number;
  offset?: number;
}

export interface ArtworkListItem {
  entry: ArtworkEntry;
  readyVariants: Record<ArtworkVariantName, boolean>;
}

export interface ArtworkListResponse {
  tag: string;
  generation: string;
  pairingStatus: PairingStatus;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  items: ArtworkListItem[];
}

export type ArtworkGetOutcome =
  | {
      ok: true;
      entry: ArtworkEntry;
      variant: ArtworkVariantName;
      mime: "image/webp" | "image/png";
      bytes: number;
      base64: string;
      largeWarning: boolean;
      generation: string;
      tag: string;
    }
  | { ok: false; isError: boolean; message: string };

const getFail = (isError: boolean, message: string): ArtworkGetOutcome => ({ ok: false, isError, message });

function pushUnique(map: Map<string, ArtworkEntry[]>, key: string, art: ArtworkEntry): void {
  const list = map.get(key) ?? [];
  if (!list.includes(art)) list.push(art);
  map.set(key, list);
}

function formatByteLimit(bytes: number): string {
  return bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(2)} MiB` : `${Math.round(bytes / 1024)} KB`;
}

/** Find the best installed generation directory matching `pin` (exact tag, dirName, or generation hex prefix). */
async function findPinnedDirName(
  home: string,
  pin: string,
  preferredDirs: Array<string | null | undefined>,
): Promise<string | null> {
  const genRoot = join(home, "generations");
  await assertNotSymlink(genRoot, "generations");
  let names: string[];
  try {
    names = await readdir(genRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
  const pinLower = pin.toLowerCase();
  const matches: Array<{ gen: InstalledArtworkGeneration; maxSyncedAt: number }> = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const gen = await loadInstalledGeneration(home, name);
    if (!gen) continue;
    if (gen.tag === pin || gen.dirName === pin || gen.generation.toLowerCase().startsWith(pinLower)) {
      const maxSyncedAt = gen.synced.entries.reduce((m, e) => (e.syncedAt > m ? e.syncedAt : m), 0);
      matches.push({ gen, maxSyncedAt });
    }
  }
  if (matches.length === 0) return null;
  for (const preferred of preferredDirs) {
    if (!preferred) continue;
    const hit = matches.find((m) => m.gen.dirName === preferred);
    if (hit) return hit.gen.dirName;
  }
  matches.sort((a, b) => b.maxSyncedAt - a.maxSyncedAt || b.gen.dirName.localeCompare(a.gen.dirName));
  return matches[0]!.gen.dirName;
}

/** Bounded CAS read: checks `lstat` + `fh.stat().size <= maxBytes` before allocating, and reads at most `maxBytes + 1`. */
async function readBoundedCasFile(
  objPath: string,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "enoent" | "oversized" | "not_file" }> {
  const info = await lstatNotSymlink(objPath);
  if (!info) return { ok: false, reason: "enoent" };
  if (!info.isFile()) return { ok: false, reason: "not_file" };
  const fh = await open(objPath, "r");
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, reason: "not_file" };
    if (st.size > maxBytes) return { ok: false, reason: "oversized" };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maxBytes) return { ok: false, reason: "oversized" };
    }
    return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, offset) };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export class ArtworkAccess {
  readonly status: ArtworkRuntimeState;
  private readonly sortedArtworks: ArtworkEntry[] = [];
  private readonly byId = new Map<string, ArtworkEntry>();
  private readonly byCharId = new Map<string, ArtworkEntry[]>();
  private readonly bySnsExact = new Map<string, ArtworkEntry[]>();
  private readonly bySnsNode = new Map<string, Array<{ refIndex: number; entry: ArtworkEntry }>>();
  private readonly byReadingTag = new Map<string, ArtworkEntry[]>();
  private readonly byReadingKey = new Map<string, ArtworkEntry[]>();
  private readonly byReadingKeyAndTag = new Map<string, ArtworkEntry[]>();
  private readonly byReadingRich = new Map<string, ArtworkEntry[]>();
  private readonly byReadingRichAndTag = new Map<string, ArtworkEntry[]>();
  private readonly syncedScopeKeys = new Set<string>();

  private constructor(
    private readonly config: ArtworkConfig,
    private readonly transport: Transport,
    status: ArtworkRuntimeState,
    private readonly installed: InstalledArtworkGeneration | null,
    private lease: ArtworkLeaseHandle | null,
  ) {
    this.status = status;
    if (!installed) return;
    for (const s of installed.synced.entries) this.syncedScopeKeys.add(`${s.group}:${s.variant}`);
    this.sortedArtworks = [...installed.index.artworks].sort(compareArtworksForList);
    for (const art of this.sortedArtworks) {
      this.byId.set(art.id, art);
      for (const ref of art.references) {
        if (ref.scheme === "character_id") {
          pushUnique(this.byCharId, ref.charId, art);
        } else if (ref.scheme === "sns_node") {
          pushUnique(this.bySnsExact, `${ref.scene}\0${ref.at}\0${ref.refIndex}\0${ref.rawRef}`, art);
          const looseKey = `${ref.scene}\0${ref.at}\0${ref.rawRef}`;
          const list = this.bySnsNode.get(looseKey) ?? [];
          list.push({ refIndex: ref.refIndex, entry: art });
          this.bySnsNode.set(looseKey, list);
        } else if (ref.scheme === "reading_tag") {
          const tagLower = ref.rawTag.trim().toLowerCase();
          pushUnique(this.byReadingTag, tagLower, art);
          pushUnique(this.byReadingKey, ref.textKey, art);
          pushUnique(this.byReadingKeyAndTag, `${ref.textKey}\0${tagLower}`, art);
          pushUnique(this.byReadingRich, ref.richContentId, art);
          pushUnique(this.byReadingRichAndTag, `${ref.richContentId}\0${tagLower}`, art);
        }
      }
    }
    for (const list of this.bySnsNode.values()) list.sort((a, b) => a.refIndex - b.refIndex);
  }

  /** Disabled stub (`EF_ARTWORK_MODE=off`) — zero disk I/O, zero network. */
  static off(config: ArtworkConfig, transport: Transport = "stdio"): ArtworkAccess {
    return new ArtworkAccess(config, transport, { state: "off" }, null, null);
  }

  private static unavailable(
    config: ArtworkConfig,
    transport: Transport,
    reason: string,
    retryHint: string,
  ): ArtworkAccess {
    return new ArtworkAccess(config, transport, { state: "unavailable", reason, retryHint }, null, null);
  }

  /** Open and bind one artwork generation for the life of the process. Never throws. */
  static async open(options: {
    config: ArtworkConfig;
    storyHome?: string;
    reading?: ReadingAccess | null;
    transport?: Transport;
  }): Promise<ArtworkAccess> {
    const { config } = options;
    const transport = options.transport ?? "stdio";

    if (config.configError) {
      log("WARN", `图片模块配置无效，已降级为不可用（不影响文本工具）：${config.configError}`);
      return ArtworkAccess.unavailable(
        config,
        transport,
        transport === "http" ? HTTP_CONFIG_ERROR : `图片模块配置无效：${config.configError}`,
        "检查 EF_ARTWORK_* 环境变量并重启服务",
      );
    }
    if (config.mode === "off") return ArtworkAccess.off(config, transport);
    if (config.mode === "ondemand") {
      log("WARN", "EF_ARTWORK_MODE=ondemand（阶段 B 按需 206 冷读）尚未开放，本次将仅使用本地已同步资产（等价于 sync 模式）");
    }

    try {
      if (options.storyHome) await assertDistinctStorePaths(options.storyHome, config.home);
      if (!existsSync(config.home)) {
        return ArtworkAccess.unavailable(config, transport, "尚未同步或导入本地图片资产", "endfield-mcp artwork sync");
      }
      await assertStoreKind(config.home, "artwork", { create: false });
      const state = await readArtworkState(config.home);

      let targetDir: string | null = null;
      if (config.pin) {
        targetDir = await findPinnedDirName(config.home, config.pin, [state?.current, state?.previous]);
        if (!targetDir) {
          return ArtworkAccess.unavailable(
            config,
            transport,
            `已通过 EF_ARTWORK_PIN 锁定图片代际「${config.pin}」，但本地尚未安装匹配的代际`,
            `endfield-mcp artwork sync --pin ${config.pin}`,
          );
        }
      } else {
        if (!state?.current) {
          return ArtworkAccess.unavailable(config, transport, "图片资产目录中尚无已激活代际", "endfield-mcp artwork sync");
        }
        targetDir = state.current;
      }

      const lease = await acquireArtworkLease(config.home, targetDir);
      const installed = await loadInstalledGeneration(config.home, targetDir);
      if (!installed) {
        await lease.release().catch(() => undefined);
        return ArtworkAccess.unavailable(config, transport, "当前图片代际目录不完整或校验失败", "endfield-mcp artwork verify");
      }

      const pairingStatus = evaluatePairingStatus(installed, readProvenanceFromReading(options.reading ?? null));
      return new ArtworkAccess(
        config,
        transport,
        { state: "ready", tag: installed.tag, generation: installed.generation, dirName: installed.dirName, pairingStatus },
        installed,
        lease,
      );
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      log("WARN", `图片模块初始化失败，已降级为不可用（不影响文本工具）：${rawMsg}`);
      return ArtworkAccess.unavailable(
        config,
        transport,
        transport === "http" ? HTTP_STORAGE_INIT_ERROR : rawMsg,
        "endfield-mcp artwork status",
      );
    }
  }

  get available(): boolean { return this.status.state === "ready" && this.installed !== null; }
  get pairingStatus(): PairingStatus { return this.status.state === "ready" ? this.status.pairingStatus : "unverified"; }
  get mode(): ArtworkConfig["mode"] { return this.config.mode; }
  get isHttp(): boolean { return this.transport === "http"; }

  async close(): Promise<void> {
    if (!this.lease) return;
    const handle = this.lease;
    this.lease = null;
    await handle.release().catch(() => undefined);
  }

  private isVariantReady(art: ArtworkEntry, variant: ArtworkVariantName): boolean {
    if (!this.installed) return false;
    if (variant === "original" && !this.config.includeOriginal) return false;
    if (!this.syncedScopeKeys.has(`${art.group}:${variant}`)) return false;
    const v = art.variants[variant];
    return existsSync(objectPathFor(this.config.home, v.sha256, v.mime));
  }

  /** List matching artworks with deterministic ordering and pagination. */
  listArtworks(filter: ArtworkListFilter = {}): ArtworkListResponse {
    if (!this.installed || this.status.state !== "ready") throw Error("图片资产当前不可用");
    const group = filter.group ?? "all";
    const kind = filter.kind;
    const q = filter.query?.trim().toLowerCase() ?? "";
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 50);
    const offset = Math.max(filter.offset ?? 0, 0);
    const matched = this.sortedArtworks.filter(
      (art) => (group === "all" || art.group === group) && (!kind || art.kind === kind) && matchesArtworkQuery(art, q),
    );
    const items = matched.slice(offset, offset + limit).map((entry) => ({
      entry,
      readyVariants: {
        preview: this.isVariantReady(entry, "preview"),
        large: this.isVariantReady(entry, "large"),
        original: this.isVariantReady(entry, "original"),
      },
    }));
    return {
      tag: this.status.tag,
      generation: this.status.generation,
      pairingStatus: this.status.pairingStatus,
      total: matched.length,
      offset,
      limit,
      nextOffset: offset + items.length < matched.length ? offset + items.length : null,
      items,
    };
  }

  /** Fetch one verified image variant for `ef_artwork(action="get")`. */
  async getArtworkImage(params: {
    artworkId: string;
    variant?: ArtworkVariantName;
    expectedGeneration?: string;
  }): Promise<ArtworkGetOutcome> {
    if (this.status.state === "off") {
      return getFail(false, "图片资产功能当前处于关闭状态（EF_ARTWORK_MODE=off）。如需启用，请先执行 `endfield-mcp artwork sync` 并在配置中设置 `EF_ARTWORK_MODE=sync`。");
    }
    if (this.status.state === "unavailable" || !this.installed) {
      const reason = this.status.state === "unavailable" ? this.status.reason : "未初始化";
      const hint = this.status.state === "unavailable" ? this.status.retryHint : "endfield-mcp artwork sync";
      return getFail(false, `图片资产暂不可用：${reason}。请先执行 \`${hint}\`。`);
    }
    if (params.expectedGeneration !== undefined) {
      const exp = params.expectedGeneration.trim().toLowerCase();
      if (!EXPECTED_GENERATION_RE.test(exp)) {
        return getFail(true, "参数无效：expected_generation 必须是 6–64 位十六进制代际标识或其前缀（不能包含空白或非十六进制字符）。");
      }
      if (!this.status.generation.startsWith(exp)) {
        return getFail(true, `预期代际不匹配：期望前缀「${params.expectedGeneration}」，当前激活代际为 ${this.status.generation.slice(0, 12)}（完整：${this.status.generation}）。请重新调用 ef_artwork(action="list") 刷新目录。`);
      }
    }

    const entry = this.byId.get(params.artworkId);
    if (!entry) return getFail(true, `未找到作品「${params.artworkId}」。请先调用 ef_artwork(action="list") 获取有效的 artwork_id。`);

    const variant: ArtworkVariantName = params.variant ?? "large";
    if (variant === "original" && !this.config.includeOriginal) {
      return getFail(false, '当前未启用无损原图档（EF_ARTWORK_ORIGINAL=0）。请改用 variant="large"（默认 WebP 看图档），或设置 EF_ARTWORK_ORIGINAL=1 并运行 `endfield-mcp artwork sync --original`。');
    }

    const meta = entry.variants[variant];
    const effectiveMax =
      variant === "original"
        ? Math.min(this.config.maxInlineBytes, this.config.maxOriginalBytes ?? DEFAULT_ARTWORK_MAX_ORIGINAL_BYTES)
        : this.config.maxInlineBytes;
    if (meta.bytes > effectiveMax) {
      const exportHint = this.isHttp
        ? '当前为远程 HTTP 服务，请改用 `variant="large"` 或 `variant="preview"` 查看。'
        : `请改用 \`variant="large"\` 或 \`variant="preview"\`，或在本地运行 \`endfield-mcp artwork export ${entry.id} --variant original --out <输出路径>\` 导出高保真原图。`;
      return getFail(false, `作品「${entry.title}」的 ${variant} 档声明体积为 ${formatByteLimit(meta.bytes)}，超过在线内联上限（${formatByteLimit(effectiveMax)}）。${exportHint}`);
    }

    if (!this.syncedScopeKeys.has(`${entry.group}:${variant}`)) {
      const scopeHint = variant === "original"
        ? `endfield-mcp artwork sync --groups ${entry.group} --original`
        : `endfield-mcp artwork sync --groups ${entry.group}`;
      return getFail(false, `作品「${entry.title}」所属分组（${entry.group}）的 ${variant} 档尚未同步。请运行 \`${scopeHint}\` 后重试。`);
    }

    const objPath = objectPathFor(this.config.home, meta.sha256, meta.mime);
    let readResult: Awaited<ReturnType<typeof readBoundedCasFile>>;
    try {
      readResult = await readBoundedCasFile(objPath, effectiveMax);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      log("WARN", `读取图片对象失败（${entry.id}/${variant}）：${rawMsg}`);
      return getFail(true, this.isHttp ? HTTP_STORAGE_READ_ERROR : `读取图片对象失败：${rawMsg}`);
    }
    if (!readResult.ok) {
      if (readResult.reason === "enoent") {
        return getFail(true, `已同步的作品「${entry.title}」的 ${variant} 档对象缺失或损坏，请运行 \`endfield-mcp artwork verify --deep\` 检查并重新同步修复。`);
      }
      return getFail(true, "本地图片对象字节数与索引声明不一致或超过内联上限，请运行 `endfield-mcp artwork verify --deep` 检查完整性。");
    }

    const { bytes } = readResult;
    if (bytes.length > effectiveMax || bytes.length !== meta.bytes) {
      return getFail(true, "本地图片对象字节数与索引声明不一致或超过内联上限，请运行 `endfield-mcp artwork verify --deep` 检查完整性。");
    }
    if (!hasValidImageMagic(bytes, meta.mime) || sha256Hex(bytes) !== meta.sha256) {
      return getFail(true, "本地图片对象完整性或格式魔数校验失败，请重新同步修复。");
    }

    return {
      ok: true,
      entry,
      variant,
      mime: meta.mime,
      bytes: bytes.length,
      base64: Buffer.from(bytes).toString("base64"),
      largeWarning: bytes.length > ARTWORK_LARGE_WARN_BYTES,
      generation: this.status.generation,
      tag: this.status.tag,
    };
  }

  findCharacterArtworks(charId: string): ArtworkEntry[] {
    return this.byCharId.get(charId) ?? [];
  }

  findSnsArtworks(scene: string, at: string | number, rawRef: string, refIndex?: number): ArtworkEntry[] {
    const atStr = String(at);
    if (refIndex !== undefined) {
      return this.bySnsExact.get(`${scene}\0${atStr}\0${refIndex}\0${rawRef}`) ?? [];
    }
    const loose = this.bySnsNode.get(`${scene}\0${atStr}\0${rawRef}`);
    if (!loose) return [];
    const seen = new Set<string>();
    const out: ArtworkEntry[] = [];
    for (const item of loose) {
      if (!seen.has(item.entry.id)) { seen.add(item.entry.id); out.push(item.entry); }
    }
    return out;
  }

  findReadingByKeyAndTag(textKey: string, rawTag: string): ArtworkEntry[] {
    return this.byReadingKeyAndTag.get(`${textKey}\0${rawTag.trim().toLowerCase()}`) ?? [];
  }

  findReadingByRichContentAndTag(richContentId: string, rawTag: string): ArtworkEntry[] {
    return this.byReadingRichAndTag.get(`${richContentId}\0${rawTag.trim().toLowerCase()}`) ?? [];
  }

  findReadingByRichContentId(richContentId: string): ArtworkEntry[] {
    return this.byReadingRich.get(richContentId) ?? [];
  }

  findReadingByRawTag(rawTag: string): ArtworkEntry[] {
    return this.byReadingTag.get(rawTag.trim().toLowerCase()) ?? [];
  }

  findReadingByTextKey(textKey: string): ArtworkEntry[] {
    return this.byReadingKey.get(textKey) ?? [];
  }
}
