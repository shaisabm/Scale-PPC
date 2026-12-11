import { randomUUID } from "node:crypto";
import { migrate } from "../db.js";
import { addDays, todayIn } from "../http.js";
import { addMonths, monthEnd, weekStart } from "../mcp/lib/dates.js";

// Stores Selling Partner API data in Turso for the MCP tools: Sales and Traffic per child ASIN (daily,
// weekly and monthly, as Amazon publishes each), Search Query Performance (weekly and monthly),
// and daily snapshots of FBA stock, catalog details, Best Seller Rank, price and fees. Reports are
// requested once per period and collected by later runs, like the Amazon Ads sync.

export const SALES_TRAFFIC = "GET_SALES_AND_TRAFFIC_REPORT";
export const SQP = "GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT";
export const MERCHANT_LISTINGS = "GET_MERCHANT_LISTINGS_ALL_DATA";
export const MERCHANT_LISTINGS_OPTIONS = { preferredReportDocumentLocale: "en_US" };
const STALE_MS = 20 * 3600 * 1000;
const GIVE_UP_MS = 24 * 3600 * 1000;
const FRESH_DAYS = 3; // Orders this recent can still be cancelled or change, so those days refresh daily.
const SQP_ASIN_CHARS = 200; // Amazon's limit on the space-separated ASIN list of one SQP request.
const MAX_ATTEMPTS = 3; // A period whose report failed is requested again up to this many times in all,
const RETRY_AFTER_MS = 6 * 3600 * 1000; // once this long after each failure.
const STEP_MS = 5_000; // Time kept in hand before starting a step that calls Amazon, under a deadline.
export const RESERVE_MS = 10 * 60_000; // How long a reserved report request blocks another run from sending it.

const num = v => Number(v) || 0;
const invalidListingsError = msg => Object.assign(new Error(msg), { invalidListingsDocument: true });
// Reports write money as { amount }, the pricing and fees APIs as { Amount }.
const moneyOf = v => (v && typeof v === "object" ? v.amount ?? v.Amount : v);
const amount = v => num(moneyOf(v));
const optional = v => {
  const x = moneyOf(v);
  return x == null || x === "" || !Number.isFinite(Number(x)) ? null : Number(x);
};

/**
 * `promise`'s value, or `fallback` once `deadline` (ms since the epoch) passes, whichever comes
 * first, so a caller with a hard time limit answers in time whatever the work is doing.
 */
export function settleBy(promise, deadline, fallback, now = Date.now) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(fallback), Math.max(0, deadline - now())); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Thrown when a step stops for the caller's deadline; what it stored so far is kept. */
export class DeadlineReached extends Error {
  constructor() {
    super("Stopped before the time limit");
    this.name = "DeadlineReached";
  }
}

/**
 * Sales and Traffic periods to request, newest first: each day of the last `days` (ending
 * yesterday), each complete week of the last `weeks` and each complete month of the last `months`.
 * A period is due when never stored, or when it's recent and was stored more than 20 hours ago.
 * `synced` maps "PERIOD|start" to { synced_at, end }.
 */
export function planSalesTraffic({ today, synced, now, days = 90, weeks = 13, months = 12 }) {
  const out = [];
  // A failed period in the map is waiting for its retry or given up: only stored ones are refreshed.
  // A stored period whose last refresh failed is asked for again on the same terms as any failure:
  // up to MAX_ATTEMPTS times, RETRY_AFTER_MS after each, whether or not it is still recent.
  const due = (period, start, end, fresh) => {
    const s = synced.get(`${period}|${start}`);
    if (!s) return true;
    if (s.status === "failed") return false;
    if (s.attempts > 0 && s.failed_at) return s.attempts < MAX_ATTEMPTS && now - Date.parse(s.failed_at) > RETRY_AFTER_MS;
    return fresh && now - Date.parse(s.synced_at) > STALE_MS;
  };
  const yesterday = addDays(today, -1);
  for (let i = 0; i < days; i++) {
    const d = addDays(yesterday, -i);
    if (due("DAY", d, d, i < FRESH_DAYS)) out.push({ period: "DAY", start: d, end: d });
  }
  // A week or month is requested once its last day is two days past, and refreshed the week after.
  let ws = addDays(weekStart(today), -7);
  for (let i = 0; i < weeks; i++, ws = addDays(ws, -7)) {
    const we = addDays(ws, 6);
    if (we > addDays(today, -2)) continue;
    if (due("WEEK", ws, we, we >= addDays(today, -9))) out.push({ period: "WEEK", start: ws, end: we });
  }
  let ms = addMonths(today, -1);
  for (let i = 0; i < months; i++, ms = addMonths(ms, -1)) {
    const me = monthEnd(ms);
    if (me > addDays(today, -2)) continue;
    if (due("MONTH", ms, me, me >= addDays(today, -9))) out.push({ period: "MONTH", start: ms, end: me });
  }
  return out;
}

/** Search Query Performance periods: complete weeks (Amazon publishes them a few days late) and months. */
export function planSqp({ today, synced, weeks = 13, months = 3 }) {
  const out = [];
  let ws = addDays(weekStart(today), -7);
  for (let i = 0; i < weeks; i++, ws = addDays(ws, -7)) {
    const we = addDays(ws, 6);
    if (we > addDays(today, -4)) continue;
    if (!synced.has(`WEEK|${ws}`)) out.push({ period: "WEEK", start: ws, end: we });
  }
  let ms = addMonths(today, -1);
  for (let i = 0; i < months; i++, ms = addMonths(ms, -1)) {
    const me = monthEnd(ms);
    if (me > addDays(today, -4)) continue;
    if (!synced.has(`MONTH|${ms}`)) out.push({ period: "MONTH", start: ms, end: me });
  }
  return out;
}

/** ASINs in groups whose space-separated list fits one SQP request. */
export function sqpChunks(asins) {
  const chunks = [];
  let current = [];
  for (const asin of [...new Set(asins)].sort()) {
    if (current.length && [...current, asin].join(" ").length > SQP_ASIN_CHARS) {
      chunks.push(current);
      current = [];
    }
    current.push(asin);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/** Sales and Traffic document -> per-SKU rows and whole-account totals. */
export function parseSalesTraffic(text) {
  const doc = JSON.parse(text);
  const rows = (doc.salesAndTrafficByAsin || []).map(r => {
    const s = r.salesByAsin || {}, t = r.trafficByAsin || {};
    return {
      sku: String(r.sku || ""), asin: String(r.childAsin || r.parentAsin || ""), parentAsin: String(r.parentAsin || ""),
      orderedSales: amount(s.orderedProductSales), orderedSalesB2b: amount(s.orderedProductSalesB2B),
      units: num(s.unitsOrdered), unitsB2b: num(s.unitsOrderedB2B), orderItems: num(s.totalOrderItems), orderItemsB2b: num(s.totalOrderItemsB2B),
      unitsRefunded: num(s.unitsRefunded),
      sessions: num(t.sessions), sessionsB2b: num(t.sessionsB2B), browserSessions: num(t.browserSessions), mobileSessions: num(t.mobileAppSessions),
      pageViews: num(t.pageViews), pageViewsB2b: num(t.pageViewsB2B), browserPageViews: num(t.browserPageViews), mobilePageViews: num(t.mobileAppPageViews),
      buyBoxPct: optional(t.buyBoxPercentage),
    };
  });
  const totals = { orderedSales: 0, units: 0, orderItems: 0, unitsRefunded: 0, sessions: 0, pageViews: 0, browserSessions: 0, mobileSessions: 0, buyBoxPct: null };
  for (const d of doc.salesAndTrafficByDate || []) {
    const s = d.salesByDate || {}, t = d.trafficByDate || {};
    totals.orderedSales += amount(s.orderedProductSales);
    totals.units += num(s.unitsOrdered);
    totals.orderItems += num(s.totalOrderItems);
    totals.unitsRefunded += num(s.unitsRefunded);
    totals.sessions += num(t.sessions);
    totals.pageViews += num(t.pageViews);
    totals.browserSessions += num(t.browserSessions);
    totals.mobileSessions += num(t.mobileAppSessions);
    if (t.buyBoxPercentage != null) totals.buyBoxPct = num(t.buyBoxPercentage);
  }
  return { rows, totals, hasDates: (doc.salesAndTrafficByDate || []).length > 0 };
}

/** Search Query Performance document -> one row per ASIN and query. */
export function parseSqp(text) {
  const doc = JSON.parse(text);
  return (doc.dataByAsin || []).map(r => ({
    asin: String(r.asin || ""), query: String(r.searchQueryData?.searchQuery || ""),
    queryScore: r.searchQueryData?.searchQueryScore ?? null, queryVolume: num(r.searchQueryData?.searchQueryVolume),
    impressionsTotal: num(r.impressionData?.totalQueryImpressionCount), impressionsAsin: num(r.impressionData?.asinImpressionCount),
    clicksTotal: num(r.clickData?.totalClickCount), clicksAsin: num(r.clickData?.asinClickCount),
    clickPriceTotal: optional(r.clickData?.totalMedianClickPrice), clickPriceAsin: optional(r.clickData?.asinMedianClickPrice),
    cartAddsTotal: num(r.cartAddData?.totalCartAddCount), cartAddsAsin: num(r.cartAddData?.asinCartAddCount),
    purchasesTotal: num(r.purchaseData?.totalPurchaseCount), purchasesAsin: num(r.purchaseData?.asinPurchaseCount),
    purchasePriceTotal: optional(r.purchaseData?.totalMedianPurchasePrice), purchasePriceAsin: optional(r.purchaseData?.asinMedianPurchasePrice),
  })).filter(r => r.asin && r.query);
}

function parseMerchantListingsReport(text) {
  const lines = String(text || "").split(/\r?\n/).filter(l => l.trim() !== "");
  if (!lines.length) return { rows: [], partial: false };
  const headers = lines[0].split("\t").map(h => h.trim().toLowerCase());
  const indexOf = (...names) => names.map(n => headers.indexOf(n)).find(i => i >= 0) ?? -1;
  const iAsin = indexOf("asin1", "asin", "asin 1");
  const iSku = indexOf("seller-sku", "sku", "seller sku", "sku vendeur", "sku del vendedor", "sku venditore", "verkäufer-sku", "出品者sku");
  const iTitle = indexOf("item-name", "title", "item name", "artikelbezeichnung", "nom de l'article", "titre du produit", "nombre del producto", "nome dell'articolo", "商品名");
  const iPrice = indexOf("price", "preis", "prix", "precio", "prezzo", "価格");
  const iStatus = indexOf("status", "état", "estado", "stato", "ステータス");
  const iFulfillment = indexOf("fulfillment-channel", "fulfillment channel", "versand durch", "expédition par", "gestionado por", "gestito da", "フルフィルメント・チャンネル");
  if (iAsin < 0 || iSku < 0) throw invalidListingsError("Merchant listings report is missing required ASIN or SKU column.");
  if (lines.length < 2) return { rows: [], partial: false };
  const rows = [];
  let dataRows = 0;
  let skipped = 0;
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    if (cols.every(c => !String(c || "").trim())) continue;
    dataRows++;
    const asin = String(cols[iAsin] || "").trim().toUpperCase();
    const sku = String(cols[iSku] || "").trim();
    if (!/^[A-Z0-9]{10}$/.test(asin) || !sku) {
      skipped++;
      continue;
    }
    const title = iTitle >= 0 ? String(cols[iTitle] || "").trim() : "";
    const rawPrice = iPrice >= 0 ? String(cols[iPrice] || "").trim() : "";
    const price = rawPrice !== "" && Number.isFinite(Number(rawPrice)) ? Number(rawPrice) : null;
    const rawStatus = iStatus >= 0 ? String(cols[iStatus] || "").trim() : "";
    const status = rawStatus ? `${rawStatus[0].toUpperCase()}${rawStatus.slice(1).toLowerCase()}` : "";
    const rawChannel = iFulfillment >= 0 ? String(cols[iFulfillment] || "").trim().toUpperCase() : "";
    const fulfillmentChannel = rawChannel.startsWith("AMAZON")
      ? "AMAZON"
      : (rawChannel === "DEFAULT" || rawChannel === "MERCHANT" ? "MERCHANT" : "");
    rows.push({ asin, sku, title, price, status, fulfillmentChannel });
  }
  if (dataRows > 0 && !rows.length) {
    throw invalidListingsError("Merchant listings report contained no valid ASIN/SKU rows.");
  }
  return { rows, partial: skipped > 0 };
}

/** Merchant listings TSV report -> per-SKU catalog rows with listing status and price. */
export function parseMerchantListings(text) {
  return parseMerchantListingsReport(text).rows;
}

/** Normalizes Amazon's report completion/creation timestamp for channel freshness checks. */
export const reportObservedAt = (report, fallbackAt) => {
  const raw = report?.processingEndTime || report?.createdTime;
  const parsed = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallbackAt;
};

/**
 * `sp_products.status_at` in an upsert: a repeat of the stored status moves it forward, a new status
 * takes its own time, and a status the upsert doesn't apply (`kept`, SQL) leaves it alone.
 */
const statusAtOnConflict = kept => `CASE WHEN excluded.status_at = '' THEN sp_products.status_at
  WHEN LOWER(sp_products.status) = LOWER(excluded.status) THEN MAX(sp_products.status_at, excluded.status_at)
  WHEN ${kept} THEN sp_products.status_at
  ELSE excluded.status_at END`;
/** A pricing read never replaces a status a listings report gave. */
const REPORT_STATUS_KEPT = "sp_products.status <> '' AND sp_products.status_source NOT IN ('pricing', 'report_inferred')";

export async function storeMerchantListings(db, { profileId, text, at, channelAt = at, reportId = null }) {
  if (!String(text || "").trim()) throw invalidListingsError("Merchant listings report is empty.");
  const { rows, partial } = parseMerchantListingsReport(text);
  const seen = new Set(rows.map(r => `${r.asin}\t${r.sku}`));
  const tx = await db.transaction("write");
  try {
    const stmts = [];
    let reqOrderAt = at;
    let reqOrderSeq = 0;
    if (reportId) {
      const reqRes = await tx.execute({
        sql: "SELECT rowid AS request_seq, requested_at, status FROM sp_report_requests WHERE report_id = ?",
        args: [reportId],
      });
      const reqRow = reqRes.rows[0];
      if (!reqRow || !["IN_QUEUE", "IN_PROGRESS"].includes(String(reqRow.status))) {
        await tx.rollback().catch(() => {});
        return null;
      }
      reqOrderAt = String(reqRow.requested_at || "");
      reqOrderSeq = Number(reqRow.request_seq || 0);
      const lastOrderRes = await tx.execute({
        sql: "SELECT requested_at, request_seq FROM sp_listings_order WHERE profile_id = ?",
        args: [profileId],
      });
      const lastOrder = lastOrderRes.rows[0] || null;
      let isOlder = false;
      if (lastOrder) {
        const curMs = Date.parse(reqOrderAt);
        const lastMs = Date.parse(String(lastOrder.requested_at || ""));
        const lastSeq = Number(lastOrder.request_seq || 0);
        if (Number.isFinite(curMs) && Number.isFinite(lastMs)) {
          isOlder = curMs < lastMs || (curMs === lastMs && reqOrderSeq < lastSeq);
        } else if (reqOrderAt === String(lastOrder.requested_at || "") && reqOrderSeq < lastSeq) {
          isOlder = true;
        }
      }
      const claimed = await tx.execute({
        sql: "UPDATE sp_report_requests SET status = 'DONE', error = ?, updated_at = ? WHERE report_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS')",
        args: [isOlder ? "Superseded by newer listings snapshot" : null, at, reportId],
      });
      if (!claimed.rowsAffected) {
        await tx.rollback().catch(() => {});
        return null;
      }
      if (isOlder) {
        await tx.commit();
        return null;
      }
    } else if (!partial) {
      const lastOrderRes = await tx.execute({
        sql: "SELECT requested_at FROM sp_listings_order WHERE profile_id = ?",
        args: [profileId],
      });
      const lastOrder = lastOrderRes.rows[0] || null;
      if (lastOrder) {
        const curMs = Date.parse(at);
        const lastMs = Date.parse(String(lastOrder.requested_at || ""));
        if (Number.isFinite(curMs) && Number.isFinite(lastMs) && curMs < lastMs) {
          await tx.rollback().catch(() => {});
          return null;
        }
      }
    }
    if (!partial) {
      const activeRows = await tx.execute({
        sql: "SELECT asin, sku FROM sp_products WHERE profile_id = ? AND LOWER(status) = 'active'",
        args: [profileId],
      });
      for (const r of activeRows.rows) {
        const asin = String(r.asin || "").trim().toUpperCase();
        const sku = String(r.sku || "").trim();
        if (!seen.has(`${asin}\t${sku}`)) {
          // Absent from a complete report: inactive, unless its status was seen after this report was made.
          stmts.push({
            sql: `UPDATE sp_products SET status = 'Inactive', status_source = 'report_inferred', status_at = ?, updated_at = ?
                  WHERE profile_id = ? AND asin = ? AND sku = ? AND (status_at = '' OR status_at <= ?)`,
            args: [channelAt, at, profileId, asin, r.sku, channelAt],
          });
        }
      }
    }
    for (const r of rows) {
      stmts.push({
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_source, status_at, fulfillment_channel, channel_updated_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin, sku) DO UPDATE SET
                title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE sp_products.title END,
                price = COALESCE(excluded.price, sp_products.price),
                status = CASE WHEN excluded.status <> '' THEN excluded.status ELSE sp_products.status END,
                status_source = CASE WHEN excluded.status <> '' THEN excluded.status_source ELSE sp_products.status_source END,
                status_at = ${statusAtOnConflict("0")},
                fulfillment_channel = CASE WHEN excluded.fulfillment_channel <> '' AND (sp_products.channel_updated_at = '' OR excluded.channel_updated_at >= sp_products.channel_updated_at) THEN excluded.fulfillment_channel ELSE sp_products.fulfillment_channel END,
                channel_updated_at = CASE WHEN excluded.fulfillment_channel <> '' AND (sp_products.channel_updated_at = '' OR excluded.channel_updated_at >= sp_products.channel_updated_at) THEN excluded.channel_updated_at ELSE sp_products.channel_updated_at END,
                updated_at = excluded.updated_at`,
        args: [profileId, r.asin, r.sku, r.title, r.price, r.status, r.status ? "report" : "", r.status ? channelAt : "", r.fulfillmentChannel || "", r.fulfillmentChannel ? channelAt : "", at],
      });
    }
    // A partial report's rows are applied too, so it also moves the order mark: an older report
    // that finishes later must not put back what it replaced.
    if (reportId && Number.isFinite(Date.parse(reqOrderAt))) {
      stmts.push({
        sql: "INSERT OR REPLACE INTO sp_listings_order (profile_id, report_id, requested_at, request_seq, applied_at) VALUES (?, ?, ?, ?, ?)",
        args: [profileId, reportId, reqOrderAt, reqOrderSeq, at],
      });
    }
    stmts.push(markSynced(profileId, MERCHANT_LISTINGS, "SNAPSHOT", "", "", rows.length ? "done" : "empty", at));
    await tx.batch(stmts);
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
  return rows.length;
}

/** Atomically claims an open report request as FATAL and records period failure in one transaction. */
export async function failReportRequest(db, { profileId, syncedReportType, period, startDate, endDate, reportId, at, error }) {
  const tx = await db.transaction("write");
  try {
    const claimed = await tx.execute({
      sql: "UPDATE sp_report_requests SET status = 'FATAL', error = ?, updated_at = ? WHERE report_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS')",
      args: [error, at, reportId],
    });
    if (claimed.rowsAffected) {
      await tx.execute(markSynced(profileId, syncedReportType, period, startDate, endDate, "failed", at, error));
    }
    await tx.commit();
    return Boolean(claimed.rowsAffected);
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
}

/** Atomically claims a pending listings request as FATAL so concurrent collectors count one failure. */
export async function failMerchantListingsReport(db, { profileId, reportId, at, error }) {
  return failReportRequest(db, {
    profileId,
    syncedReportType: MERCHANT_LISTINGS,
    period: "SNAPSHOT",
    startDate: "",
    endDate: "",
    reportId,
    at,
    error,
  });
}

/** Records a listings snapshot failure while keeping any cached snapshot intact. */
export async function recordListingsFailure(db, { profileId, at, error }) {
  return db.execute(markSynced(profileId, MERCHANT_LISTINGS, "SNAPSHOT", "", "", "failed", at, error));
}

/** Imports a listings report; keeps valid documents retryable if local persistence fails before expiry. */
export async function importMerchantListings(db, { profileId, text, at, channelAt = at, reportId, expired = false }) {
  try {
    return await storeMerchantListings(db, { profileId, text, at, channelAt, reportId });
  } catch (err) {
    if (err?.invalidListingsDocument || expired) {
      err.recordedFailure = await failMerchantListingsReport(db, { profileId, reportId, at, error: err.message }).catch(() => false);
    } else {
      err.recordedFailure = false;
    }
    throw err;
  }
}

/** Counts recent CANCELLED listings requests since the last stored snapshot, along with the latest timestamp. */
async function recentListingsCancelState(db, { profileId, since = "", nowMs }) {
  const cutoff = new Date(nowMs - GIVE_UP_MS).toISOString();
  const after = since && String(since) > cutoff ? String(since) : cutoff;
  const { rows } = await db.execute({
    sql: `SELECT COUNT(*) AS n, MAX(updated_at) AS latest FROM sp_report_requests
          WHERE profile_id = ? AND report_type = ? AND status = 'CANCELLED' AND updated_at > ?`,
    args: [profileId, MERCHANT_LISTINGS, after],
  });
  return { count: Number(rows[0]?.n || 0), latest: rows[0]?.latest ? String(rows[0].latest) : "" };
}

/** Claims a CANCELLED listings request and enters failure cooldown atomically on repeat cancellations. */
export async function recordListingsCancelled(db, { profileId, reportId, at, nowMs }) {
  const tx = await db.transaction("write");
  try {
    const claimed = await tx.execute({
      sql: "UPDATE sp_report_requests SET status = 'CANCELLED', updated_at = ? WHERE report_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS')",
      args: [at, reportId],
    });
    if (!claimed.rowsAffected) {
      await tx.rollback().catch(() => {});
      return false;
    }
    const { rows } = await tx.execute({
      sql: "SELECT synced_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = 'SNAPSHOT' AND start_date = ''",
      args: [profileId, MERCHANT_LISTINGS],
    });
    const since = rows[0]?.synced_at || "";
    const cutoff = new Date(nowMs - GIVE_UP_MS).toISOString();
    const after = since && String(since) > cutoff ? String(since) : cutoff;
    const prior = await tx.execute({
      sql: `SELECT COUNT(*) AS n FROM sp_report_requests
            WHERE profile_id = ? AND report_type = ? AND status = 'CANCELLED' AND report_id <> ? AND updated_at > ?`,
      args: [profileId, MERCHANT_LISTINGS, reportId, after],
    });
    if (Number(prior.rows[0]?.n || 0) >= 1) {
      await tx.execute(markSynced(profileId, MERCHANT_LISTINGS, "SNAPSHOT", "", "", "failed", at, "Report repeatedly cancelled by Amazon"));
    }
    await tx.commit();
    return true;
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
}

/** An error's HTTP status: the client's `httpStatus`, else the "HTTP nnn" in its message, else null. */
const httpStatusOf = err => {
  if (typeof err?.httpStatus === "number") return err.httpStatus;
  const m = /\bHTTP (\d{3})\b/.exec(String(err?.message || ""));
  return m ? Number(m[1]) : null;
};
const isThrottled = err => httpStatusOf(err) === 429;

const isDefiniteReportRejection = err => {
  const status = httpStatusOf(err);
  return status != null && status >= 400 && status < 502;
};

/** Atomically reserves a report request slot when no matching open request or cooldown blocks it. */
export async function reserveReportRequest(db, { placeholder, profileId, reportType, period, start, end, optionsJson, nowMs, at, blockUnreconciled = false }) {
  const reserveCutoff = new Date(nowMs - (blockUnreconciled ? GIVE_UP_MS : RESERVE_MS)).toISOString();
  const staleCutoff = new Date(nowMs - STALE_MS).toISOString();
  const retryCutoff = new Date(nowMs - RETRY_AFTER_MS).toISOString();
  const giveUpCutoff = new Date(nowMs - GIVE_UP_MS).toISOString();
  const res = await db.execute({
    sql: `INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, 'REQUESTING', ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM sp_report_requests
            WHERE profile_id = ? AND report_type = ? AND period = ? AND start_date = ? AND (report_type <> ? OR options = ?)
              AND (status IN ('IN_QUEUE', 'IN_PROGRESS') OR (status = 'REQUESTING' AND requested_at > ?))
          )
          AND (? <> ? OR NOT EXISTS (
            SELECT 1 FROM sp_synced_periods
            WHERE profile_id = ? AND report_type = ? AND period = 'SNAPSHOT' AND start_date = ''
              AND (
                (status = 'failed' AND COALESCE(failed_at, synced_at) > CASE WHEN attempts >= ? THEN ? ELSE ? END)
                OR (status <> 'failed' AND attempts > 0 AND failed_at IS NOT NULL AND failed_at > CASE WHEN attempts >= ? THEN ? ELSE ? END)
                OR (status <> 'failed' AND (attempts = 0 OR failed_at IS NULL) AND synced_at > ?)
              )
          ))`,
    args: [
      placeholder, profileId, reportType, period, start, end, optionsJson, at, at,
      profileId, reportType, period, start, SQP, optionsJson, reserveCutoff,
      reportType, MERCHANT_LISTINGS, profileId, MERCHANT_LISTINGS,
      MAX_ATTEMPTS, giveUpCutoff, retryCutoff,
      MAX_ATTEMPTS, giveUpCutoff, retryCutoff,
      staleCutoff,
    ],
  });
  return Boolean(res.rowsAffected);
}

/** Requests a report and promotes the reservation; keeps unknown outcomes for reconciliation and atomically records cooldowns on definite rejections. */
export async function createAndRecordReport(db, { sp, placeholder, profileId, reportType, period, start, end, optionsJson, createArgs, at }) {
  let reportId;
  try {
    reportId = await sp.createReport(createArgs);
  } catch (err) {
    if (isDefiniteReportRejection(err)) {
      const stmts = [{ sql: "DELETE FROM sp_report_requests WHERE report_id = ?", args: [placeholder] }];
      if (reportType === MERCHANT_LISTINGS && !isThrottled(err)) {
        stmts.push(markSynced(profileId, MERCHANT_LISTINGS, "SNAPSHOT", "", "", "failed", at, err.message));
      }
      await db.batch(stmts, "write").catch(() => {});
    } else {
      err.unknownSubmissionOutcome = true;
    }
    throw err;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const updated = await db.execute({
        sql: "UPDATE sp_report_requests SET report_id = ?, status = 'IN_QUEUE', updated_at = ? WHERE report_id = ?",
        args: [reportId, at, placeholder],
      });
      if (!updated.rowsAffected) {
        await db.execute({
          sql: `INSERT OR IGNORE INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'IN_QUEUE', ?, ?)`,
          args: [reportId, profileId, reportType, period, start, end, optionsJson, at, at],
        });
      }
      return reportId;
    } catch (err) {
      if (attempt === 1) {
        err.acceptedReportId = reportId;
        throw err;
      }
    }
  }
  return reportId;
}

/** Reconciles leftover REQUESTING placeholders against Amazon after a complete report search; retires expired orphan reservations. */
export async function reconcileRequestingReports(db, sp, { profileId, reportType = null, at, nowMs = Date.parse(at), timeUp = () => false }) {
  if (typeof sp?.request !== "function") return { recovered: 0, complete: true };
  const sql = reportType
    ? "SELECT report_id, report_type, period, start_date, end_date, options, requested_at FROM sp_report_requests WHERE profile_id = ? AND report_type = ? AND status = 'REQUESTING' ORDER BY requested_at ASC"
    : "SELECT report_id, report_type, period, start_date, end_date, options, requested_at FROM sp_report_requests WHERE profile_id = ? AND status = 'REQUESTING' ORDER BY requested_at ASC";
  const { rows: placeholders } = await db.execute({ sql, args: reportType ? [profileId, reportType] : [profileId] });
  if (!placeholders.length) return { recovered: 0, complete: true };
  const types = [...new Set(placeholders.map(r => r.report_type).filter(Boolean))];
  const earliestMs = Math.min(...placeholders.map(r => Date.parse(r.requested_at)).filter(Number.isFinite));
  if (!types.length || !Number.isFinite(earliestMs)) return { recovered: 0, complete: true };
  const amazonReports = [];
  let nextToken = null;
  let searchComplete = true;
  do {
    if (timeUp()) { searchComplete = false; break; }
    let res;
    try {
      res = await sp.request("GET", "/reports/2021-06-30/reports", {
        query: nextToken
          ? { nextToken }
          : {
              reportTypes: types.join(","),
              processingStatuses: "IN_QUEUE,IN_PROGRESS,DONE",
              createdSince: new Date(earliestMs - 60_000).toISOString(),
              ...(sp.marketplaceId ? { marketplaceIds: sp.marketplaceId } : {}),
            },
      });
    } catch {
      searchComplete = false;
      break;
    }
    if (res?.status !== 200) { searchComplete = false; break; }
    if (Array.isArray(res.data?.reports)) amazonReports.push(...res.data.reports);
    nextToken = res.data?.nextToken || null;
  } while (nextToken);
  if (!searchComplete || nextToken) return { recovered: 0, complete: false };
  const existing = await db.execute({
    sql: "SELECT report_id FROM sp_report_requests WHERE profile_id = ? AND status <> 'REQUESTING'",
    args: [profileId],
  });
  const knownIds = new Set(existing.rows.map(r => String(r.report_id)));
  const groups = new Map();
  for (const p of placeholders) {
    const k = `${p.report_type}\0${p.period}\0${p.start_date}\0${p.end_date}\0${p.report_type === SQP ? p.options : ""}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ ...p, reqMs: Date.parse(p.requested_at) });
  }
  let recovered = 0;
  // A reservation that matches several reports, or an SQP report Amazon listed without its options
  // (so its ASIN chunk can't be told), stays unresolved; it keeps blocking for up to GIVE_UP_MS.
  let unresolved = false;
  for (const group of groups.values()) {
    group.sort((a, b) => (Number.isFinite(a.reqMs) ? a.reqMs : 0) - (Number.isFinite(b.reqMs) ? b.reqMs : 0));
    let prevUpper = -Infinity;
    for (let i = 0; i < group.length; i++) {
      const req = group[i];
      if (!Number.isFinite(req.reqMs)) continue;
      const next = group[i + 1];
      const nextValidMs = next && Number.isFinite(next.reqMs) ? next.reqMs : null;
      const lower = Math.max(req.reqMs - 60_000, Number.isFinite(prevUpper) ? prevUpper + 1 : -Infinity);
      const upper = nextValidMs != null ? Math.min(req.reqMs + RESERVE_MS, nextValidMs - 1) : req.reqMs + RESERVE_MS;
      prevUpper = upper;
      if (lower > upper) continue;
      const reqMeta = JSON.parse(req.options || "{}");
      const reqAsins = Array.isArray(reqMeta.asins) ? reqMeta.asins.join(" ") : "";
      let unverified = 0;
      const candidates = amazonReports.filter(r => {
        const id = String(r?.reportId || "");
        if (!id || knownIds.has(id) || r.reportType !== req.report_type) return false;
        if (sp.marketplaceId && (!Array.isArray(r.marketplaceIds) || !r.marketplaceIds.includes(sp.marketplaceId))) return false;
        const createdMs = Date.parse(r.createdTime || "");
        if (group.length > 1 && !Number.isFinite(createdMs)) return false;
        if (Number.isFinite(createdMs) && (createdMs < lower || createdMs > upper)) return false;
        if (req.period !== "SNAPSHOT") {
          if (!String(r.dataStartTime || "").startsWith(req.start_date) || !String(r.dataEndTime || "").startsWith(req.end_date)) return false;
        }
        if (req.report_type === SQP) {
          const candAsin = typeof r.reportOptions?.asin === "string" ? r.reportOptions.asin.trim() : "";
          if (!candAsin) {
            unverified++;
            return false;
          }
          if (!reqAsins || candAsin !== reqAsins) return false;
        }
        return true;
      });
      const ageMs = Number.isFinite(nowMs) ? nowMs - req.reqMs : 0;
      if (candidates.length === 1 && !unverified) {
        const match = candidates[0];
        const nextId = String(match.reportId);
        const nextStatus = match.processingStatus === "IN_PROGRESS" ? "IN_PROGRESS" : "IN_QUEUE";
        const upd = await db.execute({
          sql: "UPDATE sp_report_requests SET report_id = ?, status = ?, updated_at = ? WHERE report_id = ? AND status = 'REQUESTING'",
          args: [nextId, nextStatus, at, req.report_id],
        });
        if (upd.rowsAffected) {
          knownIds.add(nextId);
          recovered++;
        }
      } else if (!candidates.length && !unverified) {
        if (ageMs > RESERVE_MS) {
          await db.execute({
            sql: "DELETE FROM sp_report_requests WHERE report_id = ? AND status = 'REQUESTING'",
            args: [req.report_id],
          });
        }
      } else if (ageMs > GIVE_UP_MS) {
        await db.execute({
          sql: "DELETE FROM sp_report_requests WHERE report_id = ? AND status = 'REQUESTING'",
          args: [req.report_id],
        });
      } else {
        unresolved = true;
      }
    }
  }
  return { recovered, complete: !unresolved };
}

/** Shared retry and staleness eligibility for `MERCHANT_LISTINGS` snapshots. */
export function isListingsDue(ls, nowMs) {
  if (!ls) return true;
  const failedAt = Date.parse(ls.failed_at || ls.synced_at);
  if (ls.status === "failed") {
    const cooldown = Number(ls.attempts) >= MAX_ATTEMPTS ? GIVE_UP_MS : RETRY_AFTER_MS;
    return Number.isFinite(failedAt) && nowMs - failedAt > cooldown;
  }
  if (Number(ls.attempts) > 0 && ls.failed_at) {
    const cooldown = Number(ls.attempts) < MAX_ATTEMPTS ? RETRY_AFTER_MS : GIVE_UP_MS;
    return Number.isFinite(failedAt) && nowMs - failedAt > cooldown;
  }
  return nowMs - Date.parse(ls.synced_at) > STALE_MS;
}

export { GIVE_UP_MS as LISTINGS_GIVE_UP_MS };
// refresh of a period already stored keeps it stored (its rows are still there, so coverage stays
// true to them) and counts the failure, so planning asks for it again under the retry policy.
const markSynced = (profileId, reportType, period, start, end, status, at, error = null) => {
  const keep = "(excluded.status = 'failed' AND sp_synced_periods.status IN ('done', 'empty'))";
  return {
    sql: `INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, error, attempts, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (profile_id, report_type, period, start_date) DO UPDATE SET
          end_date = CASE WHEN ${keep} THEN sp_synced_periods.end_date ELSE excluded.end_date END,
          status = CASE WHEN ${keep} THEN sp_synced_periods.status ELSE excluded.status END,
          synced_at = CASE WHEN ${keep} THEN sp_synced_periods.synced_at ELSE excluded.synced_at END,
          error = excluded.error,
          failed_at = CASE WHEN excluded.status = 'failed' THEN excluded.synced_at ELSE NULL END,
          attempts = CASE WHEN excluded.status = 'failed' THEN sp_synced_periods.attempts + 1 ELSE 0 END`,
    args: [profileId, reportType, period, start, end, status, at, error, status === "failed" ? 1 : 0, status === "failed" ? at : null],
  };
};

/**
 * Stored periods that count as synced: reports stored (done or empty), and failed ones that are
 * either waiting RETRY_AFTER_MS before another try or have failed MAX_ATTEMPTS times (given up).
 */
export async function syncedPeriods(db, profileId, now) {
  const { rows } = await db.execute({
    sql: `SELECT report_type, period, start_date, end_date, status, synced_at, attempts, failed_at FROM sp_synced_periods WHERE profile_id = ?
          AND (status IN ('done', 'empty') OR (status = 'failed' AND (attempts >= ? OR synced_at > ?)))`,
    args: [profileId, MAX_ATTEMPTS, new Date(now - RETRY_AFTER_MS).toISOString()],
  });
  return rows;
}

/**
 * Writes a report's statements. With `reportId`, in one transaction that also closes that open request
 * as DONE: the request leaves the pending list only once the period is stored, so no overlapping run
 * sees it neither pending nor synced and requests it again. False when the request was no longer open
 * (another run failed or stored it), and nothing is written.
 */
async function writeReport(db, stmts, { reportId = null, at }) {
  if (!reportId) {
    await db.batch(stmts, "write");
    return true;
  }
  const tx = await db.transaction("write");
  try {
    const claimed = await tx.execute({
      sql: "UPDATE sp_report_requests SET status = 'DONE', error = NULL, updated_at = ? WHERE report_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS')",
      args: [at, reportId],
    });
    if (!claimed.rowsAffected) {
      await tx.rollback();
      return false;
    }
    await tx.batch(stmts);
    await tx.commit();
    return true;
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
}

/** Stores a Sales and Traffic report; null when `reportId` was given and is no longer open. */
export async function storeSalesTraffic(db, { profileId, period, start, end, text, at, reportId = null }) {
  const { rows, totals, hasDates } = parseSalesTraffic(text);
  const stmts = [
    { sql: "DELETE FROM sp_sales_traffic WHERE profile_id = ? AND period = ? AND start_date = ?", args: [profileId, period, start] },
    { sql: "DELETE FROM sp_sales_traffic_totals WHERE profile_id = ? AND period = ? AND start_date = ?", args: [profileId, period, start] },
  ];
  // The same SKU can appear once per ASIN it sold under; their numbers are summed.
  const merged = new Map();
  for (const r of rows) {
    const key = `${r.sku}|${r.asin}`;
    const prev = merged.get(key);
    if (!prev) merged.set(key, { ...r });
    else for (const k of Object.keys(r)) if (typeof r[k] === "number" && k !== "buyBoxPct") prev[k] += r[k];
  }
  for (const r of merged.values()) {
    stmts.push({
      sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, ordered_sales_b2b, units, units_b2b,
              order_items, order_items_b2b, units_refunded, sessions, sessions_b2b, browser_sessions, mobile_sessions, page_views, page_views_b2b,
              browser_page_views, mobile_page_views, buy_box_pct) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, period, start, end, r.sku, r.asin, r.parentAsin, r.orderedSales, r.orderedSalesB2b, r.units, r.unitsB2b, r.orderItems, r.orderItemsB2b,
        r.unitsRefunded, r.sessions, r.sessionsB2b, r.browserSessions, r.mobileSessions, r.pageViews, r.pageViewsB2b, r.browserPageViews, r.mobilePageViews, r.buyBoxPct],
    });
  }
  if (hasDates) {
    stmts.push({
      sql: `INSERT INTO sp_sales_traffic_totals (profile_id, period, start_date, end_date, ordered_sales, units, order_items, units_refunded, sessions, page_views,
              browser_sessions, mobile_sessions, buy_box_pct) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, period, start, end, totals.orderedSales, totals.units, totals.orderItems, totals.unitsRefunded, totals.sessions, totals.pageViews,
        totals.browserSessions, totals.mobileSessions, totals.buyBoxPct],
    });
  }
  stmts.push(markSynced(profileId, SALES_TRAFFIC, period, start, end, hasDates || merged.size ? "done" : "empty", at));
  return (await writeReport(db, stmts, { reportId, at })) ? merged.size : null;
}

/** Stores a Search Query Performance report; null when `reportId` was given and is no longer open. */
export async function storeSqp(db, { profileId, period, start, end, asins, reportType, text, at, reportId = null }) {
  const rows = parseSqp(text);
  const stmts = asins.map(asin => ({ sql: "DELETE FROM sp_sqp WHERE profile_id = ? AND period = ? AND start_date = ? AND asin = ?", args: [profileId, period, start, asin] }));
  for (const r of rows) {
    stmts.push({
      sql: `INSERT OR REPLACE INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_score, query_volume, impressions_total, impressions_asin,
              clicks_total, clicks_asin, click_price_total, click_price_asin, cart_adds_total, cart_adds_asin, purchases_total, purchases_asin,
              purchase_price_total, purchase_price_asin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, period, start, end, r.asin, r.query, r.queryScore, r.queryVolume, r.impressionsTotal, r.impressionsAsin, r.clicksTotal, r.clicksAsin,
        r.clickPriceTotal, r.clickPriceAsin, r.cartAddsTotal, r.cartAddsAsin, r.purchasesTotal, r.purchasesAsin, r.purchasePriceTotal, r.purchasePriceAsin],
    });
  }
  stmts.push(markSynced(profileId, reportType, period, start, end, rows.length ? "done" : "empty", at));
  return (await writeReport(db, stmts, { reportId, at })) ? rows.length : null;
}

/**
 * FBA stock per SKU today (plus AWD when the account uses it). The day's snapshot is written in
 * one go, so a run that reaches `timeUp` between pages stores nothing and the next run starts over.
 */
export async function refreshInventory(db, sp, profileId, date, at, { timeUp = () => false } = {}) {
  const rows = [];
  let nextToken;
  do {
    if (timeUp()) throw new DeadlineReached();
    const res = await sp.request("GET", "/fba/inventory/v1/summaries", { query: {
      details: "true", granularityType: "Marketplace", granularityId: sp.marketplaceId, marketplaceIds: sp.marketplaceId, ...(nextToken ? { nextToken } : {}),
    } });
    if (res.status !== 200) throw new Error(`Inventory list failed: HTTP ${res.status}`);
    rows.push(...(res.data?.payload?.inventorySummaries || []));
    nextToken = res.data?.pagination?.nextToken;
  } while (nextToken);
  const awd = new Map();
  try {
    let token;
    do {
      if (timeUp()) throw new DeadlineReached();
      const res = await sp.request("GET", "/awd/2024-05-09/inventory", { query: { details: "SHOW", ...(token ? { nextToken: token } : {}) } });
      if (res.status !== 200) break;
      for (const item of res.data?.inventory || []) {
        awd.set(String(item.sku), { onHand: num(item.inventoryDetails?.availableDistributableQuantity ?? item.totalOnhandQuantity), inbound: num(item.totalInboundQuantity) });
      }
      token = res.data?.nextToken;
    } while (token);
  } catch (err) {
    if (err instanceof DeadlineReached) throw err;
    // Most accounts don't use AWD; its absence isn't an error.
  }
  const stmts = [
    { sql: "DELETE FROM sp_inventory WHERE profile_id = ? AND date = ?", args: [profileId, date] },
    { sql: "INSERT OR REPLACE INTO sp_inventory_snapshots (profile_id, date, status, synced_at) VALUES (?, ?, ?, ?)", args: [profileId, date, rows.length ? "done" : "empty", at] },
  ];
  for (const r of rows) {
    const d = r.inventoryDetails || {};
    const a = awd.get(String(r.sellerSku)) || { onHand: 0, inbound: 0 };
    stmts.push({
      sql: `INSERT OR REPLACE INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving,
              reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, date, String(r.sellerSku || ""), String(r.asin || ""), String(r.fnSku || ""), String(r.productName || ""), num(d.fulfillableQuantity),
        num(d.inboundWorkingQuantity), num(d.inboundShippedQuantity), num(d.inboundReceivingQuantity), num(d.reservedQuantity?.totalReservedQuantity),
        num(d.reservedQuantity?.fcProcessingQuantity) + num(d.reservedQuantity?.pendingTransshipmentQuantity), num(d.researchingQuantity?.totalResearchingQuantity),
        num(d.unfulfillableQuantity?.totalUnfulfillableQuantity), a.onHand, a.inbound, num(r.totalQuantity), at],
    });
  }
  await db.batch(stmts, "write");
  return rows.length;
}

/**
 * The ASINs among `asins` that today's catalog snapshot hasn't covered yet. Stored ones are covered;
 * a failed one is tried again on the next run, unless Amazon's catalog doesn't have it (HTTP 404),
 * which won't change within the day.
 */
export async function catalogRemaining(db, profileId, date, asins) {
  const { rows } = await db.execute({ sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND (status = 'done' OR (status = 'failed' AND error LIKE '%HTTP 404%'))", args: [profileId, date] });
  const done = new Set(rows.map(r => String(r.asin)));
  return asins.filter(a => !done.has(a));
}

/**
 * Catalog details, Best Seller Rank, the offer price and Amazon's fee estimate at it, per ASIN.
 * Each ASIN is stored as soon as it's read, with a mark in sp_catalog_snapshots, so a run that
 * reaches `timeUp` (or is throttled) keeps what it did and the next run carries on from there.
 * Returns the errors and whether every ASIN was covered.
 */
export async function refreshCatalog(db, sp, profileId, date, asins, at, { timeUp = () => false } = {}) {
  const errors = [];
  await db.execute({ sql: "DELETE FROM sp_catalog_snapshots WHERE profile_id = ? AND date < ?", args: [profileId, addDays(date, -7)] });
  for (const asin of asins) {
    if (timeUp()) return { errors, complete: false };
    const stmts = [{ sql: "DELETE FROM sp_bsr WHERE profile_id = ? AND date = ? AND asin = ?", args: [profileId, date, asin] }];
    try {
      const item = await sp.request("GET", `/catalog/2022-04-01/items/${asin}`, { query: { marketplaceIds: sp.marketplaceId, includedData: "summaries,salesRanks,relationships,attributes" } });
      if (item.status !== 200) throw new Error(`catalog HTTP ${item.status}`);
      const summary = (item.data.summaries || [])[0] || {};
      const parent = (item.data.relationships || []).flatMap(r => r.relationships || []).find(r => r.parentAsins?.length)?.parentAsins?.[0] || "";
      for (const ranks of item.data.salesRanks || []) {
        for (const r of ranks.classificationRanks || []) stmts.push({ sql: "INSERT OR REPLACE INTO sp_bsr VALUES (?, ?, ?, 'classification', ?, ?, ?)", args: [profileId, date, asin, String(r.classificationId), String(r.title || ""), num(r.rank)] });
        for (const r of ranks.displayGroupRanks || []) stmts.push({ sql: "INSERT OR REPLACE INTO sp_bsr VALUES (?, ?, ?, 'display_group', ?, ?, ?)", args: [profileId, date, asin, String(r.websiteDisplayGroup), String(r.title || ""), num(r.rank)] });
      }
      const pricing = await sp.request("GET", "/products/pricing/v0/price", { query: { MarketplaceId: sp.marketplaceId, ItemType: "Asin", Asins: asin } });
      // Throttled or failing on Amazon's side: try this ASIN again later instead of storing it half-read.
      if (pricing.status === 429 || pricing.status >= 500) throw new Error(`pricing HTTP ${pricing.status}`);
      const pricingItem = pricing.status === 200 ? (pricing.data?.payload || [])[0] : null;
      if (pricing.status === 200 && (!pricingItem || (pricingItem.status && pricingItem.status !== "Success"))) {
        throw new Error(`pricing item ${pricingItem?.status || "missing"}`);
      }
      const pricingOk = pricing.status === 200;
      const offers = pricingOk ? (pricingItem.Product?.Offers || []) : [];
      const offer = offers[0];
      const offerChannel = offer?.FulfillmentChannel ? String(offer.FulfillmentChannel).toUpperCase() : "";
      const listPrice = optional(item.data.attributes?.list_price?.[0]?.value);
      const price = optional(offer?.BuyingPrice?.ListingPrice) ?? listPrice;
      // Amazon's fee estimate at an offer's price and channel. Every offer gets one, since any of them
      // can become the listing a product page or economics() picks; offers that share both share it.
      const feeEstimates = new Map();
      const estimateFees = async (atPrice, channel) => {
        const unknown = { referral: null, fba: null, other: null };
        if (!atPrice) return unknown;
        const key = `${atPrice}|${channel}`;
        if (feeEstimates.has(key)) return feeEstimates.get(key);
        const est = await sp.request("POST", `/products/fees/v0/items/${asin}/feesEstimate`, { body: { FeesEstimateRequest: {
          MarketplaceId: sp.marketplaceId, IsAmazonFulfilled: (channel || "AMAZON") === "AMAZON",
          PriceToEstimateFees: { ListingPrice: { CurrencyCode: "USD", Amount: atPrice } }, Identifier: `scale-ppc-${asin}`,
        } } });
        if (est.status === 429 || est.status >= 500) throw new Error(`fees HTTP ${est.status}`);
        const list = est.data?.payload?.FeesEstimateResult?.FeesEstimate?.FeeDetailList || [];
        // A fee Amazon didn't list, or listed without a usable amount, is unknown (null), not zero.
        const fee = type => {
          const parts = list.filter(f => f.FeeType === type).map(f => optional(f.FinalFee));
          return parts.length && parts.every(v => v != null) ? parts.reduce((s, v) => s + v, 0) : null;
        };
        const total = optional(est.data?.payload?.FeesEstimateResult?.FeesEstimate?.TotalFeesEstimate);
        // A merchant-fulfilled offer has no FBA fee: zero, known.
        const merchant = channel === "MERCHANT";
        const referral = fee("ReferralFee"), fba = fee("FBAFees") ?? (merchant ? 0 : null);
        const out = list.length ? { referral, fba, other: total == null ? null : Math.max(0, total - (referral || 0) - (fba || 0)) } : unknown;
        feeEstimates.set(key, out);
        return out;
      };
      const fees = await estimateFees(price, offerChannel);
      const pkg = item.data.attributes?.item_package_dimensions?.[0] || null;
      const weight = item.data.attributes?.item_package_weight?.[0] || null;
      const offerStatus = pricingOk ? (offer ? "Active" : "Inactive") : "";
      const offerSku = String(offer?.SellerSKU || "");
      const feesChannel = (fees.referral != null || fees.fba != null) ? (offerChannel || "AMAZON") : "";
      stmts.push({
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, brand, category, price, currency, referral_fee, fba_fee, other_fees, fees_price, package, status, status_source, status_at, fulfillment_channel, channel_updated_at, fees_channel, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin, sku) DO UPDATE SET parent_asin = excluded.parent_asin, title = excluded.title, brand = excluded.brand,
              category = excluded.category, price = excluded.price, referral_fee = excluded.referral_fee, fba_fee = excluded.fba_fee,
              other_fees = excluded.other_fees, fees_price = excluded.fees_price, package = excluded.package,
              status = CASE WHEN sp_products.status <> '' AND sp_products.status_source NOT IN ('pricing', 'report_inferred') THEN sp_products.status ELSE CASE WHEN excluded.status <> '' THEN excluded.status ELSE sp_products.status END END,
              status_source = CASE WHEN sp_products.status <> '' AND sp_products.status_source NOT IN ('pricing', 'report_inferred') THEN sp_products.status_source WHEN excluded.status <> '' THEN excluded.status_source ELSE sp_products.status_source END,
              status_at = ${statusAtOnConflict(REPORT_STATUS_KEPT)},
              fulfillment_channel = CASE WHEN excluded.fulfillment_channel <> '' AND (sp_products.channel_updated_at = '' OR excluded.channel_updated_at >= sp_products.channel_updated_at) THEN excluded.fulfillment_channel ELSE sp_products.fulfillment_channel END,
              channel_updated_at = CASE WHEN excluded.fulfillment_channel <> '' AND (sp_products.channel_updated_at = '' OR excluded.channel_updated_at >= sp_products.channel_updated_at) THEN excluded.channel_updated_at ELSE sp_products.channel_updated_at END,
              fees_channel = CASE WHEN excluded.fees_channel <> '' THEN excluded.fees_channel ELSE sp_products.fees_channel END,
              updated_at = excluded.updated_at`,
        args: [profileId, asin, offerSku, parent, String(summary.itemName || ""), String(summary.brand || ""),
          String(summary.browseClassification?.displayName || ""), price, fees.referral, fees.fba, fees.other, price,
          pkg || weight ? JSON.stringify({ dimensions: pkg, weight }) : null, offerStatus, offerStatus ? "pricing" : "", offerStatus ? at : "", offerChannel, offerChannel ? at : "", feesChannel, at],
      });
      const extraOffers = new Map();
      for (const o of offers.slice(1)) {
        const sku = String(o?.SellerSKU || "").trim();
        if (!sku || sku === offerSku || extraOffers.has(sku)) continue;
        extraOffers.set(sku, o);
      }
      for (const [sku, o] of extraOffers) {
        const oPrice = optional(o?.BuyingPrice?.ListingPrice);
        const oChannel = o?.FulfillmentChannel ? String(o.FulfillmentChannel).toUpperCase() : "";
        const oFees = await estimateFees(oPrice, oChannel);
        const oFeesChannel = (oFees.referral != null || oFees.fba != null) ? (oChannel || "AMAZON") : "";
        stmts.push({
          sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, brand, category, price, currency, referral_fee, fba_fee, other_fees, fees_price, package, status, status_source, status_at, fulfillment_channel, channel_updated_at, fees_channel, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, 'Active', 'pricing', ?, ?, ?, ?, ?)
                ON CONFLICT (profile_id, asin, sku) DO UPDATE SET
                  parent_asin = COALESCE(NULLIF(excluded.parent_asin, ''), sp_products.parent_asin),
                  title = COALESCE(NULLIF(excluded.title, ''), sp_products.title),
                  brand = COALESCE(NULLIF(excluded.brand, ''), sp_products.brand),
                  category = COALESCE(NULLIF(excluded.category, ''), sp_products.category),
                  price = COALESCE(excluded.price, sp_products.price),
                  referral_fee = CASE WHEN excluded.fees_price IS NOT NULL THEN excluded.referral_fee ELSE sp_products.referral_fee END,
                  fba_fee = CASE WHEN excluded.fees_price IS NOT NULL THEN excluded.fba_fee ELSE sp_products.fba_fee END,
                  other_fees = CASE WHEN excluded.fees_price IS NOT NULL THEN excluded.other_fees ELSE sp_products.other_fees END,
                  fees_price = COALESCE(excluded.fees_price, sp_products.fees_price),
                  fees_channel = CASE WHEN excluded.fees_channel <> '' THEN excluded.fees_channel ELSE sp_products.fees_channel END,
                  package = COALESCE(excluded.package, sp_products.package),
                  status = CASE WHEN sp_products.status <> '' AND sp_products.status_source NOT IN ('pricing', 'report_inferred') THEN sp_products.status ELSE 'Active' END,
                  status_source = CASE WHEN sp_products.status <> '' AND sp_products.status_source NOT IN ('pricing', 'report_inferred') THEN sp_products.status_source ELSE 'pricing' END,
                  status_at = ${statusAtOnConflict(REPORT_STATUS_KEPT)},
                  fulfillment_channel = CASE WHEN excluded.fulfillment_channel <> '' AND (sp_products.channel_updated_at = '' OR excluded.channel_updated_at >= sp_products.channel_updated_at) THEN excluded.fulfillment_channel ELSE sp_products.fulfillment_channel END,
                  channel_updated_at = CASE WHEN excluded.fulfillment_channel <> '' AND (sp_products.channel_updated_at = '' OR excluded.channel_updated_at >= sp_products.channel_updated_at) THEN excluded.channel_updated_at ELSE sp_products.channel_updated_at END,
                  updated_at = excluded.updated_at`,
          args: [profileId, asin, sku, parent, String(summary.itemName || ""), String(summary.brand || ""), String(summary.browseClassification?.displayName || ""), oPrice,
            oFees.referral, oFees.fba, oFees.other, oPrice || null, pkg || weight ? JSON.stringify({ dimensions: pkg, weight }) : null, at, oChannel, oChannel ? at : "", oFeesChannel, at],
        });
      }
      if (pricingOk) {
        const activeSkus = [offerSku, ...extraOffers.keys()];
        stmts.push({
          sql: `UPDATE sp_products SET status = 'Inactive', status_at = ?, updated_at = ?
                WHERE profile_id = ? AND asin = ? AND status_source = 'pricing' AND LOWER(status) = 'active'
                  AND sku NOT IN (${activeSkus.map(() => "?").join(", ")})`,
          args: [at, at, profileId, asin, ...activeSkus],
        });
      }
      stmts.push({ sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, ?, ?, 'done', NULL, ?)", args: [profileId, date, asin, at] });
      await db.batch(stmts, "write");
    } catch (err) {
      errors.push(`${asin}: ${err.message}`);
      // Throttled, failing on Amazon's side, or cut off at the time limit: leave this ASIN and the
      // rest unmarked, for the next run.
      if (/HTTP (429|5\d\d)/.test(err.message) || err.name === "AbortError" || err.name === "TimeoutError" || timeUp()) return { errors, complete: false };
      await db.execute({ sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, ?, ?, 'failed', ?, ?)", args: [profileId, date, asin, err.message, at] });
    }
  }
  return { errors, complete: true };
}

/** The ASINs the account sells or advertises, for SQP requests and catalog snapshots. */
export async function knownAsins(db, profileId, adsProfileId = profileId) {
  const { rows } = await db.execute({
    sql: `SELECT asin FROM sp_sales_traffic WHERE profile_id = ? AND asin <> '' AND period = 'DAY' AND start_date >= date('now', '-90 days')
          UNION SELECT asin FROM sp_inventory WHERE profile_id = ? AND asin <> ''
          UNION SELECT asin FROM ads_daily WHERE profile_id = ? AND asin <> ''`,
    args: [profileId, profileId, adsProfileId],
  });
  return rows.map(r => String(r.asin)).filter(a => /^[A-Z0-9]{10}$/.test(a)).sort();
}

/**
 * One sync run: collect finished reports, take today's snapshots, request what is missing (up to
 * `maxRequests`, since Amazon allows about one report request a minute), then wait for reports
 * while `budgetMs` allows. `deadline` (ms since the epoch) is when the caller must have stopped,
 * such as a serverless function's time limit: no step that calls Amazon starts within STEP_MS of
 * it, and `stopped` in the summary says the run ended there. Without one (the local script) only
 * `budgetMs` applies.
 */
export async function syncSellingPartner({ db, sp, profileId, adsProfileId = profileId, timeZone = "America/Los_Angeles", budgetMs = 20_000, maxRequests = 8,
  days = 90, weeks = 13, months = 12, sqpWeeks = 13, sqpMonths = 3, listings = false, deadline = Infinity, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const summary = { requested: 0, stored: 0, empty: 0, failed: 0, pending: 0, errors: [] };
  const timeUp = (reserve = STEP_MS) => now() + reserve >= deadline;
  const stop = () => { summary.stopped = "time_limit"; };
  if (timeUp()) { stop(); return summary; }
  await migrate(db);
  const started = now();
  const iso = () => new Date(now()).toISOString();
  const today = todayIn(timeZone, now());

  const pending = async () => (await db.execute({ sql: "SELECT * FROM sp_report_requests WHERE profile_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS') ORDER BY requested_at", args: [profileId] })).rows;
  const setStatus = (id, status, error = null) => db.execute({
    sql: "UPDATE sp_report_requests SET status = ?, updated_at = ?, error = ? WHERE report_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS')",
    args: [status, iso(), error, id],
  });

  async function collect() {
    for (const req of await pending()) {
      if (timeUp()) { stop(); return; }
      const options = JSON.parse(req.options || "{}");
      const expired = now() - Date.parse(req.requested_at) > GIVE_UP_MS;
      try {
        const report = await sp.getReport(req.report_id);
        const state = report.processingStatus;
        if (state === "DONE" && report.reportDocumentId) {
          let text;
          try {
            text = await sp.getDocument(report.reportDocumentId);
          } catch (err) {
            if (expired) {
              const reason = "Not ready after 24 hours";
              const syncedType = req.report_type === MERCHANT_LISTINGS
                ? MERCHANT_LISTINGS
                : req.report_type === SALES_TRAFFIC ? SALES_TRAFFIC : `${SQP}|${(options.asins || []).join(",")}`;
              if (await failReportRequest(db, {
                profileId,
                syncedReportType: syncedType,
                period: req.period,
                startDate: req.start_date,
                endDate: req.end_date,
                reportId: req.report_id,
                at: iso(),
                error: reason,
              })) summary.failed++;
            }
            throw err;
          }
          if (req.report_type === MERCHANT_LISTINGS) {
            try {
              const stored = await importMerchantListings(db, { profileId, text, at: iso(), channelAt: reportObservedAt(report, iso()), reportId: req.report_id, expired });
              if (stored !== null) {
                if (stored) summary.stored++; else summary.empty++;
              }
            } catch (err) {
              if (err.recordedFailure) summary.failed++;
              throw err;
            }
          } else {
            // Stored together with the request's DONE (see writeReport): null when an overlapping run
            // already closed the request, so nothing was written.
            const stored = req.report_type === SALES_TRAFFIC
              ? await storeSalesTraffic(db, { profileId, period: req.period, start: req.start_date, end: req.end_date, text, at: iso(), reportId: req.report_id })
              : await storeSqp(db, { profileId, period: req.period, start: req.start_date, end: req.end_date, asins: options.asins || [], reportType: `${SQP}|${(options.asins || []).join(",")}`, text, at: iso(), reportId: req.report_id });
            if (stored === null) continue;
            if (stored) summary.stored++; else summary.empty++;
          }
        } else if (state === "CANCELLED") {
          if (req.report_type === MERCHANT_LISTINGS) {
            // Leave the cached snapshot and active catalog untouched on cancellation; repeat cancellations cool down.
            await recordListingsCancelled(db, { profileId, reportId: req.report_id, at: iso(), nowMs: now() });
          } else {
            // Amazon cancels a report that has no data for the period.
            await db.batch([markSynced(profileId, req.report_type === SALES_TRAFFIC ? SALES_TRAFFIC : `${SQP}|${(options.asins || []).join(",")}`, req.period, req.start_date, req.end_date, "empty", iso())], "write");
            await setStatus(req.report_id, "CANCELLED");
            summary.empty++;
          }
        } else if (state === "FATAL" || expired) {
          let reason = state === "FATAL" ? "Amazon could not produce the report" : "Not ready after 24 hours";
          if (report.reportDocumentId) reason = await sp.getDocument(report.reportDocumentId).then(t => JSON.parse(t).errorDetails || reason).catch(() => reason);
          const syncedType = req.report_type === MERCHANT_LISTINGS
            ? MERCHANT_LISTINGS
            : req.report_type === SALES_TRAFFIC ? SALES_TRAFFIC : `${SQP}|${(options.asins || []).join(",")}`;
          if (await failReportRequest(db, {
            profileId,
            syncedReportType: syncedType,
            period: req.period,
            startDate: req.start_date,
            endDate: req.end_date,
            reportId: req.report_id,
            at: iso(),
            error: reason,
          })) summary.failed++;
        } else if (state && state !== req.status) {
          await setStatus(req.report_id, state);
        }
      } catch (err) {
        if (req.report_type === MERCHANT_LISTINGS && expired && /HTTP 404\b/.test(err.message)) {
          if (await failMerchantListingsReport(db, { profileId, reportId: req.report_id, at: iso(), error: "Report not found after 24 hours" }).catch(() => false)) {
            summary.failed++;
          }
        }
        const message = `${req.report_type} ${req.period} ${req.start_date}: ${err.message}`;
        if (!summary.errors.includes(message)) summary.errors.push(message);
        if (isThrottled(err)) return; // Throttled: the rest waits for the next pass.
      }
    }
  }

  let reconcileComplete;
  try {
    ({ complete: reconcileComplete } = await reconcileRequestingReports(db, sp, { profileId, at: iso(), nowMs: now(), timeUp }));
  } catch (err) {
    reconcileComplete = false;
    summary.errors.push(`Reconcile requesting: ${err.message}`);
  }
  await collect();

  // Today's snapshots, once a day. The catalog carries on from where a stopped run left it.
  const inventoryDone = (await db.execute({
    sql: `SELECT 1 FROM sp_inventory_snapshots WHERE profile_id = ? AND date = ?
          UNION ALL SELECT 1 FROM sp_inventory WHERE profile_id = ? AND date = ? LIMIT 1`,
    args: [profileId, today, profileId, today],
  })).rows.length > 0;
  if (!inventoryDone && !timeUp()) {
    try { await refreshInventory(db, sp, profileId, today, iso(), { timeUp }); }
    catch (err) { if (err instanceof DeadlineReached) stop(); else summary.errors.push(`Inventory: ${err.message}`); }
  }
  const coreAsins = await knownAsins(db, profileId, adsProfileId);

  // Plan missing/due reports before catalog enrichment so we can reserve time for due report requests
  // and defer optional enrichment of listings-only ASINs until report requests have been placed.
  const open = await pending();
  const isOpen = (type, period, start) => open.some(r => r.report_type === type && r.period === period && r.start_date === start);
  const syncedRows = await syncedPeriods(db, profileId, now());
  const syncedFor = type => new Map(syncedRows.filter(r => r.report_type === type).map(r => [`${r.period}|${r.start_date}`, r]));
  const wanted = planSalesTraffic({ today, synced: syncedFor(SALES_TRAFFIC), now: now(), days, weeks, months })
    .filter(p => !isOpen(SALES_TRAFFIC, p.period, p.start))
    // Per child ASIN: a per-SKU report counts sessions per offer, which undercounts an ASIN sold under several SKUs.
    .map(p => ({ ...p, type: SALES_TRAFFIC, options: { dateGranularity: p.period, asinGranularity: "CHILD" } }));
  for (const asins of sqpChunks(coreAsins)) {
    const type = `${SQP}|${asins.join(",")}`;
    for (const p of planSqp({ today, synced: syncedFor(type), weeks: sqpWeeks, months: sqpMonths })) {
      if (open.some(r => r.report_type === SQP && r.period === p.period && r.start_date === p.start && JSON.parse(r.options || "{}").asins?.join(",") === asins.join(","))) continue;
      wanted.push({ ...p, type: SQP, options: { reportPeriod: p.period, asin: asins.join(" ") }, asins });
    }
  }
  // Interleave so a long daily backfill doesn't hold back the weekly and SQP reports.
  wanted.sort((a, b) => (a.period === "DAY" ? 1 : 0) - (b.period === "DAY" ? 1 : 0) || (b.start < a.start ? -1 : 1));
  let listingsPriority = true;
  if (listings && !isOpen(MERCHANT_LISTINGS, "SNAPSHOT", "")) {
    // Read directly, not through syncedPeriods(): a failed first snapshot past its wait drops out of
    // that list, and would then look like a first request instead of a retry.
    const { rows: [ls] } = await db.execute({
      sql: "SELECT status, synced_at, attempts, failed_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = 'SNAPSHOT' AND start_date = ''",
      args: [profileId, MERCHANT_LISTINGS],
    });
    if (isListingsDue(ls, now())) {
      const cancels = await recentListingsCancelState(db, { profileId, since: ls?.synced_at || "", nowMs: now() });
      if (Number(ls?.attempts) > 0 || ls?.failed_at || cancels.count > 0) {
        const failedReadyAt = Number(ls?.attempts) > 0 || ls?.failed_at
          ? Date.parse(ls?.failed_at || ls?.synced_at || "") + (Number(ls?.attempts) >= MAX_ATTEMPTS ? GIVE_UP_MS : RETRY_AFTER_MS)
          : NaN;
        const cancelReadyAt = cancels.latest ? Date.parse(cancels.latest) : NaN;
        const eligibleSince = Math.max(Number.isFinite(failedReadyAt) ? failedReadyAt : 0, Number.isFinite(cancelReadyAt) ? cancelReadyAt : 0);
        if (eligibleSince > 0) {
          const { rows: laterRows } = await db.execute({
            sql: `SELECT COUNT(*) AS n FROM sp_report_requests
                  WHERE profile_id = ? AND report_type <> ? AND status <> 'REQUESTING' AND requested_at > ?`,
            args: [profileId, MERCHANT_LISTINGS, new Date(eligibleSince).toISOString()],
          });
          listingsPriority = Number(laterRows[0]?.n || 0) >= 2 || now() - eligibleSince >= STALE_MS;
        } else {
          listingsPriority = false;
        }
      }
      wanted.unshift({ period: "SNAPSHOT", start: "", end: "", type: MERCHANT_LISTINGS, options: MERCHANT_LISTINGS_OPTIONS });
    }
  }
  const snapshot = wanted.filter(w => w.type === MERCHANT_LISTINGS && listingsPriority);
  const deferredSnapshot = wanted.filter(w => w.type === MERCHANT_LISTINGS && !listingsPriority);
  const rest = wanted.filter(w => w.type !== MERCHANT_LISTINGS);
  const recent = rest.filter(w => w.period === "DAY").slice(0, Math.ceil(Math.max(0, maxRequests - snapshot.length) / 2));
  // In priority order; maxRequests caps what is sent, so one a reservation blocks hands its turn on.
  const queue = [...snapshot, ...recent, ...rest.filter(w => !recent.includes(w)), ...deferredSnapshot];
  const toSend = Math.min(queue.length, Math.max(0, maxRequests));

  const reportReserveMs = toSend ? Math.min(STEP_MS, toSend * 1_500) : 0;
  const catalogTimeUp = () => timeUp(STEP_MS + reportReserveMs);
  const coreDue = await catalogRemaining(db, profileId, today, coreAsins);
  let catalogBlocked = false;
  if (coreDue.length && !catalogTimeUp()) {
    try {
      const { errors, complete } = await refreshCatalog(db, sp, profileId, today, coreDue, iso(), { timeUp: catalogTimeUp });
      summary.errors.push(...errors.map(e => `Catalog ${e}`));
      if (!complete && !catalogTimeUp()) catalogBlocked = true;
    } catch (err) {
      summary.errors.push(`Catalog: ${err.message}`);
      catalogBlocked = true;
    }
  }

  let sent = 0;
  for (const w of queue) {
    if (sent >= toSend) break;
    if (timeUp()) { stop(); break; }
    // The request is reserved before it goes to Amazon, so an overlapping run doesn't send the same
    // one; the reservation becomes the request when Amazon gives its id, and is dropped if it fails.
    // One left by a run cut off mid-request expires after RESERVE_MS.
    const options = JSON.stringify({ ...w.options, ...(w.asins ? { asins: w.asins } : {}) });
    const placeholder = `reserved:${randomUUID()}`;
    const reserved = await reserveReportRequest(db, {
      placeholder,
      profileId,
      reportType: w.type,
      period: w.period,
      start: w.start,
      end: w.end,
      optionsJson: options,
      nowMs: now(),
      at: iso(),
      blockUnreconciled: !reconcileComplete,
    });
    if (!reserved) continue;
    sent++;
    try {
      await createAndRecordReport(db, {
        sp,
        placeholder,
        profileId,
        reportType: w.type,
        period: w.period,
        start: w.start,
        end: w.end,
        optionsJson: options,
        createArgs: { reportType: w.type, start: w.start, end: w.end, options: w.options },
        at: iso(),
      });
      summary.requested++;
    } catch (err) {
      summary.errors.push(`${w.type.split("|")[0]} ${w.period} ${w.start}: ${err.message}`);
      if (isThrottled(err)) break;
    }
  }

  if (!catalogBlocked) {
    let catalogAsins = coreAsins;
    if (listings) {
      const spProdRows = await db.execute({ sql: "SELECT asin FROM sp_products WHERE profile_id = ? AND asin <> ''", args: [profileId] });
      catalogAsins = [...new Set([...coreAsins, ...spProdRows.rows.map(r => String(r.asin).trim().toUpperCase()).filter(a => /^[A-Z0-9]{10}$/.test(a))])].sort();
    }
    const catalogDue = await catalogRemaining(db, profileId, today, catalogAsins);
    if (catalogDue.length) {
      if (timeUp()) {
        stop();
      } else {
        try {
          const { errors, complete } = await refreshCatalog(db, sp, profileId, today, catalogDue, iso(), { timeUp });
          summary.errors.push(...errors.map(e => `Catalog ${e}`));
          if (!complete && timeUp()) stop();
        } catch (err) { summary.errors.push(`Catalog: ${err.message}`); }
      }
    }
  }

  while ((await pending()).length && now() - started + 15_000 < budgetMs && !timeUp(15_000 + STEP_MS)) {
    await sleep(15_000);
    await collect();
  }
  summary.pending = (await pending()).length;
  summary.due = Math.max(0, wanted.length - summary.requested);
  return summary;
}
