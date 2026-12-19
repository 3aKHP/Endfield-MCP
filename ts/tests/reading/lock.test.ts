import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { LockBusyError, withLock } from "../../src/reading/lock.js";
import { tempDir } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sandbox(): string {
  const dir = tempDir("ef-lock-");
  dirs.push(dir);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  return home;
}

const ownerOf = (home: string): { pid: number; token?: string } =>
  JSON.parse(readFileSync(join(home, "lock", "owner"), "utf8"));

const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 250 && !condition(); i++) await Bun.sleep(20);
};

describe("store lock", () => {
  test("an ownerless lock blocks while new and is taken over after the grace", async () => {
    const home = sandbox();
    mkdirSync(join(home, "lock"));

    await expect(
      withLock(home, async () => undefined, { waitMs: 300 }),
    ).rejects.toBeInstanceOf(LockBusyError);
    // No owner is readable, so the error must not claim another process; it
    // says what is known and when the lock can be taken over.
    await expect(
      withLock(home, async () => undefined, { waitMs: 300 }),
    ).rejects.toThrow(/没有属主/);
    await expect(
      withLock(home, async () => undefined, { waitMs: 300 }),
    ).rejects.toThrow(/约 \d+ 秒后重试/);

    // Past the grace an ownerless lock is debris of a killed writer.
    const old = new Date(Date.now() - 11_000);
    utimesSync(join(home, "lock"), old, old);
    expect(await withLock(home, async () => "ran", { waitMs: 3_000 })).toBe(
      "ran",
    );
    expect(existsSync(join(home, "lock"))).toBe(false);
  });

  test("the busy error names the process that holds the lock", async () => {
    const home = sandbox();
    mkdirSync(join(home, "lock"));
    writeFileSync(
      join(home, "lock", "owner"),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    await expect(
      withLock(home, async () => undefined, { waitMs: 300 }),
    ).rejects.toThrow(new RegExp(`pid ${process.pid}`));
  });

  test("a writer that lost its lock cannot remove the new holder's", async () => {
    const home = sandbox();
    let releaseA!: () => void;
    const heldByA = new Promise<void>((r) => (releaseA = r));
    let releaseB!: () => void;
    const heldByB = new Promise<void>((r) => (releaseB = r));

    const a = withLock(home, () => heldByA);
    await until(() => existsSync(join(home, "lock", "owner")));
    const tokenA = ownerOf(home).token;

    // The stale-takeover rule fires although A is alive: this is the
    // liveness escape for a writer stuck far past any bounded install.
    const old = new Date(Date.now() - 31 * 60_000);
    utimesSync(join(home, "lock"), old, old);
    const b = withLock(home, () => heldByB);
    // The takeover renames the lock away before the successor's owner write,
    // so the poll must tolerate a momentarily missing owner.
    await until(() => {
      try {
        return ownerOf(home).token !== tokenA;
      } catch {
        return false;
      }
    });
    const tokenB = ownerOf(home).token;
    expect(tokenB).toBeTruthy();

    // A finishes while B holds the store: A's release must leave B's lock.
    releaseA();
    await a;
    expect(existsSync(join(home, "lock"))).toBe(true);
    expect(ownerOf(home).token).toBe(tokenB);

    releaseB();
    await b;
    expect(existsSync(join(home, "lock"))).toBe(false);
  });

  test("a fresh heartbeat keeps a held lock past the age limit", async () => {
    const home = sandbox();
    let releaseA!: () => void;
    const heldByA = new Promise<void>((r) => (releaseA = r));
    const a = withLock(home, () => heldByA, { beatMs: 50 });
    await until(() => existsSync(join(home, "lock", "beat")));

    // The directory alone reads as 31 minutes old; the beat that keeps being
    // rewritten inside it decides the lock's age instead.
    const old = new Date(Date.now() - 31 * 60_000);
    utimesSync(join(home, "lock"), old, old);
    await expect(
      withLock(home, async () => undefined, { waitMs: 0 }),
    ).rejects.toThrow(new RegExp(`pid ${process.pid}`));

    releaseA();
    await a;
  });

  test("a lock whose heartbeat has stopped is taken over", async () => {
    const home = sandbox();
    let releaseA!: () => void;
    const heldByA = new Promise<void>((r) => (releaseA = r));
    // A writer stuck in a phase that cannot beat (a long synchronous verify,
    // say): its last refresh ages past the limit and the lock is taken.
    const a = withLock(home, () => heldByA, { beatMs: 10 * 60_000 });
    await until(() => existsSync(join(home, "lock", "owner")));
    writeFileSync(join(home, "lock", "beat"), String(Date.now()));
    const stale = new Date(Date.now() - 31 * 60_000);
    utimesSync(join(home, "lock"), stale, stale);
    utimesSync(join(home, "lock", "beat"), stale, stale);

    expect(await withLock(home, async () => "ran", { waitMs: 3_000 })).toBe(
      "ran",
    );
    releaseA();
    await a;
    expect(existsSync(join(home, "lock"))).toBe(false);
  });

  test("the heartbeat beats while the writer runs and stops once taken over", async () => {
    const home = sandbox();
    let releaseA!: () => void;
    const heldByA = new Promise<void>((r) => (releaseA = r));
    const a = withLock(home, () => heldByA, { beatMs: 20 });
    await until(() => existsSync(join(home, "lock", "beat")));
    const first = statSync(join(home, "lock", "beat")).mtimeMs;
    await until(() => statSync(join(home, "lock", "beat")).mtimeMs > first);
    expect(statSync(join(home, "lock", "beat")).mtimeMs).toBeGreaterThan(first);

    // What a stale-taking writer does: rename the lock away and create the
    // successor's own directory with a different token.
    const successor = join(home, "lock");
    const taken = `${successor}.taken`;
    // Windows refuses to rename a directory while a file inside it is open,
    // and the holder's beat holds one for a moment in every interval.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(successor, taken);
        break;
      } catch (err) {
        if (attempt >= 40) throw err;
        await Bun.sleep(5);
      }
    }
    rmSync(taken, { recursive: true, force: true });
    mkdirSync(successor);
    writeFileSync(
      join(successor, "owner"),
      JSON.stringify({ pid: process.pid, at: Date.now(), token: "successor" }),
    );

    // A notices within one of its intervals: no beat of its own may land in
    // the successor's directory, and its release must leave the lock alone.
    await Bun.sleep(120);
    expect(existsSync(join(successor, "beat"))).toBe(false);
    releaseA();
    await a;
    expect(ownerOf(home).token).toBe("successor");
    rmSync(successor, { recursive: true, force: true });
  });

  test("a stale lock is taken over even when the caller does not wait", async () => {
    const home = sandbox();
    const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await child.exited;
    mkdirSync(join(home, "lock"));
    writeFileSync(
      join(home, "lock", "owner"),
      JSON.stringify({ pid: child.pid, at: Date.now() }),
    );
    // `waitMs: 0` refuses to wait for a live writer; an ended one is not
    // waited for but replaced.
    expect(await withLock(home, async () => "ran", { waitMs: 0 })).toBe("ran");
    expect(existsSync(join(home, "lock"))).toBe(false);
  });

  // Blocking the takeover needs directory permissions, which Windows' rename
  // semantics ignore; the message branch stays POSIX-checked.
  test.skipIf(process.platform === "win32")(
    "a dead owner whose lock cannot be taken over says so",
    async () => {
      const home = sandbox();
      const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
      await child.exited;
      mkdirSync(join(home, "lock"));
      writeFileSync(
        join(home, "lock", "owner"),
        JSON.stringify({ pid: child.pid, at: Date.now() }),
      );
      // The takeover renames within `home`; a read-only home blocks that
      // rename, so the busy path must report the ended writer, not debris.
      chmodSync(home, 0o500);
      try {
        await expect(
          withLock(home, async () => undefined, { waitMs: 300 }),
        ).rejects.toThrow(/已经结束/);
      } finally {
        chmodSync(home, 0o755);
      }
    },
  );
});
