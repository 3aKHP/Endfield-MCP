import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadAsset,
  listReleases,
  openAsset,
  readAsset,
} from "../../src/api/readingRelease.js";
import { rmTemp } from "./helpers.js";

// Every request goes to an in-process stub: these tests never touch the network.
interface Call {
  url: string;
  init: RequestInit;
}

function stub(
  handler: (call: Call, index: number) => Response | Promise<Response>,
) {
  const calls: Call[] = [];
  const fetcher = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { calls, fetcher };
}

const release = (n: number, extra: object = {}) => ({
  tag_name: `reading-a_1-r${n}`,
  draft: false,
  prerelease: false,
  assets: [],
  ...extra,
});
const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers });
const API = "https://api.example";

// One scratch dir per test process: the downloads are created exclusively,
// so a shared path would collide with a concurrent `bun test` run.
const SCRATCH = join(tmpdir(), `ef-release-client-${process.pid}`);
beforeEach(() => mkdirSync(SCRATCH, { recursive: true }));
afterEach(() => rmTemp(SCRATCH));

describe("release listing", () => {
  test("reads every page and sends the token to the API only", async () => {
    const { calls, fetcher } = stub((call) => {
      const page = Number(new URL(call.url).searchParams.get("page"));
      return json(
        page < 3
          ? Array.from({ length: 100 }, (_, i) => release((page - 1) * 100 + i))
          : Array.from({ length: 50 }, (_, i) => release(200 + i)),
      );
    });
    const releases = await listReleases("owner/repo", {
      token: "secret",
      fetcher,
      apiBase: API,
    });
    expect(releases).toHaveLength(250);
    expect(calls.map((c) => new URL(c.url).searchParams.get("page"))).toEqual([
      "1",
      "2",
      "3",
    ]);
    for (const c of calls) {
      expect(new URL(c.url).searchParams.get("per_page")).toBe("100");
      expect(new URL(c.url).pathname).toBe("/repos/owner/repo/releases");
      expect((c.init.headers as Record<string, string>).authorization).toBe(
        "Bearer secret",
      );
      expect(c.init.redirect).toBe("manual");
    }
  });

  test("normalizes releases and refuses to stop before the last page", async () => {
    const { fetcher } = stub((call) => {
      const page = new URL(call.url).searchParams.get("page");
      if (page === "1") {
        return json([
          {
            tag_name: "reading-a_1-r1",
            draft: "true",
            prerelease: true,
            assets: [
              {
                name: "endfield.sqlite.gz",
                size: 5,
                browser_download_url: "https://cdn.example/a",
              },
              { name: "broken" },
            ],
          },
          { draft: false },
        ]);
      }
      return json(Array.from({ length: 100 }, () => release(1)));
    });
    const releases = await listReleases("owner/repo", {
      fetcher,
      apiBase: API,
      maxPages: 2,
    });
    expect(releases[0]).toEqual({
      tag: "reading-a_1-r1",
      draft: false,
      prerelease: true,
      assets: [
        { name: "endfield.sqlite.gz", size: 5, url: "https://cdn.example/a" },
      ],
    });
    expect(releases[1]).toEqual({
      tag: "",
      draft: false,
      prerelease: false,
      assets: [],
    });
    const endless = stub(() =>
      json(Array.from({ length: 100 }, () => release(1))),
    );
    await expect(
      listReleases("owner/repo", {
        fetcher: endless.fetcher,
        apiBase: API,
        maxPages: 2,
      }),
    ).rejects.toThrow("分页上限");
    expect(endless.calls).toHaveLength(2);
    await expect(
      listReleases("bad repo", { fetcher, apiBase: API }),
    ).rejects.toThrow("发布仓");
  });

  test("surfaces rate limits, errors and unexpected redirects", async () => {
    const limited = stub(() => json({}, 403, { "x-ratelimit-remaining": "0" }));
    await expect(
      listReleases("o/r", { fetcher: limited.fetcher, apiBase: API }),
    ).rejects.toThrow("上限");
    const missing = stub(() => new Response("nope", { status: 404 }));
    await expect(
      listReleases("o/r", { fetcher: missing.fetcher, apiBase: API }),
    ).rejects.toThrow("HTTP 404");
    const redirected = stub(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example" },
        }),
    );
    await expect(
      listReleases("o/r", { fetcher: redirected.fetcher, apiBase: API }),
    ).rejects.toThrow("重定向");
    expect(redirected.calls).toHaveLength(1);
  });

  test("a 200 answer that is not JSON reports a readable refusal", async () => {
    const portal = stub(() => new Response("<html>sign in</html>"));
    await expect(
      listReleases("o/r", { fetcher: portal.fetcher, apiBase: API }),
    ).rejects.toThrow("不是合法的 JSON");
  });

  test("a metadata body beyond the cap is cut instead of buffered", async () => {
    const huge = stub(() => new Response("[".repeat(17 * 2 ** 20)));
    await expect(
      listReleases("o/r", { fetcher: huge.fetcher, apiBase: API }),
    ).rejects.toThrow("大小上限");
  });
});

describe("asset download", () => {
  test("follows at most three HTTPS redirects and never sends credentials", async () => {
    const { calls, fetcher } = stub((call) => {
      if (call.url.startsWith("https://github.example/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/file" },
        });
      }
      return new Response("payload");
    });
    const bytes = await readAsset(
      { name: "x", size: 0, url: "https://github.example/file" },
      { fetcher, maxBytes: 100 },
    );
    expect(bytes.toString()).toBe("payload");
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(
        (c.init.headers as Record<string, string>).authorization,
      ).toBeUndefined();
      expect(c.init.redirect).toBe("manual");
    }
  });

  test("refuses non-HTTPS hops and redirect loops", async () => {
    const plain = stub(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://cdn.example/f" },
        }),
    );
    await expect(
      readAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        { fetcher: plain.fetcher, maxBytes: 10 },
      ),
    ).rejects.toThrow("HTTPS");
    const loop = stub(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://a.example/f" },
        }),
    );
    await expect(
      readAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        { fetcher: loop.fetcher, maxBytes: 10 },
      ),
    ).rejects.toThrow("上限");
    expect(loop.calls).toHaveLength(4);
    await expect(
      openAsset("http://a.example/f", { fetcher: loop.fetcher, maxBytes: 10 }),
    ).rejects.toThrow("HTTPS");
  });

  test("enforces the size cap before and while reading", async () => {
    const declared = stub(
      () => new Response("abc", { headers: { "content-length": "3" } }),
    );
    await expect(
      readAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        { fetcher: declared.fetcher, maxBytes: 2 },
      ),
    ).rejects.toThrow("上限");
    const streamed = stub(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("aaaa"));
              controller.enqueue(new TextEncoder().encode("bbbb"));
              controller.close();
            },
          }),
        ),
    );
    await expect(
      readAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        { fetcher: streamed.fetcher, maxBytes: 5 },
      ),
    ).rejects.toThrow("上限");
    const status = stub(() => new Response("gone", { status: 503 }));
    await expect(
      readAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        { fetcher: status.fetcher, maxBytes: 5 },
      ),
    ).rejects.toThrow("HTTP 503");
  });

  test("downloads to a new file and removes it when the cap is exceeded", async () => {
    const ok = stub(() => new Response("hello"));
    const target = `${SCRATCH}/ok.bin`;
    const size = await downloadAsset(
      { name: "x", size: 0, url: "https://a.example/f" },
      target,
      {
        fetcher: ok.fetcher,
        maxBytes: 10,
      },
    );
    expect(size).toBe(5);
    expect(await Bun.file(target).text()).toBe("hello");
    await expect(
      downloadAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        target,
        { fetcher: ok.fetcher, maxBytes: 10 },
      ),
    ).rejects.toThrow(); // never overwrites an existing file

    const big = stub(() => new Response("0123456789"));
    const capped = `${SCRATCH}/capped.bin`;
    await expect(
      downloadAsset(
        { name: "x", size: 0, url: "https://a.example/f" },
        capped,
        { fetcher: big.fetcher, maxBytes: 4 },
      ),
    ).rejects.toThrow("上限");
    expect(existsSync(capped)).toBe(false);
  });
});
