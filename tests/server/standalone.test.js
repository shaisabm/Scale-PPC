import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { apiRoutes, closeGracefully, compileRewrite, createApp, createNodeServer, cronMatches, loadCrons, matchApi, startCrons } from "../../server/standalone.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const quiet = { info() {}, warn() {}, error() {} };
const at = iso => new Date(iso);

describe("cronMatches", () => {
  it("fires hourly and daily schedules at their UTC minutes only", () => {
    expect(cronMatches("0 * * * *", at("2026-12-09T00:00:30Z"))).toBe(true);
    expect(cronMatches("0 * * * *", at("2026-12-09T13:00:30Z"))).toBe(true);
    expect(cronMatches("0 * * * *", at("2026-12-09T13:01:00Z"))).toBe(false);
    expect(cronMatches("0 13 * * *", at("2026-12-09T13:00:30Z"))).toBe(true);
    expect(cronMatches("0 13 * * *", at("2026-12-09T13:01:00Z"))).toBe(false);
    expect(cronMatches("0 13 * * *", at("2026-12-09T14:00:00Z"))).toBe(false);
  });

  it("reads steps, ranges and lists", () => {
    expect(cronMatches("*/15 * * * *", at("2026-12-09T08:45:00Z"))).toBe(true);
    expect(cronMatches("*/15 * * * *", at("2026-12-09T08:44:00Z"))).toBe(false);
    expect(cronMatches("0 9-17/4 * * *", at("2026-12-09T13:00:00Z"))).toBe(true);
    expect(cronMatches("0 9-17/4 * * *", at("2026-12-09T15:00:00Z"))).toBe(false);
    expect(cronMatches("5,35 * * 12 *", at("2026-12-09T10:35:00Z"))).toBe(true);
    expect(cronMatches("5,35 * * 11 *", at("2026-12-09T10:35:00Z"))).toBe(false);
  });

  it("fires on either a restricted day of month or day of week, and reads Sunday as 0 or 7", () => {
    // 2026-12-09 is a Wednesday (3); 2026-12-13 a Sunday.
    expect(cronMatches("0 0 1 * 3", at("2026-12-09T00:00:00Z"))).toBe(true);
    expect(cronMatches("0 0 9 * 1", at("2026-12-09T00:00:00Z"))).toBe(true);
    expect(cronMatches("0 0 * * 1-5", at("2026-12-13T00:00:00Z"))).toBe(false);
    expect(cronMatches("0 0 * * 7", at("2026-12-13T00:00:00Z"))).toBe(true);
  });
});

describe("compileRewrite", () => {
  const wellKnown = compileRewrite({ source: "/.well-known/:doc", destination: "/api/well-known?doc=:doc" });
  const wellKnownRest = compileRewrite({ source: "/.well-known/:doc/:rest*", destination: "/api/well-known?doc=:doc" });

  it("maps a matching path to its destination", () => {
    expect(wellKnown("/.well-known/oauth-authorization-server")).toBe("/api/well-known?doc=oauth-authorization-server");
    expect(wellKnownRest("/.well-known/oauth-protected-resource/api/mcp")).toBe("/api/well-known?doc=oauth-protected-resource");
  });

  it("leaves other paths alone", () => {
    expect(wellKnown("/.well-known")).toBeNull();
    expect(wellKnown("/.well-known/a/b")).toBeNull();
    expect(wellKnown("/well-known/a")).toBeNull();
  });
});

describe("matchApi", () => {
  const routes = apiRoutes(join(REPO, "api"));

  it("prefers a file to a dynamic segment, as Vercel does", () => {
    expect(matchApi(routes, "/api/ads/trend")).toMatch(/api[/\\]ads[/\\]trend\.js$/);
    expect(matchApi(routes, "/api/ads/zero-sales-settings")).toMatch(/\[settings\]\.js$/);
    expect(matchApi(routes, "/api/sync/ads")).toMatch(/api[/\\]sync[/\\]ads\.js$/);
    expect(matchApi(routes, "/api/login")).toMatch(/\[route\]\.js$/);
  });

  it("matches whole paths only", () => {
    expect(matchApi(routes, "/api/ads/trend/extra")).toBeNull();
    expect(matchApi(routes, "/api")).toBeNull();
  });
});

describe("createApp", () => {
  let root;
  let handle;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "scale-ppc-standalone-"));
    mkdirSync(join(root, "api/ads"), { recursive: true });
    mkdirSync(join(root, "app/dist/Ads/AdvertisingTrend"), { recursive: true });
    writeFileSync(join(root, "vercel.json"), JSON.stringify({ rewrites: [{ source: "/.well-known/:doc", destination: "/api/echo?doc=:doc" }] }));
    writeFileSync(join(root, "api/echo.js"), `export const GET = r => Response.json({ url: r.url, method: r.method });
export async function POST(r) { return Response.json({ body: await r.json() }); }`);
    writeFileSync(join(root, "api/ads/[name].js"), `export const PUT = r => Response.json({ dynamic: new URL(r.url).pathname });`);
    writeFileSync(join(root, "api/boom.js"), `export function GET() { throw new Error("boom"); }`);
    writeFileSync(join(root, "app/dist/index.html"), "<h1>home</h1>");
    writeFileSync(join(root, "app/dist/core.js"), "window.SP = {};");
    writeFileSync(join(root, "app/dist/Ads/AdvertisingTrend/index.html"), "<h1>trend</h1>");
    writeFileSync(join(root, "app/dist/404.html"), "<h1>missing</h1>");
    writeFileSync(join(root, "secret.txt"), "outside dist");
    handle = createApp({ root, log: quiet });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const get = (path, init) => handle(new Request(`https://app.test${path}`, init));

  it("serves built files with their content type", async () => {
    const res = await get("/core.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await res.text()).toBe("window.SP = {};");
  });

  it("serves a page directory's index.html with or without the trailing slash", async () => {
    expect(await (await get("/")).text()).toBe("<h1>home</h1>");
    expect(await (await get("/Ads/AdvertisingTrend")).text()).toBe("<h1>trend</h1>");
    expect(await (await get("/Ads/AdvertisingTrend/")).text()).toBe("<h1>trend</h1>");
  });

  it("answers unknown pages with 404.html and a 404 status", async () => {
    const res = await get("/Nope");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("<h1>missing</h1>");
  });

  it("never serves files outside app/dist", async () => {
    const res = await get("/..%2f..%2fsecret.txt");
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("outside dist");
  });

  it("answers a matching If-None-Match with 304", async () => {
    const etag = (await get("/core.js")).headers.get("etag");
    expect((await get("/core.js", { headers: { "If-None-Match": etag } })).status).toBe(304);
  });

  it("answers HEAD without a body", async () => {
    const res = await get("/core.js", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("15");
    expect(await res.text()).toBe("");
  });

  it("calls the function's handler for the method, with the request body", async () => {
    expect(await (await get("/api/echo")).json()).toEqual({ url: "https://app.test/api/echo", method: "GET" });
    const res = await get("/api/echo", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(await res.json()).toEqual({ body: { a: 1 } });
  });

  it("refuses a method the function doesn't export, naming the ones it does", async () => {
    const res = await get("/api/echo", { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
  });

  it("routes dynamic segments and 404s unknown API paths", async () => {
    expect(await (await get("/api/ads/high-acos-settings", { method: "PUT" })).json()).toEqual({ dynamic: "/api/ads/high-acos-settings" });
    expect((await get("/api/missing/deep/path")).status).toBe(404);
  });

  it("applies vercel.json rewrites, keeping the query string", async () => {
    const { url } = await (await get("/.well-known/openid-configuration?x=1")).json();
    expect(new URL(url).pathname).toBe("/api/echo");
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ doc: "openid-configuration", x: "1" });
  });

  it("turns a function that throws into a 500", async () => {
    const res = await get("/api/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error." });
  });
});

describe("createNodeServer with the real api/", () => {
  let server;
  let base;

  beforeAll(async () => {
    server = createNodeServer(createApp({ root: REPO, log: quiet }), { log: quiet });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  it("builds the public origin from the proxy's X-Forwarded-Proto and the Host header", async () => {
    const res = await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: { "X-Forwarded-Proto": "https" } });
    expect(res.status).toBe(200);
    const meta = await res.json();
    expect(meta.issuer).toBe(`https://${new URL(base).host}`);
    expect(meta.token_endpoint).toBe(`https://${new URL(base).host}/api/token`);
  });

  it("passes the request body through and returns the session cookie", async () => {
    vi.stubEnv("APP_PASSWORD", "open-sesame");
    vi.stubEnv("SESSION_SECRET", "session-secret");
    const wrong = await fetch(`${base}/api/login`, { method: "POST", body: JSON.stringify({ password: "nope" }) });
    expect(wrong.status).toBe(401);
    const res = await fetch(`${base}/api/login`, { method: "POST", body: JSON.stringify({ password: "open-sesame" }) });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^sp_session=.+; Path=\/; HttpOnly; Secure/)]);
  });

  it("keeps protected routes behind sign-in", async () => {
    vi.stubEnv("SESSION_SECRET", "session-secret");
    expect((await fetch(`${base}/api/ads/trend`)).status).toBe(401);
  });
});

describe("startCrons", () => {
  const crons = [{ path: "/api/sync/ads?run=request", schedule: "0 13 * * *" }, { path: "/api/sync/ads?run=collect", schedule: "0 14 * * *" }];

  function run(env, times) {
    vi.useFakeTimers();
    const handle = vi.fn(async () => new Response("{}"));
    let i = 0;
    const stop = startCrons({ crons, handle, env, log: quiet, now: () => at(times[Math.min(i++, times.length - 1)]), intervalMs: 1000 });
    vi.advanceTimersByTime(1000 * times.length);
    stop();
    vi.useRealTimers();
    return handle;
  }

  it("calls each job once in its minute, with the cron secret", () => {
    const handle = run({ VERCEL_ENV: "production", CRON_SECRET: "s3cret" }, ["2026-12-09T12:59:50Z", "2026-12-09T13:00:05Z", "2026-12-09T13:00:40Z", "2026-12-09T14:00:01Z"]);
    expect(handle).toHaveBeenCalledTimes(2);
    const [first] = handle.mock.calls[0];
    expect(new URL(first.url).pathname + new URL(first.url).search).toBe("/api/sync/ads?run=request");
    expect(first.headers.get("authorization")).toBe("Bearer s3cret");
    expect(new URL(handle.mock.calls[1][0].url).search).toBe("?run=collect");
  });

  it("stays off outside production and without a cron secret", () => {
    expect(run({ VERCEL_ENV: "preview", CRON_SECRET: "s3cret" }, ["2026-12-09T13:00:00Z"])).not.toHaveBeenCalled();
    expect(run({ VERCEL_ENV: "production" }, ["2026-12-09T13:00:00Z"])).not.toHaveBeenCalled();
  });

  it("stops new runs at once, but settles only when the run already going has finished", async () => {
    vi.useFakeTimers();
    let finish;
    const handle = vi.fn(() => new Promise(resolve => (finish = () => resolve(new Response("{}")))));
    const times = ["2026-12-09T13:00:05Z", "2026-12-09T14:00:05Z"];
    let i = 0;
    const stop = startCrons({ crons, handle, env: { VERCEL_ENV: "production", CRON_SECRET: "s3cret" }, log: quiet, now: () => at(times[Math.min(i++, 1)]), intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle).toHaveBeenCalledTimes(1);
    let settled = false;
    const stopped = stop().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(5000);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    finish();
    await stopped;
    expect(settled).toBe(true);
    vi.useRealTimers();
  });

  it("skips starting another run of a job while its previous run is still in progress", async () => {
    vi.useFakeTimers();
    let finish;
    const handle = vi.fn(() => (finish ? Promise.resolve(new Response("{}")) : new Promise(resolve => (finish = () => resolve(new Response("{}"))))));
    const hourly = [{ path: "/api/sync/ads", schedule: "0 * * * *" }];
    const times = ["2026-12-09T13:00:05Z", "2026-12-09T14:00:05Z", "2026-12-09T15:00:05Z"];
    let i = 0;
    const stop = startCrons({ crons: hourly, handle, env: { VERCEL_ENV: "production", CRON_SECRET: "s3cret" }, log: quiet, now: () => at(times[Math.min(i++, times.length - 1)]), intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle).toHaveBeenCalledTimes(2);
    await stop();
    vi.useRealTimers();
  });

  it("settles at once when nothing is running or the jobs are off", async () => {
    const stop = startCrons({ crons, handle: vi.fn(), env: { VERCEL_ENV: "production", CRON_SECRET: "s3cret" }, log: quiet, now: () => at("2026-12-09T12:00:00Z") });
    await expect(stop()).resolves.toBeUndefined();
    await expect(startCrons({ crons, handle: vi.fn(), env: { VERCEL_ENV: "preview" }, log: quiet })()).resolves.toBeUndefined();
  });
});

describe("closeGracefully", () => {
  afterEach(() => vi.useRealTimers());

  function fakeServer() {
    let onClosed;
    return { close: vi.fn(cb => (onClosed = cb)), closeIdleConnections: vi.fn(), requestsFinish: () => onClosed() };
  }

  function deferred() {
    let resolve;
    return { promise: new Promise(r => (resolve = r)), resolve };
  }

  it("exits only once the open requests and the running jobs have both finished", async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const jobs = deferred();
    const stopCrons = vi.fn(() => jobs.promise);
    const exit = vi.fn();
    const closed = closeGracefully({ server, stopCrons, exit });
    expect(stopCrons).toHaveBeenCalledTimes(1);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    server.requestsFinish();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exit).not.toHaveBeenCalled();
    jobs.resolve();
    await closed;
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("waits for open requests even when no job is running", async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const exit = vi.fn();
    const closed = closeGracefully({ server, stopCrons: () => Promise.resolve(), exit });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exit).not.toHaveBeenCalled();
    server.requestsFinish();
    await closed;
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits at the deadline when a job is still running", async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const exit = vi.fn();
    closeGracefully({ server, stopCrons: () => new Promise(() => {}), exit, deadlineMs: 25_000 });
    server.requestsFinish();
    await vi.advanceTimersByTimeAsync(24_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});

describe("crons.json", () => {
  it("holds the hourly Ads and Seller Central sync, at a path a real function serves", () => {
    const crons = loadCrons(REPO);
    expect(crons).toEqual([
      { path: "/api/sync/ads", schedule: "0 * * * *" },
    ]);
    const routes = apiRoutes(join(REPO, "api"));
    for (const { path } of crons) expect(matchApi(routes, new URL(path, "http://x").pathname)).toMatch(/api[/\\]sync[/\\]ads\.js$/);
  });

  it("keeps vercel.json free of crons, so Vercel never runs the sync a second time", () => {
    expect(JSON.parse(readFileSync(join(REPO, "vercel.json"), "utf8"))).not.toHaveProperty("crons");
  });

  it("refuses a malformed file instead of starting with no jobs", () => {
    const root = mkdtempSync(join(tmpdir(), "scale-ppc-crons-"));
    try {
      for (const bad of [{}, { crons: "0 13 * * *" }, { crons: [{ path: "api/sync/ads", schedule: "0 13 * * *" }] }, { crons: [{ path: "/api/sync/ads", schedule: "0 13 * *" }] }]) {
        writeFileSync(join(root, "crons.json"), JSON.stringify(bad));
        expect(() => loadCrons(root)).toThrow(/crons\.json must hold/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
