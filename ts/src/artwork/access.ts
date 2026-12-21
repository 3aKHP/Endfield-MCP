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
import { readFile } from "node:fs/promises";
import {
  ARTWORK_LARGE_WARN_BYTES,
  type ArtworkConfig,
  type Transport,
} from "../config.js";
import type { ReadingAccess } from "../reading/access.js";
import { createLogger } from "../utils/log.js";
import {
  hasValidImageMagic,
  sha256Hex,
  type ArtworkEntry,
  type ArtworkVariantName,
} from "./contract.js";
import { acquireArtworkLease, type ArtworkLeaseHandle } from "./leases.js";
import { compareArtworksForList, matchesArtworkQuery } from "./query.js";
import {
  evaluatePairingStatus,
  readProvenanceFromReading,
  type PairingStatus,
  type ReadingProvenanceInfo,
} from "./pairing.js";
import {
  loadInstalledGeneration,
  objectPathFor,
  readArtworkState,
  type InstalledArtworkGeneration,
} from "./store.js";
import { assertDistinctStorePaths, assertStoreKind } from "./storeKind.js";

export {
  evaluatePairingStatus,
  readProvenanceFromReading,
  type PairingStatus,
  type ReadingProvenanceInfo,
};

const log = createLogger("ef.artwork");

export type ArtworkRuntimeState =
  | { state: "off" }
  | { state: "unavailable"; reason: string; retryHint: string }
  | {
      state: "ready";
      tag: string;
      generation: string;
      dirName: string;
      pairingStatus: PairingStatus;
    };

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
  | {
      ok: false;
      /** True for caller/integrity errors; false for benign operational unavailability. */
      isError: boolean;
      message: string;
    };

function sanitizeMessage(msg: string, transport: Transport): string {
  if (transport !== "http") return msg;
  // Strip any host absolute paths before surfacing errors over HTTP.
  return msg
    .replace(/([A-Za-z]:\\[^\s"'`<>]+|\/(?:home|root|var|tmp|mnt|data|Users|etc|opt)\/[^\s"'`<>]+)/g, "<本地存储>")
    .trim();
}

export class ArtworkAccess {
  readonly status: ArtworkRuntimeState;
  private readonly sortedArtworks: ArtworkEntry[] = [];
  private readonly byId = new Map<string, ArtworkEntry>();
  private readonly byCharId = new Map<string, ArtworkEntry[]>();
  private readonly bySnsNode = new Map<string, ArtworkEntry[]>();
  private readonly byReadingTag = new Map<string, ArtworkEntry[]>();
  private readonly byReadingKey = new Map<string, ArtworkEntry[]>();
  private readonly syncedScopeKeys = new Set<string>();

  private constructor(
    private readonly config: ArtworkConfig,
    private readonly transport: Transport,
    status: ArtworkRuntimeState,
    private readonly installed: InstalledArtworkGeneration | null,
    private lease: ArtworkLeaseHandle | null,
  ) {
    this.status = status;
    if (installed) {
      for (const s of installed.synced.entries) {
        this.syncedScopeKeys.add(`${s.group}:${s.variant}`);
      }
      this.sortedArtworks = [...installed.index.artworks].sort(compareArtworksForList);
      for (const art of this.sortedArtworks) {
        this.byId.set(art.id, art);
        for (const ref of art.references) {
          if (ref.scheme === "character_id") {
            const list = this.byCharId.get(ref.charId) ?? [];
            if (!list.includes(art)) list.push(art);
            this.byCharId.set(ref.charId, list);
          } else if (ref.scheme === "sns_node") {
            const key = `${ref.scene}\0${ref.at}\0${ref.rawRef}`;
            const list = this.bySnsNode.get(key) ?? [];
            if (!list.includes(art)) list.push(art);
            this.bySnsNode.set(key, list);
          } else if (ref.scheme === "reading_tag") {
            const tagKey = ref.rawTag.toLowerCase();
            const tList = this.byReadingTag.get(tagKey) ?? [];
            if (!tList.includes(art)) tList.push(art);
            this.byReadingTag.set(tagKey, tList);

            const kList = this.byReadingKey.get(ref.textKey) ?? [];
            if (!kList.includes(art)) kList.push(art);
            this.byReadingKey.set(ref.textKey, kList);
          }
        }
      }
    }
  }

  /** Disabled stub (`EF_ARTWORK_MODE=off`) — zero disk I/O, zero network. */
  static off(config: ArtworkConfig, transport: Transport = "stdio"): ArtworkAccess {
    return new ArtworkAccess(config, transport, { state: "off" }, null, null);
  }

  /**
   * Open and bind one artwork generation for the life of the process.
   * Never throws: initialization failures are logged and degraded safely.
   */
  static async open(options: {
    config: ArtworkConfig;
    storyHome?: string;
    reading?: ReadingAccess | null;
    transport?: Transport;
  }): Promise<ArtworkAccess> {
    const { config } = options;
    const transport = options.transport ?? "stdio";

    if (config.mode === "off") {
      return ArtworkAccess.off(config, transport);
    }

    if (config.mode === "ondemand") {
      log(
        "WARN",
        "EF_ARTWORK_MODE=ondemand（阶段 B 按需 206 冷读）尚未开放，本次将仅使用本地已同步资产（等价于 sync 模式）",
      );
    }

    try {
      if (options.storyHome) {
        await assertDistinctStorePaths(options.storyHome, config.home);
      }
      if (!existsSync(config.home)) {
        return new ArtworkAccess(
          config,
          transport,
          {
            state: "unavailable",
            reason: "尚未同步或导入本地图片资产",
            retryHint: "endfield-mcp artwork sync",
          },
          null,
          null,
        );
      }
      await assertStoreKind(config.home, "artwork", { create: false });
      const state = await readArtworkState(config.home);
      if (!state?.current) {
        return new ArtworkAccess(
          config,
          transport,
          {
            state: "unavailable",
            reason: "图片资产目录中尚无已激活代际",
            retryHint: "endfield-mcp artwork sync",
          },
          null,
          null,
        );
      }

      const lease = await acquireArtworkLease(config.home, state.current);
      const installed = await loadInstalledGeneration(config.home, state.current);
      if (!installed) {
        await lease.release().catch(() => undefined);
        return new ArtworkAccess(
          config,
          transport,
          {
            state: "unavailable",
            reason: "当前图片代际目录不完整或校验失败",
            retryHint: "endfield-mcp artwork verify",
          },
          null,
          null,
        );
      }

      const prov = readProvenanceFromReading(options.reading ?? null);
      const pairingStatus = evaluatePairingStatus(installed, prov);
      return new ArtworkAccess(
        config,
        transport,
        {
          state: "ready",
          tag: installed.tag,
          generation: installed.generation,
          dirName: installed.dirName,
          pairingStatus,
        },
        installed,
        lease,
      );
    } catch (err) {
      const msg = sanitizeMessage(
        err instanceof Error ? err.message : String(err),
        transport,
      );
      log("WARN", `图片模块初始化失败，已降级为不可用（不影响文本工具）：${msg}`);
      return new ArtworkAccess(
        config,
        transport,
        {
          state: "unavailable",
          reason: msg,
          retryHint: "endfield-mcp artwork status",
        },
        null,
        null,
      );
    }
  }

  get available(): boolean {
    return this.status.state === "ready" && this.installed !== null;
  }

  get pairingStatus(): PairingStatus {
    return this.status.state === "ready" ? this.status.pairingStatus : "unverified";
  }

  get mode(): ArtworkConfig["mode"] {
    return this.config.mode;
  }

  get isHttp(): boolean {
    return this.transport === "http";
  }

  async close(): Promise<void> {
    if (!this.lease) return;
    const handle = this.lease;
    this.lease = null;
    await handle.release().catch(() => undefined);
  }

  private isVariantReady(art: ArtworkEntry, variant: ArtworkVariantName): boolean {
    if (!this.installed) return false;
    if (variant === "original" && !this.config.includeOriginal) return false;
    const v = art.variants[variant];
    const objPath = objectPathFor(this.config.home, v.sha256, v.mime);
    return existsSync(objPath);
  }

  /** List matching artworks with deterministic ordering and pagination. */
  listArtworks(filter: ArtworkListFilter = {}): ArtworkListResponse {
    if (!this.installed || this.status.state !== "ready") {
      throw Error("图片资产当前不可用");
    }
    const group = filter.group ?? "all";
    const kind = filter.kind;
    const q = filter.query?.trim().toLowerCase() ?? "";
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 50);
    const offset = Math.max(filter.offset ?? 0, 0);

    const matched = this.sortedArtworks.filter(
      (art) =>
        (group === "all" || art.group === group) &&
        (!kind || art.kind === kind) &&
        matchesArtworkQuery(art, q),
    );

    const slice = matched.slice(offset, offset + limit).map((entry) => ({
      entry,
      readyVariants: {
        preview: this.isVariantReady(entry, "preview"),
        large: this.isVariantReady(entry, "large"),
        original: this.isVariantReady(entry, "original"),
      },
    }));
    const nextOffset = offset + slice.length < matched.length ? offset + slice.length : null;
    return {
      tag: this.status.tag,
      generation: this.status.generation,
      pairingStatus: this.status.pairingStatus,
      total: matched.length,
      offset,
      limit,
      nextOffset,
      items: slice,
    };
  }

  /** Fetch one verified image variant for `ef_artwork(action="get")`. */
  async getArtworkImage(params: {
    artworkId: string;
    variant?: ArtworkVariantName;
    expectedGeneration?: string;
  }): Promise<ArtworkGetOutcome> {
    if (this.status.state === "off") {
      return {
        ok: false,
        isError: false,
        message:
          "图片资产功能当前处于关闭状态（EF_ARTWORK_MODE=off）。如需启用，请先执行 `endfield-mcp artwork sync` 并在配置中设置 `EF_ARTWORK_MODE=sync`。",
      };
    }
    if (this.status.state === "unavailable" || !this.installed) {
      return {
        ok: false,
        isError: false,
        message: `图片资产暂不可用：${this.status.state === "unavailable" ? this.status.reason : "未初始化"}。请先执行 \`${this.status.state === "unavailable" ? this.status.retryHint : "endfield-mcp artwork sync"}\`。`,
      };
    }

    if (params.expectedGeneration) {
      const exp = params.expectedGeneration.trim().toLowerCase();
      if (!this.status.generation.startsWith(exp)) {
        return {
          ok: false,
          isError: true,
          message: `预期代际不匹配：期望前缀「${params.expectedGeneration}」，当前激活代际为 ${this.status.generation.slice(0, 12)}（完整：${this.status.generation}）。请重新调用 ef_artwork(action="list") 刷新目录。`,
        };
      }
    }

    const entry = this.byId.get(params.artworkId);
    if (!entry) {
      return {
        ok: false,
        isError: true,
        message: `未找到作品「${params.artworkId}」。请先调用 ef_artwork(action="list") 获取有效的 artwork_id。`,
      };
    }

    const variant: ArtworkVariantName = params.variant ?? "large";
    if (variant === "original" && !this.config.includeOriginal) {
      return {
        ok: false,
        isError: false,
        message:
          "当前未启用无损原图档（EF_ARTWORK_ORIGINAL=0）。请改用 variant=\"large\"（默认 WebP 看图档），或设置 EF_ARTWORK_ORIGINAL=1 并运行 `endfield-mcp artwork sync --original`。",
      };
    }

    const meta = entry.variants[variant];
    // Pre-read inline size ceiling guard (before touching disk!)
    if (meta.bytes > this.config.maxInlineBytes) {
      const exportHint = this.isHttp
        ? "当前为远程 HTTP 服务，请改用 `variant=\"large\"` 或 `variant=\"preview\"` 查看。"
        : `请改用 \`variant="large"\` 或 \`variant="preview"\`，或在本地运行 \`endfield-mcp artwork export ${entry.id} --variant original --out <输出路径>\` 导出高保真原图。`;
      return {
        ok: false,
        isError: false,
        message: `作品「${entry.title}」的 ${variant} 档声明体积为 ${(meta.bytes / 1048576).toFixed(2)} MiB，超过在线内联上限（${(this.config.maxInlineBytes / 1048576).toFixed(2)} MiB）。${exportHint}`,
      };
    }

    const objPath = objectPathFor(this.config.home, meta.sha256, meta.mime);
    if (!existsSync(objPath)) {
      const scopeHint =
        variant === "original"
          ? `endfield-mcp artwork sync --groups ${entry.group} --original`
          : `endfield-mcp artwork sync --groups ${entry.group}`;
      return {
        ok: false,
        isError: false,
        message: `作品「${entry.title}」的 ${variant} 档尚未同步到本地对象仓。请运行 \`${scopeHint}\` 后重试。`,
      };
    }

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(objPath));
    } catch (err) {
      return {
        ok: false,
        isError: true,
        message: `读取图片对象失败：${sanitizeMessage(err instanceof Error ? err.message : String(err), this.transport)}`,
      };
    }

    // Post-read integrity, size, and magic verification
    if (bytes.length > this.config.maxInlineBytes || bytes.length !== meta.bytes) {
      return {
        ok: false,
        isError: true,
        message: "本地图片对象字节数与索引声明不一致或超过内联上限，请运行 `endfield-mcp artwork verify --deep` 检查完整性。",
      };
    }
    if (!hasValidImageMagic(bytes, meta.mime) || sha256Hex(bytes) !== meta.sha256) {
      return {
        ok: false,
        isError: true,
        message: "本地图片对象完整性或格式魔数校验失败，请重新同步修复。",
      };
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

  findSnsArtworks(scene: string, at: string, rawRef: string): ArtworkEntry[] {
    return this.bySnsNode.get(`${scene}\0${at}\0${rawRef}`) ?? [];
  }

  findReadingByRawTag(rawTag: string): ArtworkEntry[] {
    return this.byReadingTag.get(rawTag.trim().toLowerCase()) ?? [];
  }

  findReadingByTextKey(textKey: string): ArtworkEntry[] {
    return this.byReadingKey.get(textKey) ?? [];
  }
}
