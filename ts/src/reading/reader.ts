/**
 * A bound text snapshot: one read-only database for the life of one reader.
 *
 * Every reading module works through this object, so a request can never mix
 * two generations. Costly lookups (the dialogue text index, level evidence,
 * scene name lists) are computed once per reader and reused; they are
 * immutable because the database is.
 */

import { Database } from "bun:sqlite";
import { READING_TABLES } from "./contract.js";
import type { ReaderContext } from "./context.js";
import { graphIds, hasGraph, textIndex } from "./dialog/playback.js";
import { levelIndex } from "./levels.js";
import {
  findMissions,
  hasMission,
  loadMission,
  missionIds,
} from "./missions.js";
import {
  namedScenes,
  profile,
  sceneRecords,
  scriptFlagScenes,
} from "./origins.js";
import { readChat } from "./sns.js";
import type {
  ChatReading,
  LevelIndex,
  Mission,
  MissionHit,
  OriginRow,
  SnsChat,
  Track,
} from "./types.js";

// Cached languages of the dialogue text index, most recent last. One
// language's index holds ~32k entries (~4.2M characters of text) and
// measured ~15–20 MB of RSS on the shipped snapshot, so an unbounded cache
// pinned ~210 MB once a client had read scenes in all 14 languages. The cap
// keeps the worst case at roughly two of them (~40 MB); a scene read only
// needs the one language it was asked for.
const TEXT_INDEX_CACHE = 2;

export class SnapshotReader implements ReaderContext {
  readonly db: Database;
  readonly snapshot: string;
  readonly path: string;
  private sceneNames: string[] | null = null;
  private flags: Set<string> | null = null;
  private levelData: LevelIndex | null = null;
  private readonly indexes = new Map<string, Map<string, OriginRow>>();
  private readonly tracks = new Map<string, Track | null>();

  private constructor(path: string, db: Database, snapshot: string) {
    this.path = path;
    this.db = db;
    this.snapshot = snapshot;
  }

  /** Open a snapshot database read-only and check it is one this server can read. */
  static open(path: string): SnapshotReader {
    let db: Database;
    try {
      db = new Database(path, { readonly: true });
    } catch (err) {
      throw Error(
        `无法以只读方式打开文本快照（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    try {
      const version = db
        .query<{ user_version: number }, []>("pragma user_version")
        .get();
      if (version?.user_version !== 1)
        throw Error("数据库的 user_version 不是 1，不是可读的文本快照");
      const id = db
        .query<{ id: string }, []>("select id from snapshot")
        .get()?.id;
      const tables = new Set(
        db
          .query<{ name: string }, []>(
            "select name from sqlite_master where type='table'",
          )
          .all()
          .map((r) => r.name),
      );
      const missing = READING_TABLES.filter((t) => !tables.has(t));
      if (!id || missing.length)
        throw Error(
          missing.length
            ? `缺少数据表 ${missing.join("、")}`
            : "数据库没有代际标识",
        );
      return new SnapshotReader(path, db, id);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  // --- ReaderContext -------------------------------------------------------

  hasText(scene: string): boolean {
    return !!this.db
      .query("select 1 from origin where scene=? limit 1")
      .get(scene);
  }

  mission(id: string): Mission {
    return loadMission(this.db, id, (scene) => this.hasText(scene));
  }

  hasMission(id: string): boolean {
    return hasMission(this.db, id);
  }

  namedScenes(): string[] {
    this.sceneNames ??= namedScenes(this.db);
    return this.sceneNames;
  }

  graphIds(prefix: string): string[] {
    return graphIds(this.db, prefix);
  }

  isGraph(id: string): boolean {
    return hasGraph(this.db, id);
  }

  isScriptFlagOnly(scene: string): boolean {
    this.flags ??= scriptFlagScenes(this.db);
    return this.flags.has(scene);
  }

  levels(): LevelIndex {
    this.levelData ??= levelIndex(
      JSON.parse(this.resource("levels")),
      this.snapshot,
    );
    return this.levelData;
  }

  records(scene: string, lang = "CN"): OriginRow[] {
    return sceneRecords(this.db, scene, lang);
  }

  textIndex(lang: string): Map<string, OriginRow> {
    const cached = this.indexes.get(lang);
    if (cached) {
      // Refresh recency: Map iteration order is insertion order.
      this.indexes.delete(lang);
      this.indexes.set(lang, cached);
      return cached;
    }
    const index = textIndex(this.db, lang);
    this.indexes.set(lang, index);
    if (this.indexes.size > TEXT_INDEX_CACHE) {
      this.indexes.delete(this.indexes.keys().next().value!);
    }
    return index;
  }

  track(name: string): Track | undefined {
    if (!this.tracks.has(name)) {
      const row = this.db
        .query<{ data: string }, [string]>("select data from tracks where id=?")
        .get(name);
      this.tracks.set(name, row ? (JSON.parse(row.data) as Track) : null);
    }
    return this.tracks.get(name) ?? undefined;
  }

  missions(): string[] {
    return missionIds(this.db);
  }

  findMissions(keyword: string): MissionHit[] {
    return findMissions(this.db, keyword, (id) => this.mission(id));
  }

  // --- Snapshot resources and records ---------------------------------------

  /** Text of a snapshot resource (the `resources` table); throws when absent. */
  resource(path: string): string {
    const row = this.db
      .query<
        { data: string },
        [string]
      >("select data from resources where path=?")
      .get(path);
    if (!row) throw Error(`缺少资料 ${path}`);
    return row.data;
  }

  /** Whether the snapshot carries the resource. */
  hasResource(path: string): boolean {
    return !!this.db.query("select 1 from resources where path=?").get(path);
  }

  chat(id: string): SnsChat {
    const row = this.db
      .query<{ data: string }, [string]>("select data from sns where id=?")
      .get(id);
    const chat = row ? (JSON.parse(row.data) as Partial<SnsChat> | null) : null;
    if (!chat?.nodes || !chat.start) throw Error(`未收录通讯 ${id}`);
    return chat as SnsChat;
  }

  readChat(id: string, picks: number[] = []): ChatReading {
    return readChat(id, this.chat(id), picks);
  }

  profile(name: string, kind: "archive" | "voice", lang = "CN") {
    return profile(this.db, name, kind, lang);
  }
}
