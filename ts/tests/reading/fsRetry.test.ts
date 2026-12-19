import { describe, expect, test } from "bun:test";
import { withFsRetry, withFsRetrySync } from "../../src/reading/fsRetry.js";

/** Budget and delay the tests can afford; the production defaults are 10 s. */
const WINDOWS = { onWindows: true, budgetMs: 400, delayMs: 10 };

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(Error(`${code}: resource busy or locked`), { code });
}

describe("withFsRetry (windows file locks)", () => {
  test("a transient lock on the first attempts is retried until it succeeds", async () => {
    let calls = 0;
    const outcome = await withFsRetry(async () => {
      calls++;
      if (calls < 3) throw errno("EBUSY");
      return "placed";
    }, WINDOWS);
    expect(outcome).toBe("placed");
    expect(calls).toBe(3);
  });

  test("every lock error code of Windows is retried", async () => {
    for (const code of ["EBUSY", "EPERM", "ENOTEMPTY"]) {
      let calls = 0;
      await withFsRetry(async () => {
        calls++;
        if (calls < 2) throw errno(code);
      }, WINDOWS);
      expect(calls, code).toBe(2);
    }
  });

  test("past the budget the original error surfaces untouched", async () => {
    const original = errno("EBUSY");
    let calls = 0;
    await expect(
      withFsRetry(async () => {
        calls++;
        throw original;
      }, WINDOWS),
    ).rejects.toBe(original);
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(WINDOWS.budgetMs / WINDOWS.delayMs + 2);
  });

  test("an error that is not lock contention is thrown at once", async () => {
    let calls = 0;
    await expect(
      withFsRetry(async () => {
        calls++;
        throw errno("EACCES");
      }, WINDOWS),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(calls).toBe(1);
  });

  test("on other platforms there is no retry at all", async () => {
    let calls = 0;
    const original = errno("EBUSY");
    await expect(
      withFsRetry(
        async () => {
          calls++;
          throw original;
        },
        { ...WINDOWS, onWindows: false },
      ),
    ).rejects.toBe(original);
    expect(calls).toBe(1);
  });

  test("the synchronous form retries the same way", () => {
    let calls = 0;
    const outcome = withFsRetrySync(() => {
      calls++;
      if (calls < 3) throw errno("EBUSY");
      return "released";
    }, WINDOWS);
    expect(outcome).toBe("released");
    expect(calls).toBe(3);
  });

  test("the synchronous form gives up on the budget and off Windows runs once", () => {
    const fatal = errno("EPERM");
    let calls = 0;
    expect(() =>
      withFsRetrySync(() => {
        calls++;
        throw fatal;
      }, WINDOWS),
    ).toThrow(fatal);
    expect(calls).toBeGreaterThan(1);

    let once = 0;
    expect(() =>
      withFsRetrySync(
        () => {
          once++;
          throw errno("EBUSY");
        },
        { ...WINDOWS, onWindows: false },
      ),
    ).toThrow();
    expect(once).toBe(1);
  });
});
