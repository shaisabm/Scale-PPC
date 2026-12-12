import { createReadStream, readFileSync, readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs Scale PPC as one Node process outside Vercel (Docker, Coolify): app/dist as static files, the
// api/ functions at the paths Vercel gives them, vercel.json's rewrites, and the scheduled jobs in
// crons.json. The jobs live outside vercel.json so that Vercel never schedules them: this server is
// the only one that runs the hourly sync. `node server/standalone.js` starts it on PORT (3000).
// Standalone runtime entrypoint for self-hosted Coolify deployments.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
};

const jsonError = (error, status, headers = {}) =>
  new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });

/** Every function file under api/, as path segments ("[name]" is a dynamic one), static segments first. */
export function apiRoutes(apiDir) {
  const routes = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name), [...prefix, entry.name]);
      else if (/\.m?js$/.test(entry.name)) {
        const name = entry.name.replace(/\.m?js$/, "");
        routes.push({ segments: name === "index" ? prefix : [...prefix, name], file: join(dir, entry.name) });
      }
    }
  };
  walk(apiDir, []);
  const dynamic = s => /^\[.+\]$/.test(s);
  // Vercel prefers a static segment to a dynamic one at the same place: /api/ads/trend beats /api/ads/[settings].
  const key = r => r.segments.map(s => (dynamic(s) ? "1" : "0")).join("");
  return routes.sort((a, b) => key(a).localeCompare(key(b))).map(r => ({ ...r, dynamic: r.segments.map(dynamic) }));
}

/** The function file serving `pathname` (which starts with /api/), or null. */
export function matchApi(routes, pathname) {
  const parts = pathname.replace(/^\/api\/?/, "").replace(/\/$/, "").split("/").filter(Boolean);
  return routes.find(r => r.segments.length === parts.length && r.segments.every((s, i) => r.dynamic[i] || s === parts[i]))?.file ?? null;
}

/** A vercel.json rewrite ("/a/:x", "/a/:x/:rest*") as a function from a pathname to its destination, or null. */
export function compileRewrite({ source, destination }) {
  const names = [];
  let pattern = "";
  for (const segment of source.split("/").slice(1)) {
    const param = segment.match(/^:(\w+)([*+?]?)$/);
    if (!param) {
      pattern += `/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
      continue;
    }
    names.push(param[1]);
    pattern += { "": "/([^/]+)", "?": "(?:/([^/]+))?", "+": "/(.+)", "*": "(?:/(.*))?" }[param[2]];
  }
  const regex = new RegExp(`^${pattern}/?$`);
  return pathname => {
    const m = pathname.match(regex);
    if (!m) return null;
    const values = Object.fromEntries(names.map((n, i) => [n, m[i + 1] ?? ""]));
    return destination.replace(/:(\w+)\*?/g, (whole, n) => (n in values ? encodeURIComponent(values[n]) : whole));
  };
}

function fieldMatches(field, value, min, max) {
  return field.split(",").some(part => {
    const [range, stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    let [lo, hi] = range === "*" ? [min, max] : range.split("-").map(Number);
    if (hi === undefined) hi = stepText ? max : lo;
    return value >= lo && value <= hi && (value - lo) % step === 0;
  });
}

/** Whether a five-field cron expression fires at this minute, in UTC like Vercel Cron. */
export function cronMatches(expression, date) {
  const [minute, hour, dom, month, dow] = expression.trim().split(/\s+/);
  const day = date.getUTCDay();
  const domOk = fieldMatches(dom, date.getUTCDate(), 1, 31);
  const dowOk = fieldMatches(dow, day, 0, 7) || (day === 0 && fieldMatches(dow, 7, 0, 7));
  // As in cron, a restricted day-of-month and day-of-week fire on either.
  const dayOk = dom !== "*" && dow !== "*" ? domOk || dowOk : domOk && dowOk;
  return fieldMatches(minute, date.getUTCMinutes(), 0, 59) && fieldMatches(hour, date.getUTCHours(), 0, 23) && fieldMatches(month, date.getUTCMonth() + 1, 1, 12) && dayOk;
}

async function staticFile(distDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const target = resolve(distDir, `.${decoded}`);
  if (target !== distDir && !target.startsWith(distDir + sep)) return null;
  for (const file of [target, join(target, "index.html")]) {
    const info = await stat(file).catch(() => null);
    if (info?.isFile()) return { file, info };
  }
  return null;
}

function fileResponse(request, { file, info }, status = 200) {
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = { "Content-Type": TYPES[extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "public, max-age=0, must-revalidate", ETag: etag };
  if (status === 200 && request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  const body = request.method === "HEAD" ? null : Readable.toWeb(createReadStream(file));
  return new Response(body, { status, headers: { ...headers, "Content-Length": String(info.size) } });
}

/** A fetch-style handler (Request -> Response) for the whole site, laid out as in the repo. */
export function createApp({ root = ROOT, log = console } = {}) {
  const distDir = resolve(root, "app/dist");
  const routes = apiRoutes(join(root, "api"));
  const config = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
  const rewrites = (config.rewrites || []).map(compileRewrite);

  async function callFunction(request, file) {
    const mod = await import(pathToFileURL(file).href);
    const handler = mod[request.method] || (request.method === "HEAD" ? mod.GET : undefined);
    if (typeof handler !== "function") return jsonError("Method not allowed.", 405, { Allow: METHODS.filter(m => typeof mod[m] === "function").join(", ") });
    const response = await handler(request);
    return request.method === "HEAD" ? new Response(null, response) : response;
  }

  return async function handle(request) {
    let url = new URL(request.url);
    for (const rewrite of rewrites) {
      const destination = rewrite(url.pathname);
      if (!destination) continue;
      const next = new URL(destination, url);
      for (const [k, v] of url.searchParams) if (!next.searchParams.has(k)) next.searchParams.append(k, v);
      request = new Request(next, request);
      url = next;
      break;
    }
    try {
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        const file = matchApi(routes, url.pathname);
        return file ? await callFunction(request, file) : jsonError("Not found.", 404);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return jsonError("Method not allowed.", 405, { Allow: "GET, HEAD" });
      const found = await staticFile(distDir, url.pathname);
      if (found) return fileResponse(request, found);
      const notFound = await staticFile(distDir, "/404.html");
      return notFound ? fileResponse(request, notFound, 404) : new Response("Not found", { status: 404 });
    } catch (err) {
      log.error(`${request.method} ${url.pathname} failed:`, err);
      return jsonError("Internal error.", 500);
    }
  };
}

/** Node request -> Request. The proxy in front (Traefik) says in X-Forwarded-Proto whether it was HTTPS. */
export function toRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || "http";
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(`${proto}://${req.headers.host || "localhost"}${req.url}`, { method: req.method, headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: hasBody ? "half" : undefined });
}

async function send(res, response) {
  const headers = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) return void res.end();
  await pipeline(Readable.fromWeb(response.body), res);
}

/** Node HTTP server around a fetch-style handler. */
export function createNodeServer(handle, { log = console } = {}) {
  const server = createServer((req, res) => {
    Promise.resolve()
      .then(() => handle(toRequest(req)))
      .then(response => send(res, response))
      .catch(err => {
        if (res.headersSent) return void res.destroy(err);
        log.error(`${req.method} ${req.url} failed:`, err);
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" }).end('{"error":"Internal error."}');
      });
  });
  // Longer than Traefik's 90-second idle timeout, so the proxy never reuses a connection Node just closed.
  server.keepAliveTimeout = 95_000;
  server.headersTimeout = 96_000;
  return server;
}

/**
 * Runs crons.json's jobs against `handle`, as Vercel Cron did: production only, UTC, a GET with
 * "Authorization: Bearer <CRON_SECRET>". Returns a function that stops them: no run starts after
 * it is called, and the promise it returns settles once the runs already going have finished.
 */
export function startCrons({ crons = [], handle, env = process.env, origin = "http://localhost", log = console, now = () => new Date(), intervalMs = 15_000 }) {
  const off = () => Promise.resolve();
  if (!crons.length) return off;
  if (env.VERCEL_ENV !== "production") {
    log.info(`Scheduled jobs are off outside production (VERCEL_ENV=${env.VERCEL_ENV || "unset"}).`);
    return off;
  }
  if (!env.CRON_SECRET) {
    log.warn("Scheduled jobs are off: CRON_SECRET is not set.");
    return off;
  }
  let lastMinute = "";
  // The runs call `handle` directly, not through the HTTP server, so closing the server doesn't wait for them.
  const active = new Set();
  const running = new Set();
  const run = async ({ path }) => {
    const started = Date.now();
    try {
      const response = await handle(new Request(new URL(path, origin), { headers: { Authorization: `Bearer ${env.CRON_SECRET}`, "User-Agent": "scale-ppc-cron/1.0" } }));
      const body = await response.text();
      log.info(`cron ${path}: ${response.status} in ${Date.now() - started} ms ${body.slice(0, 500)}`);
    } catch (err) {
      log.error(`cron ${path} failed:`, err);
    }
  };
  const tick = () => {
    const date = now();
    const minute = date.toISOString().slice(0, 16);
    if (minute === lastMinute) return;
    lastMinute = minute;
    for (const cron of crons) {
      if (!cronMatches(cron.schedule, date)) continue;
      if (running.has(cron)) {
        log.info(`cron ${cron.path}: skipped (previous run still in progress)`);
        continue;
      }
      running.add(cron);
      const job = run(cron).finally(() => {
        running.delete(cron);
        active.delete(job);
      });
      active.add(job);
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  log.info(`Scheduled jobs: ${crons.map(c => `${c.schedule} ${c.path}`).join("; ")} (UTC)`);
  return () => {
    clearInterval(timer);
    return Promise.allSettled([...active]).then(() => {});
  };
}

/**
 * Stops taking requests and scheduled jobs, then exits once the open requests and the jobs already
 * running have both finished, or after `deadlineMs` at the latest.
 */
export function closeGracefully({ server, stopCrons, exit = code => process.exit(code), deadlineMs = 25_000 }) {
  const jobsDone = stopCrons();
  const requestsDone = new Promise(resolve => server.close(() => resolve()));
  server.closeIdleConnections();
  const deadline = setTimeout(() => exit(0), deadlineMs);
  deadline.unref?.();
  return Promise.all([requestsDone, jobsDone]).then(() => {
    clearTimeout(deadline);
    exit(0);
  });
}

/** The scheduled jobs ({ path, schedule }) in crons.json, in the format vercel.json used. */
export function loadCrons(root = ROOT) {
  const crons = JSON.parse(readFileSync(join(root, "crons.json"), "utf8")).crons;
  if (!Array.isArray(crons) || !crons.every(c => typeof c?.path === "string" && c.path.startsWith("/") && typeof c.schedule === "string" && c.schedule.trim().split(/\s+/).length === 5)) {
    throw new Error("crons.json must hold { crons: [{ path: \"/...\", schedule: \"m h dom mon dow\" }] }");
  }
  return crons;
}

export function start({ root = ROOT, env = process.env, log = console } = {}) {
  const handle = createApp({ root, log });
  const port = Number(env.PORT) || 3000;
  const server = createNodeServer(handle, { log });
  const stopCrons = startCrons({ crons: loadCrons(root), handle, env, origin: `http://localhost:${port}`, log });
  server.listen(port, env.HOST || "0.0.0.0", () => log.info(`Scale PPC listening on port ${port} (VERCEL_ENV=${env.VERCEL_ENV || "unset"})`));
  const onSignal = signal => {
    log.info(`${signal}: shutting down`);
    closeGracefully({ server, stopCrons });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) start();
