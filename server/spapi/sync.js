import { randomUUID } from "node:crypto";
import { migrate } from "../db.js";
import { addDays, todayIn } from "../http.js";
import { addMonths, monthEnd, weekStart } from "../mcp/lib/dates.js";

// Stores Selling Partner API data in Turso for the MCP tools: Sales and Traffic per child ASIN (daily,
// weekly and monthly, as Amazon publishes each), Search Query Performance (weekly and monthly),
// and snapshots of FBA stock, catalog details, Best Seller Rank, price and fees. Reports are
// requested once per period and collected by later runs, like the Amazon Ads sync.

export const SALES_TRAFFIC = "GET_SALES_AND_TRAFFIC_REPORT";
export const SQP = "GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT";
const STALE_MS = 30 * 60_000;
const GIVE_UP_MS = 24 * 3600 * 1000;
const FRESH_DAYS = 3; // Orders this recent can still be cancelled or change, so those days refresh hourly.
const SQP_ASIN_CHARS = 200; // Amazon's limit on the space-separated ASIN list of one SQP request.
const MAX_ATTEMPTS = 3; // A period whose report failed is requested again up to this many times in all,
const RETRY_AFTER_MS = 6 * 3600 * 1000; // once this long after each failure.
const STEP_MS = 5_000; // Time kept in hand before starting a step that calls Amazon, under a deadline.
const RESERVE_MS = 10 * 60_000; // How long a reserved report request blocks another run from sending it.

const num = v => Number(v) || 0;
/** An error's HTTP status: the client's `httpStatus`, else the "HTTP nnn" in its message, else null. */
const httpStatusOf = err => {
  if (typeof err?.httpStatus === "number") return err.httpStatus;
  const m = /\bHTTP (\d{3})\b/.exec(String(err?.message || ""));
  return m ? Number(m[1]) : null;
};
const isThrottled = err => httpStatusOf(err) === 429;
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
 * A period is due when never stored, or when it's recent and was stored more than 30 minutes ago.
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

// attempts counts failures in a row (failed_at the last one): a stored report resets both. A failed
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
 * (as `status`, DONE unless given): the request leaves the pending list only together with its
 * period's record, so no overlapping run sees it neither pending nor recorded and requests it again,
 * and a failed write leaves it open for the next pass. False when the request was no longer open
 * (another run closed it), and nothing is written.
 */
// The error a request gets when this app gives up waiting on it (Amazon itself never failed it).
const LOCAL_EXPIRY = "Not ready after 24 hours";

async function writeReport(db, stmts, { reportId = null, at, status = "DONE", error = null }) {
  if (!reportId) {
    await db.batch(stmts, "write");
    return true;
  }
  const tx = await db.transaction("write");
  try {
    // A report that finished (or was cancelled empty) replaces this app's own expiry of its request.
    const claimed = await tx.execute({
      sql: `UPDATE sp_report_requests SET status = ?, error = ?, updated_at = ? WHERE report_id = ?
            AND (status IN ('IN_QUEUE', 'IN_PROGRESS') OR (? IN ('DONE', 'CANCELLED') AND status = 'FATAL' AND error = ?))`,
      args: [status, error, at, reportId, status, LOCAL_EXPIRY],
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
  stmts.push(roiRevisionStmt(profileId, at));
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
  // A run for the same day that started later and already stored its snapshot (even an empty one,
  // which only the snapshot/checkpoint records) keeps it: this run's rows and checkpoint are then dropped.
  const newerRun = `(EXISTS (SELECT 1 FROM product_roi_refresh WHERE profile_id = ? AND kind = 'inventory' AND last_asin = ? AND updated_at > ?)
    OR EXISTS (SELECT 1 FROM sp_inventory WHERE profile_id = ? AND date = ? AND synced_at > ?)
    OR EXISTS (SELECT 1 FROM sp_inventory_snapshots WHERE profile_id = ? AND date = ? AND synced_at > ?))`;
  const newerArgs = [profileId, date, at, profileId, date, at, profileId, date, at];
  const stmts = [{ sql: `DELETE FROM sp_inventory WHERE profile_id = ? AND date = ? AND NOT ${newerRun}`, args: [profileId, date, ...newerArgs] }];
  for (const r of rows) {
    const d = r.inventoryDetails || {};
    const a = awd.get(String(r.sellerSku)) || { onHand: 0, inbound: 0 };
    stmts.push({
      sql: `INSERT OR REPLACE INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving,
              reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT ${newerRun}`,
      args: [profileId, date, String(r.sellerSku || ""), String(r.asin || ""), String(r.fnSku || ""), String(r.productName || ""), num(d.fulfillableQuantity),
        num(d.inboundWorkingQuantity), num(d.inboundShippedQuantity), num(d.inboundReceivingQuantity), num(d.reservedQuantity?.totalReservedQuantity),
        num(d.reservedQuantity?.fcProcessingQuantity) + num(d.reservedQuantity?.pendingTransshipmentQuantity), num(d.researchingQuantity?.totalResearchingQuantity),
        num(d.unfulfillableQuantity?.totalUnfulfillableQuantity), a.onHand, a.inbound, num(r.totalQuantity), at, ...newerArgs],
    });
  }
  stmts.push(roiRevisionStmt(profileId, at));
  // The checkpoint names the newest day stored and when its run started: a run for an earlier day,
  // or one for the same day that started earlier, leaves it when it finishes late.
  stmts.push({
    sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
          VALUES (?, 'inventory', 'done', 0, ?, 0, '', 0, ?)
          ON CONFLICT (profile_id, kind) DO UPDATE SET
            status = 'done',
            last_asin = excluded.last_asin,
            updated_at = excluded.updated_at
          WHERE product_roi_refresh.last_asin < excluded.last_asin
            OR (product_roi_refresh.last_asin = excluded.last_asin AND product_roi_refresh.updated_at <= excluded.updated_at)`,
    args: [profileId, date, at],
  });
  stmts.push({
    sql: `INSERT INTO sp_inventory_snapshots (profile_id, date, row_count, synced_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (profile_id, date) DO UPDATE SET
            row_count = excluded.row_count, synced_at = excluded.synced_at
          WHERE sp_inventory_snapshots.synced_at = ''
             OR julianday(excluded.synced_at) IS NULL
             OR julianday(sp_inventory_snapshots.synced_at) IS NULL
             OR julianday(excluded.synced_at) >= julianday(sp_inventory_snapshots.synced_at)`,
    args: [profileId, date, rows.length, at],
  });
  await db.batch(stmts, "write");
  return rows.length;
}

/**
 * Whether today's inventory refresh has already succeeded (either rows stored or empty snapshot
 * checkpointed), optionally requiring it to be at or after `staleBefore` (an ISO timestamp).
 */
export async function inventorySyncedOn(runner, profileId, date, { staleBefore = "" } = {}) {
  const freshInv = staleBefore
    ? "AND julianday(?) IS NOT NULL AND julianday(synced_at) IS NOT NULL AND julianday(synced_at) >= julianday(?)"
    : "";
  const freshRoi = staleBefore
    ? "AND julianday(?) IS NOT NULL AND julianday(updated_at) IS NOT NULL AND julianday(updated_at) >= julianday(?)"
    : "";
  const freshArgs = staleBefore ? [staleBefore, staleBefore] : [];
  const { rows } = await runner.execute({
    sql: `SELECT 1 FROM sp_inventory WHERE profile_id = ? AND date = ? ${freshInv}
          UNION ALL
          SELECT 1 FROM sp_inventory_snapshots WHERE profile_id = ? AND date = ? ${freshInv}
          UNION ALL
          SELECT 1 FROM product_roi_refresh WHERE profile_id = ? AND kind = 'inventory' AND status = 'done' AND last_asin = ? ${freshRoi}
          LIMIT 1`,
    args: [profileId, date, ...freshArgs, profileId, date, ...freshArgs, profileId, date, ...freshArgs],
  });
  return rows.length > 0;
}

/**
 * The ASINs among `asins` that today's catalog snapshot hasn't covered yet (or, when `staleBefore`
 * is given, whose `'done'` snapshot was stored before `staleBefore`). Stored ones within the window
 * are covered; a failed one is tried again on the next run, unless Amazon's catalog doesn't have
 * it (HTTP 404), which won't change within the day.
 */
export async function catalogRemaining(db, profileId, date, asins, { staleBefore = "" } = {}) {
  const { rows } = await db.execute({
    sql: "SELECT asin, status, synced_at, error FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND (status = 'done' OR (status = 'failed' AND error LIKE '%catalog HTTP 404%'))",
    args: [profileId, date],
  });
  if (!staleBefore) {
    const done = new Set(rows.map(r => String(r.asin)));
    return asins.filter(a => !done.has(a));
  }
  const staleMs = Date.parse(staleBefore);
  const covered = new Set();
  const staleAt = new Map();
  for (const r of rows) {
    const asin = String(r.asin);
    if (r.status !== "done" || String(r.error || "").includes("catalog HTTP 404")) {
      covered.add(asin);
      continue;
    }
    const ts = String(r.synced_at || "");
    const ms = /^\d{4}-/.test(ts) ? Date.parse(ts) : NaN;
    if (Number.isFinite(ms) && Number.isFinite(staleMs) && ms >= staleMs) covered.add(asin);
    else staleAt.set(asin, Number.isFinite(ms) ? ms : -Infinity);
  }
  const missingOrFailed = [];
  const staleDone = [];
  for (const a of asins) {
    if (covered.has(a)) continue;
    if (staleAt.has(a)) staleDone.push(a);
    else missingOrFailed.push(a);
  }
  staleDone.sort((a, b) => staleAt.get(a) - staleAt.get(b));
  return [...missingOrFailed, ...staleDone];
}

/** Compares two ISO-formatted catalog timestamps chronologically so fractional seconds order accurately. */
export function isNewerTimestamp(stored, incoming) {
  const s = String(stored || ""), i = String(incoming || "");
  if (!/^[0-9]{4}-/.test(s) || !/^[0-9]{4}-/.test(i)) return false;
  const msS = Date.parse(s), msI = Date.parse(i);
  if (Number.isFinite(msS) && Number.isFinite(msI)) return msS > msI;
  return s > i;
}

/** Statement incrementing the ROI cache/read revision row monotonically within a caller transaction or batch. */
export function roiRevisionStmt(profileId, at, kind = "refresh") {
  return {
    sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
          VALUES (?, ?, 'idle', 0, '', 0, '', 1, ?)
          ON CONFLICT (profile_id, kind) DO UPDATE SET rev = product_roi_refresh.rev + 1`,
    args: [profileId, kind, at],
  };
}

/**
 * Applies a catalog fetch within a caller's write transaction, enforcing SKU-level freshness on
 * `sp_products` and ASIN/day freshness on rank and `sp_catalog_snapshots` writes separately.
 */
export async function applyCatalogWrite(tx, { profileId, date, at, fetched }) {
  const { asin } = fetched.meta;
  const sku = fetched.meta.sku || "";
  if (fetched.kind === "done") {
    const existingProd = (await tx.execute({
      sql: "SELECT updated_at FROM sp_products WHERE profile_id = ? AND asin = ? AND sku = ?",
      args: [profileId, asin, sku],
    })).rows[0];
    const existingSnap = (await tx.execute({
      sql: "SELECT status, synced_at FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND asin = ?",
      args: [profileId, date, asin],
    })).rows[0];
    const skuFresh = !existingProd || !isNewerTimestamp(existingProd.updated_at, at);
    if (!skuFresh) {
      if (existingSnap?.status === "done" && isNewerTimestamp(existingSnap.synced_at, at)) {
        return { status: "covered", productWritten: false, dayWritten: false };
      }
      return { status: "rejected", productWritten: false, dayWritten: false };
    }
    const dayFresh = !existingSnap || !isNewerTimestamp(existingSnap.synced_at, at);
    if (fetched.productStmt) await tx.execute(fetched.productStmt);
    for (const stmt of fetched.statusStmts || []) await tx.execute(stmt);
    if (dayFresh) {
      for (const stmt of fetched.asinDayStmts) await tx.execute(stmt);
    }
    return { status: "committed", productWritten: true, dayWritten: dayFresh };
  }
  const existingSnap = (await tx.execute({
    sql: "SELECT status, synced_at FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND asin = ?",
    args: [profileId, date, asin],
  })).rows[0];
  const snapDone = existingSnap?.status === "done";
  const snapNewer = existingSnap ? isNewerTimestamp(existingSnap.synced_at, at) : false;
  if (fetched.kind === "retry") {
    return snapDone || snapNewer
      ? { status: "preserved", productWritten: false, dayWritten: false, snapshotDone: snapDone }
      : { status: "deferred", productWritten: false, dayWritten: false };
  }
  if (snapDone || snapNewer) {
    // A newer partial fetch still updates catalog details (guarded per row by catalog_at / updated_at),
    // and a newer catalog 404 marks the ASIN Inactive while keeping today's done/newer snapshot's
    // status and timestamp unchanged (recording the 404 error so hourly runs skip it for the day).
    const productWritten = fetched.kind === "partial" && !snapNewer
      ? await writeCatalogDetails(tx, { profileId, asin, at, catalog: fetched.catalog })
      : false;
    let statusWritten = false;
    if (!snapNewer && fetched.statusStmts?.length) {
      for (const stmt of fetched.statusStmts) {
        const r = await tx.execute(stmt);
        if (r.rowsAffected > 0) statusWritten = true;
      }
    }
    if (snapDone && !snapNewer && statusWritten && String(fetched.meta?.error || "").includes("catalog HTTP 404")) {
      await tx.execute({
        sql: `UPDATE sp_catalog_snapshots SET error = ?
              WHERE profile_id = ? AND date = ? AND asin = ? AND status = 'done'`,
        args: [fetched.meta.error, profileId, date, asin],
      });
    }
    return { status: "preserved", productWritten, statusWritten, dayWritten: false, snapshotDone: snapDone };
  }
  const productWritten = fetched.kind === "partial" ? await writeCatalogDetails(tx, { profileId, asin, at, catalog: fetched.catalog }) : false;
  for (const stmt of fetched.statusStmts || []) await tx.execute(stmt);
  for (const stmt of fetched.asinDayStmts) await tx.execute(stmt);
  return { status: "committed", productWritten, dayWritten: true };
}

/**
 * Catalog details read while the ASIN's offer or fee lookup failed. They go onto its stored offers
 * whose details no later fetch read, keeping each one's price, fee estimates and updated_at, or onto
 * a new row without an offer when none is stored. Returns whether any row changed.
 */
async function writeCatalogDetails(tx, { profileId, asin, at, catalog: c }) {
  const { rows } = await tx.execute({ sql: "SELECT sku, updated_at, catalog_at FROM sp_products WHERE profile_id = ? AND asin = ?", args: [profileId, asin] });
  if (!rows.length) {
    // No offer has been read yet: keep updated_at empty so this catalog placeholder never outranks a valid offer.
    await tx.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, brand, category, package, image_url, updated_at, catalog_at)
            VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, '', ?)`,
      args: [profileId, asin, c.parent, c.title, c.brand, c.category, c.package, c.imageUrl, at],
    });
    return true;
  }
  let written = false;
  for (const r of rows) {
    // Rows stored before catalog_at existed date their details by the offer.
    if (isNewerTimestamp(r.catalog_at || r.updated_at, at)) continue;
    await tx.execute({
      sql: `UPDATE sp_products SET parent_asin = ?, title = ?, brand = ?, category = ?, package = ?,
              image_url = CASE WHEN ? <> '' THEN ? ELSE image_url END, catalog_at = ?
            WHERE profile_id = ? AND asin = ? AND sku = ?`,
      args: [c.parent, c.title, c.brand, c.category, c.package, c.imageUrl, c.imageUrl, at, profileId, asin, String(r.sku)],
    });
    written = true;
  }
  return written;
}

async function commitCatalogDefault(db, { profileId, date, at, fetched }) {
  const tx = await db.transaction("write");
  try {
    const res = await applyCatalogWrite(tx, { profileId, date, at, fetched });
    if (res.status === "committed" || res.productWritten || res.statusWritten) {
      if (res.productWritten) await tx.execute(roiRevisionStmt(profileId, at));
      await tx.commit();
    }
    return res;
  } finally {
    tx.close();
  }
}

const pickImageFromGroup = images => {
  const main = images.filter(img => img?.link && img.variant === "MAIN");
  const sized = main.slice().sort((a, b) => (Number(a.height) || 0) - (Number(b.height) || 0));
  const pick = sized.find(img => Number(img.height) >= 75) || sized[0] || images.find(img => img?.link);
  return String(pick?.link || "");
};

const mainImageOf = (data, marketplaceId) => {
  const groups = Array.isArray(data?.images) ? data.images : [];
  const preferred = marketplaceId ? groups.filter(g => g?.marketplaceId === marketplaceId) : [];
  const other = marketplaceId ? groups.filter(g => g?.marketplaceId !== marketplaceId) : groups;
  for (const subset of [preferred, other]) {
    if (!subset.length) continue;
    const link = pickImageFromGroup(subset.flatMap(g => (Array.isArray(g?.images) ? g.images : [])));
    if (link) return link;
  }
  return "";
};

/**
 * Catalog details, Best Seller Rank, the offer price and Amazon's fee estimate at it, per ASIN.
 * Each ASIN is stored as soon as it's read, with a mark in sp_catalog_snapshots, so a run that
 * reaches `timeUp` (or is throttled) keeps what it did and the next run carries on from there.
 * Returns the errors and whether every ASIN was covered.
 */
export async function refreshCatalog(db, sp, profileId, date, asins, at, { timeUp = () => false, stepTimeUp = null, shouldSkip = null, onSkip = null, onProgress, commitWrite, onIncomplete } = {}) {
  const errors = [];
  await db.execute({ sql: "DELETE FROM sp_catalog_snapshots WHERE profile_id = ? AND date < ?", args: [profileId, addDays(date, -7)] });
  let incomplete = false;
  for (const asin of asins) {
    if (timeUp()) {
      onIncomplete?.(asin);
      return { errors, complete: false };
    }
    if (shouldSkip) {
      let skip;
      try {
        skip = Boolean(await shouldSkip(asin));
        if (skip) await onSkip?.(asin);
      } catch (err) {
        errors.push(`${asin}: ${err.message}`);
        onIncomplete?.(asin);
        return { errors, complete: false };
      }
      if (skip) continue;
      if (timeUp()) {
        onIncomplete?.(asin);
        return { errors, complete: false };
      }
    }
    const rankStmts = [{ sql: "DELETE FROM sp_bsr WHERE profile_id = ? AND date = ? AND asin = ?", args: [profileId, date, asin] }];
    let fetched;
    // Throttled, failing at HTTP level, or cut off at the time limit: stop this run and leave remaining
    // ASINs unmarked. Item-level ServiceError/ServerError leaves this ASIN unmarked and still visits later ASINs.
    const stopLater = err => /HTTP (429|5\d\d)/.test(err.message)
      || err.name === "AbortError" || err.name === "TimeoutError" || timeUp();
    const itemRetryLater = err => /^fees ServiceError\b|^pricing ServerError\b/.test(err.message);
    const newerStatusGuard = `NOT EXISTS (
      SELECT 1 FROM sp_product_statuses s
      WHERE s.profile_id = ? AND s.asin = ? AND s.updated_at <> ''
        AND julianday(?) IS NOT NULL AND julianday(s.updated_at) IS NOT NULL
        AND julianday(?) < julianday(s.updated_at)
    )
    AND NOT EXISTS (
      SELECT 1 FROM sp_products p
      WHERE p.profile_id = ? AND p.asin = ? AND p.status_updated_at <> ''
        AND julianday(?) IS NOT NULL AND julianday(p.status_updated_at) IS NOT NULL
        AND julianday(?) < julianday(p.status_updated_at)
    )`;
    const failedSnapshot = message => ({
      sql: `INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at)
            SELECT ?, ?, ?, 'failed', ?, ?
            WHERE ${newerStatusGuard}
            ON CONFLICT (profile_id, date, asin) DO UPDATE SET
              status = excluded.status, error = excluded.error, synced_at = excluded.synced_at
            WHERE sp_catalog_snapshots.synced_at = ''
               OR julianday(excluded.synced_at) IS NULL
               OR julianday(sp_catalog_snapshots.synced_at) IS NULL
               OR julianday(excluded.synced_at) >= julianday(sp_catalog_snapshots.synced_at)`,
      args: [profileId, date, asin, message, at, profileId, asin, at, at, profileId, asin, at, at],
    });
    try {
      const item = await sp.request("GET", `/catalog/2022-04-01/items/${asin}`, { query: { marketplaceIds: sp.marketplaceId, includedData: "summaries,images,salesRanks,relationships,attributes" } });
      if (item.status !== 200) throw new Error(`catalog HTTP ${item.status}`);
      const summary = (item.data.summaries || [])[0] || {};
      const parent = (item.data.relationships || []).flatMap(r => r.relationships || []).find(r => r.parentAsins?.length)?.parentAsins?.[0] || "";
      const imageUrl = mainImageOf(item.data, sp.marketplaceId);
      for (const ranks of item.data.salesRanks || []) {
        for (const r of ranks.classificationRanks || []) rankStmts.push({ sql: "INSERT OR REPLACE INTO sp_bsr VALUES (?, ?, ?, 'classification', ?, ?, ?)", args: [profileId, date, asin, String(r.classificationId), String(r.title || ""), num(r.rank)] });
        for (const r of ranks.displayGroupRanks || []) rankStmts.push({ sql: "INSERT OR REPLACE INTO sp_bsr VALUES (?, ?, ?, 'display_group', ?, ?, ?)", args: [profileId, date, asin, String(r.websiteDisplayGroup), String(r.title || ""), num(r.rank)] });
      }
      const pkg = item.data.attributes?.item_package_dimensions?.[0] || null;
      const weight = item.data.attributes?.item_package_weight?.[0] || null;
      const catalog = {
        parent, title: String(summary.itemName || ""), brand: String(summary.brand || ""),
        category: String(summary.browseClassification?.displayName || ""),
        package: pkg || weight ? JSON.stringify({ dimensions: pkg, weight }) : null, imageUrl,
      };
      if (stepTimeUp?.()) {
        onIncomplete?.(asin);
        return { errors, complete: false };
      }
      let offer, status = "", price, fees = { referral: null, fba: null, other: null };
      try {
        const pricing = await sp.request("GET", "/products/pricing/v0/price", { query: { MarketplaceId: sp.marketplaceId, ItemType: "Asin", Asins: asin } });
        // A 404 means the ASIN has no offers; any other answer but a 200 leaves the price unknown.
        if (pricing.status !== 200 && pricing.status !== 404) throw new Error(`pricing HTTP ${pricing.status}`);
        const pricingPayload = pricing.status === 200 && Array.isArray(pricing.data?.payload) ? pricing.data.payload : [];
        const priced = pricingPayload.find(p => String(p?.ASIN || p?.asin || "").trim().toUpperCase() === asin)
          || (pricingPayload.length === 1 && !pricingPayload[0]?.ASIN && !pricingPayload[0]?.asin ? pricingPayload[0] : null);
        // Each ASIN in the answer has its own status: without Success, a missing Product doesn't mean no offers.
        if (priced?.status && String(priced.status).toLowerCase() !== "success") throw new Error(`pricing ${priced.status}`);
        const pricingConfirmedOffers = pricing.status === 200
          && Boolean(priced?.Product)
          && (priced.status ? String(priced.status).toLowerCase() === "success" : Array.isArray(priced.Product.Offers));
        offer = pricingConfirmedOffers ? (priced.Product.Offers || [])[0] : undefined;
        status = offer ? "Active" : pricingConfirmedOffers ? "Inactive" : "";
        const channel = String(offer?.FulfillmentChannel || "AMAZON").toUpperCase();
        const listPrice = optional(item.data.attributes?.list_price?.[0]?.value);
        price = optional(offer?.BuyingPrice?.ListingPrice) ?? listPrice;
        if (price) {
          if (stepTimeUp?.()) {
            onIncomplete?.(asin);
            return { errors, complete: false };
          }
          const est = await sp.request("POST", `/products/fees/v0/items/${asin}/feesEstimate`, { body: { FeesEstimateRequest: {
            MarketplaceId: sp.marketplaceId, IsAmazonFulfilled: channel === "AMAZON",
            PriceToEstimateFees: { ListingPrice: { CurrencyCode: "USD", Amount: price } }, Identifier: `scale-ppc-${asin}`,
          } } });
          if (est.status !== 200) throw new Error(`fees HTTP ${est.status}`);
          const estResult = est.data?.payload?.FeesEstimateResult;
          if (estResult?.Status && estResult.Status !== "Success") {
            throw new Error(`fees ${estResult.Status}`);
          }
          const list = estResult?.FeesEstimate?.FeeDetailList || [];
          // A fee Amazon didn't list, or listed without a usable amount, is unknown (null), not zero.
          const fee = type => {
            const parts = list.filter(f => f.FeeType === type).map(f => optional(f.FinalFee));
            return parts.length && parts.every(v => v != null) ? parts.reduce((s, v) => s + v, 0) : null;
          };
          const total = optional(est.data?.payload?.FeesEstimateResult?.FeesEstimate?.TotalFeesEstimate);
          // A merchant-fulfilled offer has no FBA fee: zero, known.
          const merchant = channel === "MERCHANT";
          const referral = fee("ReferralFee"), fba = fee("FBAFees") ?? (merchant ? 0 : null);
          // Other fees are what the total leaves once the referral and FBA fees are known; with either
          // unknown, the rest of the total can't be told apart from them.
          const other = total == null || referral == null || fba == null ? null : Math.max(0, total - referral - fba);
          if (list.length) fees = { referral, fba, other };
          else if (merchant) fees = { referral: null, fba: 0, other: null };
        }
      } catch (err) {
        if (stopLater(err)) throw err;
        errors.push(`${asin}: ${err.message}`);
        if (itemRetryLater(err)) {
          incomplete = true;
          fetched = {
            kind: "retry",
            productStmt: null,
            statusStmts: [],
            asinDayStmts: [],
            stmts: [],
            meta: { asin, sku: "", fbaFee: null, status: "retry", error: err.message },
          };
        } else {
          // The offer or its fees couldn't be read: the catalog details and ranks just read are still
          // stored, the stored price and fee estimates stay, and the day is marked failed so the next
          // run asks again.
          const asinDayStmts = [...rankStmts, failedSnapshot(err.message)];
          fetched = {
            kind: "partial",
            productStmt: null,
            statusStmts: [],
            catalog,
            asinDayStmts,
            stmts: asinDayStmts,
            meta: { asin, sku: "", fbaFee: null, status: "failed", error: err.message },
          };
        }
      }
      if (!fetched) {
        const sku = String(offer?.SellerSKU || "");
        const statusAt = status ? at : "";
        const meta = { asin, sku, price, fbaFee: fees.fba, referral: fees.referral, otherFees: fees.other, feesPrice: price, status: "done" };
        // Catalog details read later (by a run whose price lookup failed) stay; the offer is this fetch's.
        const keepDetails = "(sp_products.catalog_at GLOB '[0-9][0-9][0-9][0-9]-*' AND sp_products.catalog_at > excluded.catalog_at)";
        const detail = col => `${col} = CASE WHEN ${keepDetails} THEN sp_products.${col} ELSE excluded.${col} END`;
        const statusFresh = "(sp_products.status_updated_at = '' OR julianday(excluded.status_updated_at) IS NULL OR julianday(sp_products.status_updated_at) IS NULL OR julianday(excluded.status_updated_at) >= julianday(sp_products.status_updated_at))";
        const productStmt = {
          sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, brand, category, price, currency, referral_fee, fba_fee, other_fees, fees_price, package, image_url, status, status_updated_at, updated_at, catalog_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (profile_id, asin, sku) DO UPDATE SET ${["parent_asin", "title", "brand", "category", "package"].map(detail).join(", ")},
                price = excluded.price, referral_fee = excluded.referral_fee, fba_fee = excluded.fba_fee,
                other_fees = excluded.other_fees, fees_price = excluded.fees_price,
                image_url = CASE WHEN ${keepDetails} OR excluded.image_url = '' THEN sp_products.image_url ELSE excluded.image_url END,
                status = CASE WHEN excluded.status <> '' AND ${statusFresh} THEN excluded.status ELSE sp_products.status END,
                status_updated_at = CASE WHEN excluded.status <> '' AND ${statusFresh} THEN excluded.status_updated_at ELSE sp_products.status_updated_at END,
                ${detail("catalog_at")}, updated_at = excluded.updated_at`,
          args: [profileId, asin, sku, catalog.parent, catalog.title, catalog.brand, catalog.category, price, fees.referral, fees.fba, fees.other, price,
            catalog.package, catalog.imageUrl, status, statusAt, at, at],
        };
        const statusStmts = status ? [
          {
            sql: `UPDATE sp_products SET status = ?, status_updated_at = ?
                  WHERE profile_id = ? AND asin = ?
                  AND (status_updated_at = '' OR julianday(?) IS NULL OR julianday(status_updated_at) IS NULL OR julianday(?) >= julianday(status_updated_at))`,
            args: [status, statusAt, profileId, asin, statusAt, statusAt],
          },
          {
            sql: `INSERT INTO sp_product_statuses (profile_id, asin, status, updated_at)
                  VALUES (?, ?, ?, ?)
                  ON CONFLICT (profile_id, asin) DO UPDATE SET
                    status = excluded.status, updated_at = excluded.updated_at
                  WHERE sp_product_statuses.updated_at = ''
                     OR julianday(excluded.updated_at) IS NULL
                     OR julianday(sp_product_statuses.updated_at) IS NULL
                     OR julianday(excluded.updated_at) >= julianday(sp_product_statuses.updated_at)`,
            args: [profileId, asin, status, statusAt],
          },
        ] : [];
        const snapshotStmt = {
          sql: `INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at)
                VALUES (?, ?, ?, 'done', NULL, ?)
                ON CONFLICT (profile_id, date, asin) DO UPDATE SET
                  status = excluded.status, error = excluded.error, synced_at = excluded.synced_at
                WHERE sp_catalog_snapshots.synced_at = ''
                   OR julianday(excluded.synced_at) IS NULL
                   OR julianday(sp_catalog_snapshots.synced_at) IS NULL
                   OR julianday(excluded.synced_at) >= julianday(sp_catalog_snapshots.synced_at)`,
          args: [profileId, date, asin, at],
        };
        const asinDayStmts = [...rankStmts, snapshotStmt];
        fetched = { kind: "done", productStmt, statusStmts, asinDayStmts, stmts: [...statusStmts, ...asinDayStmts, productStmt], meta };
      }
    } catch (err) {
      errors.push(`${asin}: ${err.message}`);
      if (stopLater(err)) {
        onIncomplete?.(asin);
        return { errors, complete: false };
      }
      const statusStmts = [];
      if (/HTTP 404\b/.test(err.message)) {
        const newerCatalogRowExists = `EXISTS (
          SELECT 1 FROM sp_products p
          WHERE p.profile_id = ? AND p.asin = ?
            AND (
              (p.updated_at <> '' AND julianday(?) IS NOT NULL AND julianday(p.updated_at) IS NOT NULL AND julianday(?) < julianday(p.updated_at))
              OR (p.catalog_at <> '' AND julianday(?) IS NOT NULL AND julianday(p.catalog_at) IS NOT NULL AND julianday(?) < julianday(p.catalog_at))
            )
        )`;
        const newerCatalogArgs = [profileId, asin, at, at, at, at];
        statusStmts.push(
          {
            sql: `UPDATE sp_products SET status = 'Inactive', status_updated_at = ?
                  WHERE profile_id = ? AND asin = ?
                  AND (status_updated_at = '' OR julianday(?) IS NULL OR julianday(status_updated_at) IS NULL OR julianday(?) >= julianday(status_updated_at))
                  AND NOT ${newerCatalogRowExists}`,
            args: [at, profileId, asin, at, at, ...newerCatalogArgs],
          },
          {
            sql: `INSERT INTO sp_product_statuses (profile_id, asin, status, updated_at)
                  SELECT ?, ?, 'Inactive', ?
                  WHERE NOT ${newerCatalogRowExists}
                  ON CONFLICT (profile_id, asin) DO UPDATE SET
                    status = excluded.status, updated_at = excluded.updated_at
                  WHERE sp_product_statuses.updated_at = ''
                     OR julianday(excluded.updated_at) IS NULL
                     OR julianday(sp_product_statuses.updated_at) IS NULL
                     OR julianday(excluded.updated_at) >= julianday(sp_product_statuses.updated_at)`,
            args: [profileId, asin, at, ...newerCatalogArgs],
          },
        );
      }
      const snapshotStmt = failedSnapshot(err.message);
      fetched = {
        kind: "failed",
        productStmt: null,
        statusStmts,
        asinDayStmts: [snapshotStmt],
        stmts: [...statusStmts, snapshotStmt],
        meta: { asin, sku: "", fbaFee: null, status: "failed", error: err.message },
      };
    }

    let rawResult;
    try {
      rawResult = commitWrite
        ? await commitWrite(db, fetched.stmts, fetched.meta, fetched)
        : fetched.kind === "retry"
          ? { status: "deferred" }
          : await commitCatalogDefault(db, { profileId, date, at, fetched });
    } catch (err) {
      // Local persistence errors stay retryable: leave snapshots untouched and do not advance cursor.
      errors.push(`Write ${asin}: ${err.message}`);
      onIncomplete?.(asin);
      return { errors, complete: false };
    }
    const writeResult = typeof rawResult === "boolean"
      ? { status: rawResult ? "committed" : "rejected" }
      : (rawResult || { status: "rejected" });
    if (writeResult.status === "rejected") {
      onIncomplete?.(asin);
      return { errors, complete: false };
    }

    if (onProgress) {
      // Checkpoint errors must stay separate so a committed catalog snapshot isn't marked failed.
      try {
        const progressKind = writeResult.status === "skipped"
          ? "skipped"
          : writeResult.status === "preserved" || writeResult.status === "covered"
            ? "preserved"
            : fetched.kind;
        await onProgress(asin, progressKind, fetched.meta, writeResult);
      } catch (err) {
        errors.push(`Checkpoint ${asin}: ${err.message}`);
        onIncomplete?.(asin);
        return { errors, complete: false };
      }
    }
  }
  return { errors, complete: !incomplete };
}

/** The ASINs the account sells or advertises, for scheduled SQP requests. */
export async function knownAsins(db, profileId, adsProfileId = profileId) {
  const { rows } = await db.execute({
    sql: `SELECT asin FROM sp_sales_traffic WHERE profile_id = ? AND asin <> '' AND period = 'DAY' AND start_date >= date('now', '-90 days')
          UNION SELECT asin FROM sp_inventory WHERE profile_id = ? AND asin <> ''
          UNION SELECT asin FROM ads_daily WHERE profile_id = ? AND asin <> ''`,
    args: [profileId, profileId, adsProfileId],
  });
  return rows.map(r => String(r.asin)).filter(a => /^[A-Z0-9]{10}$/.test(a)).sort();
}

/** Wider product ASIN set including ads_product_ads and sp_products for catalog refreshes. */
export async function catalogAsins(db, profileId, adsProfileId = profileId) {
  const { rows } = await db.execute({
    sql: `SELECT asin FROM sp_sales_traffic WHERE profile_id = ? AND asin <> '' AND period = 'DAY' AND start_date >= date('now', '-90 days')
          UNION SELECT asin FROM sp_inventory WHERE profile_id = ? AND asin <> ''
          UNION SELECT asin FROM ads_daily WHERE profile_id = ? AND asin <> ''
          UNION SELECT asin FROM ads_product_ads WHERE profile_id = ? AND asin <> ''
          UNION SELECT asin FROM sp_products WHERE profile_id = ? AND asin <> ''`,
    args: [profileId, profileId, adsProfileId, adsProfileId, profileId],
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
  days = 90, weeks = 13, months = 12, sqpWeeks = 13, sqpMonths = 3, deadline = Infinity, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const summary = { requested: 0, stored: 0, empty: 0, failed: 0, pending: 0, errors: [] };
  const timeUp = (reserve = STEP_MS) => now() + reserve >= deadline;
  const stop = () => { summary.stopped = "time_limit"; };
  if (timeUp()) { stop(); return summary; }
  await migrate(db);
  const started = now();
  const iso = () => new Date(now()).toISOString();
  const today = todayIn(timeZone, now());

  const pending = async () => (await db.execute({ sql: "SELECT * FROM sp_report_requests WHERE profile_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS') ORDER BY requested_at", args: [profileId] })).rows;
  // Only an open request changes: one another run already closed (stored or failed) stays as it is.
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
          const text = await sp.getDocument(report.reportDocumentId);
          // Stored together with the request's DONE (see writeReport): null when another run already
          // closed the request, and nothing was written.
          const stored = req.report_type === SALES_TRAFFIC
            ? await storeSalesTraffic(db, { profileId, period: req.period, start: req.start_date, end: req.end_date, text, at: iso(), reportId: req.report_id })
            : await storeSqp(db, { profileId, period: req.period, start: req.start_date, end: req.end_date, asins: options.asins || [], reportType: `${SQP}|${(options.asins || []).join(",")}`, text, at: iso(), reportId: req.report_id });
          if (stored === null) continue;
          if (stored) summary.stored++; else summary.empty++;
        } else if (state === "CANCELLED") {
          // Amazon cancels a report that has no data for the period.
          const empty = markSynced(profileId, req.report_type === SALES_TRAFFIC ? SALES_TRAFFIC : `${SQP}|${(options.asins || []).join(",")}`, req.period, req.start_date, req.end_date, "empty", iso());
          if (await writeReport(db, [empty], { reportId: req.report_id, at: iso(), status: "CANCELLED" })) summary.empty++;
        } else if (state === "FATAL" || expired) {
          let reason = state === "FATAL" ? "Amazon could not produce the report" : LOCAL_EXPIRY;
          if (report.reportDocumentId) reason = await sp.getDocument(report.reportDocumentId).then(t => JSON.parse(t).errorDetails || reason).catch(() => reason);
          // Closed with its failure record, so a request another run already stored isn't counted as failed.
          const failed = markSynced(profileId, req.report_type === SALES_TRAFFIC ? SALES_TRAFFIC : `${SQP}|${(options.asins || []).join(",")}`, req.period, req.start_date, req.end_date, "failed", iso(), reason);
          if (await writeReport(db, [failed], { reportId: req.report_id, at: iso(), status: "FATAL", error: reason })) summary.failed++;
        } else if (state && state !== req.status) {
          await setStatus(req.report_id, state);
        }
      } catch (err) {
        const message = `${req.report_type} ${req.period} ${req.start_date}: ${err.message}`;
        if (!summary.errors.includes(message)) summary.errors.push(message);
        if (isThrottled(err)) return; // Throttled: the rest waits for the next pass.
      }
    }
  }

  await collect();

  // Today's inventory snapshot, refreshed when missing or older than STALE_MS.
  const staleBefore = new Date(now() - STALE_MS).toISOString();
  const inventoryDone = await inventorySyncedOn(db, profileId, today, { staleBefore });
  if (!inventoryDone && !timeUp()) {
    try { await refreshInventory(db, sp, profileId, today, iso(), { timeUp }); }
    catch (err) { if (err instanceof DeadlineReached) stop(); else summary.errors.push(`Inventory: ${err.message}`); }
  }

  // Request missing or stale reports before catalog work so a large or slow catalog cannot starve
  // Sales & Traffic / SQP requests (and Amazon can prepare them while catalog snapshots run).
  const open = await pending();
  const isOpen = (type, period, start) => open.some(r => r.report_type === type && r.period === period && r.start_date === start);
  const syncedRows = await syncedPeriods(db, profileId, now());
  const syncedFor = type => new Map(syncedRows.filter(r => r.report_type === type).map(r => [`${r.period}|${r.start_date}`, r]));
  const isFreshSalesTraffic = p => (p.period === "DAY" ? p.start >= addDays(today, -FRESH_DAYS) : p.end >= addDays(today, -9));
  const wanted = planSalesTraffic({ today, synced: syncedFor(SALES_TRAFFIC), now: now(), days, weeks, months })
    .filter(p => !isOpen(SALES_TRAFFIC, p.period, p.start))
    // Per child ASIN: a per-SKU report counts sessions per offer, which undercounts an ASIN sold under several SKUs.
    .map(p => ({ ...p, type: SALES_TRAFFIC, syncedType: SALES_TRAFFIC, fresh: isFreshSalesTraffic(p), options: { dateGranularity: p.period, asinGranularity: "CHILD" } }));
  for (const asins of sqpChunks(await knownAsins(db, profileId, adsProfileId))) {
    const type = `${SQP}|${asins.join(",")}`;
    for (const p of planSqp({ today, synced: syncedFor(type), weeks: sqpWeeks, months: sqpMonths })) {
      if (open.some(r => r.report_type === SQP && r.period === p.period && r.start_date === p.start && JSON.parse(r.options || "{}").asins?.join(",") === asins.join(","))) continue;
      wanted.push({ ...p, type: SQP, syncedType: type, fresh: false, options: { reportPeriod: p.period, asin: asins.join(" ") }, asins });
    }
  }
  // Interleave so a long daily backfill doesn't hold back the weekly and SQP reports.
  wanted.sort((a, b) => (a.period === "DAY" ? 1 : 0) - (b.period === "DAY" ? 1 : 0) || (b.start < a.start ? -1 : 1));
  const recent = wanted.filter(w => w.period === "DAY").slice(0, Math.ceil(maxRequests / 2));
  // In priority order; maxRequests caps what is sent, so one a reservation blocks hands its turn on.
  const queue = [...recent, ...wanted.filter(w => !recent.includes(w))];
  const toSend = Math.min(queue.length, Math.max(0, maxRequests));
  let sent = 0;
  for (const w of queue) {
    if (sent >= toSend) break;
    if (timeUp()) { stop(); break; }
    // The request is reserved before it goes to Amazon, so an overlapping run doesn't send the same
    // one; the reservation becomes the request when Amazon gives its id, and is dropped if it fails.
    // Also recheck sp_synced_periods inside the same INSERT so a concurrent run storing a period
    // after planning doesn't get requested again. One left by a run cut off mid-request expires after RESERVE_MS.
    const options = JSON.stringify({ ...w.options, ...(w.asins ? { asins: w.asins } : {}) });
    const placeholder = `reserved:${randomUUID()}`;
    const nowMs = now();
    const retryCutoff = new Date(nowMs - RETRY_AFTER_MS).toISOString();
    const staleCutoff = new Date(nowMs - STALE_MS).toISOString();
    const reserved = await db.execute({
      sql: `INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, 'REQUESTING', ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM sp_report_requests WHERE profile_id = ? AND report_type = ? AND period = ? AND start_date = ? AND options = ?
                AND (status IN ('IN_QUEUE', 'IN_PROGRESS') OR (status = 'REQUESTING' AND requested_at > ?))
            )
            AND NOT EXISTS (
              SELECT 1 FROM sp_synced_periods s
              WHERE s.profile_id = ? AND s.report_type = ? AND s.period = ? AND s.start_date = ?
                AND (
                  (s.status = 'failed' AND (s.attempts >= ? OR s.synced_at > ?))
                  OR (s.status IN ('done', 'empty') AND (
                    ? <> ?
                    OR (s.attempts > 0 AND s.failed_at IS NOT NULL AND (s.attempts >= ? OR s.failed_at >= ?))
                    OR ((s.attempts = 0 OR s.failed_at IS NULL) AND (? = 0 OR s.synced_at >= ?))
                  ))
                )
            )`,
      args: [
        placeholder, profileId, w.type, w.period, w.start, w.end, options, iso(), iso(),
        profileId, w.type, w.period, w.start, options, new Date(nowMs - RESERVE_MS).toISOString(),
        profileId, w.syncedType, w.period, w.start,
        MAX_ATTEMPTS, retryCutoff,
        w.type, SALES_TRAFFIC,
        MAX_ATTEMPTS, retryCutoff,
        w.fresh ? 1 : 0, staleCutoff,
      ],
    });
    if (!reserved.rowsAffected) continue;
    sent++;
    try {
      const reportId = await sp.createReport({ reportType: w.type, start: w.start, end: w.end, options: w.options });
      await db.execute({ sql: "UPDATE sp_report_requests SET report_id = ?, status = 'IN_QUEUE', updated_at = ? WHERE report_id = ?", args: [reportId, iso(), placeholder] });
      summary.requested++;
    } catch (err) {
      await db.execute({ sql: "DELETE FROM sp_report_requests WHERE report_id = ?", args: [placeholder] }).catch(() => {});
      summary.errors.push(`${w.type.split("|")[0]} ${w.period} ${w.start}: ${err.message}`);
      if (isThrottled(err)) break;
    }
  }

  // Catalog snapshots carry on from where a stopped run left them.
  const catalogDue = await catalogRemaining(db, profileId, today, await catalogAsins(db, profileId, adsProfileId), { staleBefore });
  let ranCatalog = false;
  if (catalogDue.length && !timeUp()) {
    ranCatalog = true;
    try {
      const { errors, complete } = await refreshCatalog(db, sp, profileId, today, catalogDue, iso(), { timeUp, stepTimeUp: () => now() >= deadline });
      summary.errors.push(...errors.map(e => `Catalog ${e}`));
      if (!complete && timeUp()) stop();
    } catch (err) { summary.errors.push(`Catalog: ${err.message}`); }
  }
  if (ranCatalog && (await pending()).length && !timeUp()) await collect();

  while ((await pending()).length && now() - started + 15_000 < budgetMs && !timeUp(15_000 + STEP_MS)) {
    await sleep(15_000);
    await collect();
  }
  summary.pending = (await pending()).length;
  summary.due = Math.max(0, wanted.length - summary.requested);
  return summary;
}
