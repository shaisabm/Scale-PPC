import { gunzipSync } from "node:zlib";
import { getAccessToken } from "../amazon/lwa.js";

// Selling Partner API client for the North America region. Like the Amazon Ads client, every call
// passes a write guard first: production gets reads only (GETs, report requests and fee
// estimates, which create nothing in the account), and anything else may only go to the sandbox.

const HOSTS = {
  prod: "https://sellingpartnerapi-na.amazon.com",
  sandbox: "https://sandbox.sellingpartnerapi-na.amazon.com",
};
export const US_MARKETPLACE = "ATVPDKIKX0DER";

const READ_POSTS = [
  /^\/reports\/2021-06-30\/reports$/,
  /^\/products\/fees\/v0\/(items|listings)\/[^/]+\/feesEstimate$/,
  /^\/products\/fees\/v0\/feesEstimate$/,
];

export function isSpReadOnly(method, path) {
  if (method === "GET") return true;
  return method === "POST" && READ_POSTS.some(re => re.test(path.split(/[?#]/)[0]));
}

export function assertSpAllowed({ method, path, sandbox }) {
  if (isSpReadOnly(method, path) || sandbox) return;
  throw new Error(`Blocked ${method} ${path}: Selling Partner API writes may only go to the sandbox.`);
}

function need(env, name) {
  if (!env[name]) throw new Error(`Missing environment variable ${name}`);
  return env[name];
}

/** Settings for the production app (reads only) or, with sandbox, the sandbox app. */
export function spConfig(env = process.env, { sandbox = false } = {}) {
  const prefix = sandbox ? "SP_API_SANDBOX" : "SP_API_PROD";
  return {
    sandbox,
    host: sandbox ? HOSTS.sandbox : HOSTS.prod,
    clientId: need(env, `${prefix}_CLIENT_ID`),
    clientSecret: need(env, `${prefix}_CLIENT_SECRET`),
    refreshToken: need(env, `${prefix}_REFRESH_TOKEN`),
    marketplaceId: env.SP_API_MARKETPLACE_ID || US_MARKETPLACE,
  };
}

export const hasSpCredentials = (env = process.env) => ["SP_API_PROD_CLIENT_ID", "SP_API_PROD_CLIENT_SECRET", "SP_API_PROD_REFRESH_TOKEN"].every(name => env[name]);

// Seller and merchant identifiers are sensitive: they never leave this client.
const SENSITIVE_KEYS = new Set(["SellerId", "sellerId", "MerchantId", "merchantId", "sellerID"]);

export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!SENSITIVE_KEYS.has(k)) out[k] = redact(v);
    return out;
  }
  return value;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * `deadline` (ms since the epoch) is when the caller must stop: a throttled request isn't retried
 * when the wait would run past it (the 429 goes back to the caller instead), and any request still
 * going at the deadline, a report download or token exchange included, is aborted.
 */
export function createSpClient(cfg, { fetch: rawFetch = globalThis.fetch, sleep = wait, retries = 3, deadline = Infinity, now = Date.now } = {}) {
  const fetch = (url, init = {}) => {
    if (!Number.isFinite(deadline)) return rawFetch(url, init);
    const limit = AbortSignal.timeout(Math.max(1, deadline - now()));
    return rawFetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit });
  };
  async function request(method, path, { query, body, signal } = {}) {
    assertSpAllowed({ method, path, sandbox: cfg.sandbox });
    const url = new URL(cfg.host + path);
    if (url.protocol !== "https:") throw new Error("Refusing to send Selling Partner API credentials over plain http.");
    for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
    for (let attempt = 0; ; attempt++) {
      const token = await getAccessToken({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken: cfg.refreshToken }, { fetch });
      const res = await fetch(url.href, {
        method, signal,
        headers: { "x-amz-access-token": token, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // Throttled: wait and try again, a few times, before giving the 429 to the caller.
      const pause = Math.min(2000 * 2 ** attempt, 15_000);
      if (res.status === 429 && attempt < retries && now() + pause < deadline) {
        await sleep(pause);
        continue;
      }
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, data: redact(data) };
    }
  }

  const fail = (what, { status, data }) => Object.assign(
    new Error(`${what} failed: HTTP ${status} ${JSON.stringify(data?.errors || data).slice(0, 300)}`),
    { httpStatus: status },
  );

  return {
    request,
    marketplaceId: cfg.marketplaceId,
    sandbox: cfg.sandbox,

    /** Requests a report; resolves to its id. */
    async createReport({ reportType, start, end, options }) {
      const res = await request("POST", "/reports/2021-06-30/reports", {
        body: {
          reportType,
          marketplaceIds: [cfg.marketplaceId],
          ...(start ? { dataStartTime: start } : {}),
          ...(end ? { dataEndTime: end } : {}),
          ...(options ? { reportOptions: options } : {}),
        },
      });
      if (res.status !== 202 || !res.data?.reportId) throw fail("Report request", res);
      return String(res.data.reportId);
    },

    /** { processingStatus: IN_QUEUE | IN_PROGRESS | DONE | CANCELLED | FATAL, reportDocumentId }. */
    async getReport(reportId) {
      const res = await request("GET", `/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`);
      if (res.status !== 200) throw fail("Report status", res);
      return res.data;
    },

    /** A report document's text, unzipped when Amazon compressed it. */
    async getDocument(documentId) {
      const res = await request("GET", `/reports/2021-06-30/documents/${encodeURIComponent(documentId)}`);
      if (res.status !== 200 || !res.data?.url) throw fail("Report document", res);
      const download = await fetch(res.data.url);
      if (!download.ok) throw new Error(`Report download failed: HTTP ${download.status}`);
      let buf = Buffer.from(await download.arrayBuffer());
      if (res.data.compressionAlgorithm === "GZIP") buf = gunzipSync(buf);
      return buf.toString("utf8");
    },
  };
}
