import { describe, expect, it, vi } from "vitest";
import { StaticTokenProvider } from "../src/auth.js";
import { retryAfterMs, type RateLimitOptions } from "../src/rateLimit.js";
import { TcClient } from "../src/tcClient.js";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const limited = (headers = {}) => json({ message: "Too Many Attempts." }, 429, headers);
const make = (fetchMock: unknown, rateLimit: RateLimitOptions = { retryDelaysMs: [1, 1, 1] }) =>
  new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock as typeof fetch, rateLimit });

describe("rate limiting", () => {
  it("retries a GET after a 429", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(limited()).mockResolvedValueOnce(json({ ok: 1 }));
    expect(await make(fetchMock).request("GET", "/x")).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last retry", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => limited());
    await expect(make(fetchMock).request("GET", "/x")).rejects.toMatchObject({ httpStatus: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("never re-sends a %s", async (method) => {
    const fetchMock = vi.fn().mockImplementation(async () => limited());
    await expect(make(fetchMock).request(method, "/x", { body: {} })).rejects.toMatchObject({
      httpStatus: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails at once when the server asks for a very long wait", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => limited({ "retry-after": "3600" }));
    await expect(make(fetchMock).request("GET", "/x")).rejects.toMatchObject({ httpStatus: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("holds back other requests while waiting", async () => {
    const times: number[] = [];
    const fetchMock = vi.fn().mockImplementation(async () => {
      times.push(Date.now());
      return times.length === 1 ? limited() : json({});
    });
    const client = make(fetchMock, { retryDelaysMs: [60] });
    const first = client.request("GET", "/a");
    await new Promise((r) => setTimeout(r, 15));
    await Promise.all([first, client.request("POST", "/b", { body: {} })]);
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(50);
  });

  it("caps parallel requests and frees slots after failures", async () => {
    let active = 0;
    let peak = 0;
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 3));
      active--;
      if (url.endsWith("/2")) throw new Error("network");
      return json({});
    });
    const client = make(fetchMock);
    const done = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => client.request("GET", `/x/${i}`)),
    );
    expect(peak).toBe(3);
    expect(done.filter((d) => d.status === "rejected")).toHaveLength(1);
  });

  it("stops waiting when aborted", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => limited());
    const abort = new AbortController();
    const call = make(fetchMock, { retryDelaysMs: [10_000] }).request("GET", "/x", {
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 10);
    await expect(call).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("parses Retry-After", () => {
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs("junk")).toBeUndefined();
    expect(retryAfterMs("7")).toBe(7000);
    expect(retryAfterMs(new Date(Date.now() - 5000).toUTCString())).toBe(0);
  });
});

describe("page size", () => {
  // Pretend server: honours `take` up to `cap`, 12 rows without it.
  const server = (total: number, cap = 200) =>
    vi.fn().mockImplementation(async (raw: string) => {
      const q = new URL(raw).searchParams;
      const take = Math.min(Number(q.get("take") ?? 12), cap);
      const start = (Number(q.get("page")) - 1) * take;
      const n = Math.max(0, Math.min(take, total - start));
      return json({
        data: Array.from({ length: n }, (_, i) => ({ id: String(start + i + 1), attributes: {} })),
        meta: { pagination: { total } },
      });
    });

  it("reads 608 contacts in 4 requests", async () => {
    const fetchMock = server(608);
    const all = await make(fetchMock).contacts.getAll(1000);
    expect(new Set(all.map((c) => c.id)).size).toBe(608);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("still gets everything when the server caps the page", async () => {
    const fetchMock = server(130, 50);
    const all = await make(fetchMock).contacts.getAll(500);
    expect(new Set(all.map((c) => c.id)).size).toBe(130);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("never returns more than maxResults", async () => {
    const fetchMock = server(608);
    expect(await make(fetchMock).contacts.getAll(5)).toHaveLength(5);
    expect(await make(fetchMock).contacts.getAll(250)).toHaveLength(250);
  });
});
