/**
 * The one text snapshot a process reads, as the tools see it.
 *
 * Startup binds a single generation for the life of the process and wraps it
 * here. Every tool takes its reader from the same `ReadingAccess`, so two
 * requests can never be served from two generations. When no generation
 * could be bound the access is still created: local tools then answer with
 * the reason and the command to retry, while the Wiki tools keep working.
 */

import { SnapshotReader } from "./reader.js";

export class UnavailableError extends Error {
  constructor(
    message: string,
    /** The command that installs or repairs the snapshot, when there is one. */
    readonly retry: string | null,
  ) {
    super(message);
  }
}

export type ReadingStatus =
  | {
      state: "ready";
      snapshot: string;
      tag: string | null;
      generationBytes: number;
    }
  | {
      state: "unavailable";
      snapshot: null;
      tag: null;
      reason: string;
      retry: string | null;
    };

export class ReadingAccess {
  private constructor(
    readonly status: ReadingStatus,
    private readonly reader: SnapshotReader | null,
  ) {}

  static ready(
    reader: SnapshotReader,
    tag: string | null,
    databaseBytes: number,
  ): ReadingAccess {
    return new ReadingAccess(
      {
        state: "ready",
        snapshot: reader.snapshot,
        tag,
        generationBytes: databaseBytes,
      },
      reader,
    );
  }

  static unavailable(reason: string, retry: string | null): ReadingAccess {
    return new ReadingAccess(
      { state: "unavailable", snapshot: null, tag: null, reason, retry },
      null,
    );
  }

  get available(): boolean {
    return this.reader !== null;
  }

  /** Generation id, or `null` when unavailable. */
  get snapshot(): string | null {
    return this.status.snapshot;
  }

  /** The bound reader. Throws {@link UnavailableError} when there is none. */
  get(): SnapshotReader {
    if (!this.reader) {
      const { reason, retry } = this.status as Extract<
        ReadingStatus,
        { state: "unavailable" }
      >;
      throw new UnavailableError(`本地游戏资料不可用：${reason}`, retry);
    }
    return this.reader;
  }

  close(): void {
    this.reader?.close();
  }
}
