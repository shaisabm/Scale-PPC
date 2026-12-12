import { REPORTS, reportSpec, syncAds } from "./ads/sync.js";
import { migrate } from "./db.js";
import { addDays, todayIn } from "./http.js";
import { costOn } from "./mcp/lib/products.js";
import { syncSellingPartner } from "./spapi/sync.js";

export const PERIOD_DEFS = [
  { key: "today", title: "Today", color: "#4796E0", fromOffset: 0, toOffset: 0 },
  { key: "yesterday", title: "Yesterday", color: "#32A6A6", fromOffset: -1, toOffset: -1 },
  { key: "d7", title: "7 Days", color: "#D2B934", fromOffset: -7, toOffset: -1 },
  { key: "d14", title: "14 Days", color: "#DA6094", fromOffset: -14, toOffset: -1 },
  { key: "d30", title: "30 Days", color: "#AB60DA", fromOffset: -30, toOffset: -1 },
];

const AD_PRODUCTS = ["SP", "SB", "SD"];
const MAX_FINANCES_DAYS = 31;
const ORDERS_LOOKBACK_DAYS = 2;
const TODAY_ADS_POLL_MS = 1_500;

const num = v => Number(v) || 0;
const round2 = v => (Number.isFinite(v) ? Math.round((v + Number.EPSILON) * 100) / 100 : 0);
const optNum = v => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const moneyAmount = v => num(v && typeof v === "object" ? v.CurrencyAmount ?? v.Amount ?? v.amount : v);
const sumList = (list, pick) => (Array.isArray(list) ? list : []).reduce((total, item) => total + pick(item), 0);

const isNewerTimestamp = (a, b) => {
  const ta = Date.parse(a || "");
  const tb = Date.parse(b || "");
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta > tb;
  return String(a || "") > String(b || "");
};

function compareCatalogRowsNewestFirst(a, b) {
  const ta = Date.parse(a.updated_at || "");
  const tb = Date.parse(b.updated_at || "");
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  if (String(a.updated_at || "") !== String(b.updated_at || "")) {
    return String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
  }
  return String(a.sku || "").localeCompare(String(b.sku || ""));
}

const localDateOf = (isoString, timeZone, fallbackDate) => {
  const ts = Date.parse(isoString || "");
  return Number.isFinite(ts) ? todayIn(timeZone, ts) : fallbackDate;
};

const ABORT_TX = Symbol("abort");

const withWriteTx = async (db, fn) => {
  const tx = await db.transaction("write");
  try {
    const result = await fn(tx);
    if (result === ABORT_TX) {
      await tx.rollback();
      return false;
    }
    await tx.commit();
    return result;
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
};

function sumRefundItem(item) {
  const charges = sumList(item?.ItemChargeAdjustmentList, c => moneyAmount(c?.ChargeAmount));
  const withheld = sumList(item?.ItemTaxWithheldList, w => sumList(w?.TaxesWithheld, t => moneyAmount(t?.ChargeAmount)));
  const fees = sumList(item?.ItemFeeAdjustmentList, f => moneyAmount(f?.FeeAmount));
  const promos = sumList(item?.PromotionAdjustmentList, p => moneyAmount(p?.PromotionAmount));
  return charges + withheld + fees + promos;
}

function sumRefundEvent(event) {
  let units = 0;
  let amount = 0;
  for (const item of event?.ShipmentItemAdjustmentList || []) {
    units += num(item?.QuantityShipped);
    amount += sumRefundItem(item);
  }
  amount += sumList(event?.OrderChargeAdjustmentList, c => moneyAmount(c?.ChargeAmount));
  amount += sumList(event?.ShipmentFeeAdjustmentList, f => moneyAmount(f?.FeeAmount));
  amount += sumList(event?.OrderFeeAdjustmentList, f => moneyAmount(f?.FeeAmount));
  return { units, amount };
}

const ACCOUNT_FEE_EXTRACTORS = [
  ["ServiceFeeEventList", e => sumList(e?.FeeList, f => moneyAmount(f?.FeeAmount))],
  ["AdjustmentEventList", e => (/^Reserve/i.test(String(e?.AdjustmentType || "")) ? 0 : moneyAmount(e?.AdjustmentAmount))],
  ["CouponPaymentEventList", e => moneyAmount(e?.TotalAmount)],
  ["SellerDealPaymentEventList", e => moneyAmount(e?.totalAmount ?? e?.TotalAmount)],
  ["SafetReimbursementEventList", e => moneyAmount(e?.ReimbursedAmount)],
  ["RemovalShipmentEventList", e => sumList(e?.RemovalShipmentItemList, x => moneyAmount(x?.FeeAmount))],
  ["RemovalShipmentAdjustmentEventList", e => sumList(e?.RemovalShipmentItemAdjustmentList, x => moneyAmount(x?.RevenueAdjustment))],
  ["ValueAddedServiceChargeEventList", e => moneyAmount(e?.TransactionAmount)],
  ["CapacityReservationBillingEventList", e => moneyAmount(e?.TransactionAmount)],
  ["ImagingServicesFeeEventList", e => sumList(e?.FeeList, f => moneyAmount(f?.FeeAmount))],
  ["FBALiquidationEventList", e => moneyAmount(e?.LiquidationProceedsAmount) + moneyAmount(e?.LiquidationFeeAmount)],
  ["AffordabilityExpenseEventList", e => moneyAmount(e?.TotalExpense)],
  ["AffordabilityExpenseReversalEventList", e => moneyAmount(e?.TotalExpense)],
];

const eventDateOf = (event, timeZone) =>
  localDateOf(event?.PostedDate || event?.postedDate || event?.PaymentEventDate || event?.TransactionPostedDate || event?.CreatedDate, timeZone, null);

/**
 * Extracts SP-API financial events into dated daily buckets plus total undated account fees
 * (events without a posting timestamp are kept out of daily cards rather than shifting to Today).
 */
export function extractFinancialEvents(pages, { fromDate, toDate, timeZone = "America/Los_Angeles" }) {
  const byDate = new Map();
  let undatedAccountFees = 0;
  const bucket = d => {
    if (!d || d < fromDate || d > toDate) return null;
    if (!byDate.has(d)) byDate.set(d, { date: d, refundUnits: 0, refundAmount: 0, accountFees: 0 });
    return byDate.get(d);
  };

  for (const page of pages || []) {
    const events = page?.FinancialEvents || page?.payload?.FinancialEvents || page || {};
    for (const key of ["RefundEventList", "GuaranteeClaimEventList", "ChargebackEventList"]) {
      for (const e of events[key] || []) {
        const day = bucket(eventDateOf(e, timeZone));
        if (!day) continue;
        const refund = sumRefundEvent(e);
        day.refundUnits += refund.units;
        day.refundAmount += refund.amount;
      }
    }
    for (const [key, amountOf] of ACCOUNT_FEE_EXTRACTORS) {
      for (const e of events[key] || []) {
        const feeDate = eventDateOf(e, timeZone);
        const amt = amountOf(e);
        if (!feeDate) {
          undatedAccountFees += amt;
          continue;
        }
        const day = bucket(feeDate);
        if (!day) continue;
        day.accountFees += amt;
      }
    }
  }

  return {
    days: [...byDate.values()].map(d => ({
      date: d.date,
      refundUnits: d.refundUnits,
      refundAmount: round2(d.refundAmount),
      accountFees: round2(d.accountFees),
    })),
    undatedAccountFees: round2(undatedAccountFees),
  };
}

/**
 * Aggregates SP-API financial events pages by marketplace-local date into refund units,
 * refund payout impact, and net account-level fees/reimbursements.
 */
export function parseFinancialEvents(pages, opts) {
  return extractFinancialEvents(pages, opts).days;
}

async function fetchSpPaged({ sp, path, query, pickItems, pickToken = p => p?.NextToken, deadline, now = Date.now }) {
  const items = [];
  let nextToken = null;
  do {
    if (deadline != null && now() >= deadline) throw new Error("Stopped before the time limit");
    const pageQuery = nextToken ? { NextToken: nextToken } : query;
    const { status, data } = await sp.request("GET", path, {
      query: pageQuery,
      ...(Number.isFinite(deadline) ? { signal: AbortSignal.timeout(Math.max(1000, Math.ceil(deadline - now()))) } : {}),
    });
    if (status !== 200) throw new Error(`${path} failed: HTTP ${status} ${JSON.stringify(data?.errors || data).slice(0, 200)}`);
    const payload = data?.payload || data || {};
    const chunk = pickItems(payload);
    if (Array.isArray(chunk)) items.push(...chunk);
    nextToken = pickToken(payload) || null;
  } while (nextToken);
  return items;
}

function buildCatalogPriceIndex(rows) {
  const byAsinSku = new Map();
  const byAsin = new Map();
  for (const r of [...rows].sort(compareCatalogRowsNewestFirst)) {
    const asin = String(r.asin || "").trim().toUpperCase();
    const sku = String(r.sku || "").trim();
    const price = optNum(r.price);
    if (!asin || price == null) continue;
    if (sku && !byAsinSku.has(`${asin}|${sku}`)) byAsinSku.set(`${asin}|${sku}`, price);
    if (!byAsin.has(asin)) byAsin.set(asin, price);
  }
  return (asin, sku) => byAsinSku.get(`${asin}|${sku}`) ?? byAsin.get(asin) ?? 0;
}

async function claimSyncGen(db, profileId, kind, stamp) {
  return withWriteTx(db, async tx => {
    await tx.execute({
      sql: `INSERT INTO sp_dashboard_sync (profile_id, kind, from_date, to_date, synced_at, sync_gen, error)
            VALUES (?, ?, '', '', ?, 1, NULL)
            ON CONFLICT (profile_id, kind) DO UPDATE SET
              sync_gen = sp_dashboard_sync.sync_gen + 1,
              synced_at = excluded.synced_at`,
      args: [profileId, kind, stamp],
    });
    const row = (await tx.execute({
      sql: "SELECT sync_gen FROM sp_dashboard_sync WHERE profile_id = ? AND kind = ?",
      args: [profileId, kind],
    })).rows[0];
    return Number(row?.sync_gen || 1);
  });
}

const recordSyncError = (db, profileId, kind, gen, stamp, err) => db.execute({
  sql: "UPDATE sp_dashboard_sync SET synced_at = ?, error = ? WHERE profile_id = ? AND kind = ? AND sync_gen = ?",
  args: [stamp, String(err?.message || err), profileId, kind, gen],
});

/**
 * Fetches recent non-canceled SP-API orders and their items into `sp_orders_day_totals`
 * and `sp_orders_daily`, caching completed order items to resume cleanly across budgets.
 */
export async function refreshOrders(db, { sp, profileId, timeZone = "America/Los_Angeles", fromDate, toDate, now = Date.now, deadline = Infinity }) {
  await migrate(db);
  const startStamp = new Date(now()).toISOString();
  const gen = await claimSyncGen(db, profileId, "orders", startStamp);
  try {
    const createdAfter = `${addDays(fromDate, -1)}T00:00:00Z`;
    const orders = await fetchSpPaged({
      sp,
      path: "/orders/v0/orders",
      query: { MarketplaceIds: sp.marketplaceId, CreatedAfter: createdAfter, MaxResultsPerPage: 100 },
      pickItems: p => p.Orders || [],
      deadline,
      now,
    });

    const [catalog, cachedRes] = await db.batch([
      { sql: "SELECT asin, sku, price, updated_at FROM sp_products WHERE profile_id = ?", args: [profileId] },
      { sql: "SELECT amazon_order_id, order_status, items_json FROM sp_orders_cache WHERE profile_id = ?", args: [profileId] },
    ], "read");
    const priceOf = buildCatalogPriceIndex(catalog.rows);
    const cacheById = new Map(cachedRes.rows.map(r => [String(r.amazon_order_id), r]));

    const dayTotals = new Map();
    for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
      dayTotals.set(d, { orders: new Set(), units: 0, sales: 0, promos: 0 });
    }
    const itemRows = new Map();
    const canceledIds = [];
    const matchedOrders = orders.filter(o => {
      if (String(o.OrderStatus || "") === "Canceled") {
        if (o.AmazonOrderId) canceledIds.push(String(o.AmazonOrderId));
        return false;
      }
      const date = localDateOf(o.PurchaseDate, timeZone, null);
      if (!date || date < fromDate || date > toDate) return false;
      o._localDate = date;
      return true;
    });

    for (const order of matchedOrders) {
      const date = order._localDate;
      const orderId = String(order.AmazonOrderId || "");
      const status = String(order.OrderStatus || "");
      const cached = cacheById.get(orderId);
      let normalizedItems = null;
      if (cached && cached.order_status !== "Pending" && cached.order_status === status) {
        try { normalizedItems = JSON.parse(String(cached.items_json || "[]")); } catch { normalizedItems = null; }
      }
      if (!normalizedItems) {
        const orderItems = await fetchSpPaged({
          sp,
          path: `/orders/v0/orders/${encodeURIComponent(orderId)}/orderItems`,
          query: {},
          pickItems: p => p.OrderItems || [],
          deadline,
          now,
        });
        normalizedItems = orderItems.map(item => ({
          asin: String(item.ASIN || "").trim().toUpperCase(),
          sku: String(item.SellerSKU || "").trim(),
          qty: num(item.QuantityOrdered),
          itemPrice: optNum(item.ItemPrice?.Amount),
          promos: num(item.PromotionDiscount?.Amount),
        }));
        await db.execute({
          sql: `INSERT OR REPLACE INTO sp_orders_cache (profile_id, amazon_order_id, local_date, order_status, items_json, synced_at)
                VALUES (?, ?, ?, ?, ?, ?)`,
          args: [profileId, orderId, date, status, JSON.stringify(normalizedItems), new Date(now()).toISOString()],
        });
      }

      const tot = dayTotals.get(date);
      tot.orders.add(orderId);

      for (const item of normalizedItems) {
        const sales = item.itemPrice != null ? item.itemPrice : item.qty * priceOf(item.asin, item.sku);
        tot.units += item.qty;
        tot.sales += sales;
        tot.promos += item.promos;

        if (!item.asin && !item.sku) continue;
        const key = `${date}|${item.asin}|${item.sku}`;
        const row = itemRows.get(key) || { date, asin: item.asin, sku: item.sku, units: 0, sales: 0, promos: 0 };
        row.units += item.qty;
        row.sales += sales;
        row.promos += item.promos;
        itemRows.set(key, row);
      }
    }

    const doneStamp = new Date(now()).toISOString();
    const committed = await withWriteTx(db, async tx => {
      const claim = await tx.execute({
        sql: `UPDATE sp_dashboard_sync
              SET from_date = ?, to_date = ?, synced_at = ?, last_success_at = ?, error = NULL
              WHERE profile_id = ? AND kind = 'orders' AND sync_gen = ?`,
        args: [fromDate, toDate, doneStamp, doneStamp, profileId, gen],
      });
      if (!claim.rowsAffected) return ABORT_TX;
      await tx.batch([
        { sql: "DELETE FROM sp_orders_daily WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, fromDate, toDate] },
        { sql: "DELETE FROM sp_orders_day_totals WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, fromDate, toDate] },
        { sql: "DELETE FROM sp_orders_cache WHERE profile_id = ? AND local_date < ?", args: [profileId, fromDate] },
        ...canceledIds.map(id => ({ sql: "DELETE FROM sp_orders_cache WHERE profile_id = ? AND amazon_order_id = ?", args: [profileId, id] })),
        ...[...dayTotals.entries()].map(([date, t]) => ({
          sql: "INSERT INTO sp_orders_day_totals (profile_id, date, orders, units, sales, promos, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, date, t.orders.size, t.units, round2(t.sales), round2(t.promos), doneStamp],
        })),
        ...[...itemRows.values()].map(r => ({
          sql: "INSERT INTO sp_orders_daily (profile_id, date, asin, sku, units, sales, promos, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, r.date, r.asin, r.sku, r.units, round2(r.sales), round2(r.promos), doneStamp],
        })),
      ]);
      return true;
    });

    return { orders: matchedOrders.length, days: dayTotals.size, fromDate, toDate, superseded: !committed };
  } catch (err) {
    await recordSyncError(db, profileId, "orders", gen, new Date(now()).toISOString(), err).catch(() => {});
    throw err;
  }
}

/**
 * Fetches SP-API FinancialEvents across `[fromDate .. toDate]` into `sp_finances_daily`.
 */
export async function refreshFinances(db, { sp, profileId, timeZone = "America/Los_Angeles", fromDate, toDate, now = Date.now, deadline = Infinity }) {
  await migrate(db);
  const startStamp = new Date(now()).toISOString();
  const gen = await claimSyncGen(db, profileId, "finances", startStamp);
  try {
    const postedAfter = `${addDays(fromDate, -1)}T00:00:00Z`;
    const pages = await fetchSpPaged({
      sp,
      path: "/finances/v0/financialEvents",
      query: { PostedAfter: postedAfter, MaxResultsPerPage: 100 },
      pickItems: p => [p],
      deadline,
      now,
    });

    const { days: rows, undatedAccountFees } = extractFinancialEvents(pages, { fromDate, toDate, timeZone });
    const doneStamp = new Date(now()).toISOString();

    const committed = await withWriteTx(db, async tx => {
      const claim = await tx.execute({
        sql: `UPDATE sp_dashboard_sync
              SET from_date = ?, to_date = ?, synced_at = ?, last_success_at = ?, error = NULL, undated_fee_amount = ?
              WHERE profile_id = ? AND kind = 'finances' AND sync_gen = ?`,
        args: [fromDate, toDate, doneStamp, doneStamp, undatedAccountFees, profileId, gen],
      });
      if (!claim.rowsAffected) return ABORT_TX;
      await tx.batch([
        { sql: "DELETE FROM sp_finances_daily WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, fromDate, toDate] },
        ...rows.map(r => ({
          sql: "INSERT INTO sp_finances_daily (profile_id, date, refund_units, refund_amount, account_fees, synced_at) VALUES (?, ?, ?, ?, ?, ?)",
          args: [profileId, r.date, r.refundUnits, r.refundAmount, r.accountFees, doneStamp],
        })),
      ]);
      return true;
    });

    return { days: rows.length, refunds: rows.reduce((s, r) => s + r.refundUnits, 0), undatedAccountFees, fromDate, toDate, superseded: !committed };
  } catch (err) {
    await recordSyncError(db, profileId, "finances", gen, new Date(now()).toISOString(), err).catch(() => {});
    throw err;
  }
}

const normalizeTodayAdRow = (product, raw) => {
  const mapped = REPORTS[product].row(raw);
  return {
    date: String(raw.date || ""),
    cost: num(raw.cost),
    orders: num(mapped.orders ?? raw.orders),
    units: num(mapped.units ?? raw.units),
    sales: num(mapped.sales ?? raw.sales),
  };
};

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Requests and collects today's campaign-level Ads reports into `sp_dashboard_ads_today`
 * without touching historical `ads_daily` or `ads_synced_days`.
 */
export async function refreshTodayAds(db, { ads, profileId, today, now = Date.now, deadline = Infinity, sleep = defaultSleep }) {
  await migrate(db);
  const stamp = new Date(now()).toISOString();
  await db.batch([
    { sql: "DELETE FROM sp_dashboard_ads_reports WHERE profile_id = ? AND date <> ?", args: [profileId, today] },
    { sql: "DELETE FROM sp_dashboard_ads_today WHERE profile_id = ? AND date <> ?", args: [profileId, today] },
  ], "write");

  const [unsupportedRows, openRows] = await db.batch([
    { sql: "SELECT ad_product FROM ads_unsupported WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT report_id, ad_product, status FROM sp_dashboard_ads_reports WHERE profile_id = ? AND date = ? AND status IN ('PENDING', 'PROCESSING')", args: [profileId, today] },
  ], "read");

  const unsupported = new Set(unsupportedRows.rows.map(r => r.ad_product));
  const activeByProduct = new Map(openRows.rows.map(r => [r.ad_product, String(r.report_id)]));
  const summary = { requested: 0, stored: 0, pending: 0, failed: 0, errors: [] };

  for (const product of AD_PRODUCTS) {
    if (unsupported.has(product) || activeByProduct.has(product)) continue;
    if (now() >= deadline) break;
    try {
      const reportId = await ads.createReport(profileId, reportSpec(product, { start: today, end: today }, "DAILY"));
      await db.execute({
        sql: `INSERT OR REPLACE INTO sp_dashboard_ads_reports (report_id, profile_id, ad_product, date, status, requested_at, updated_at, error)
              VALUES (?, ?, ?, ?, 'PENDING', ?, ?, NULL)`,
        args: [reportId, profileId, product, today, stamp, stamp],
      });
      activeByProduct.set(product, String(reportId));
      summary.requested++;
    } catch (err) {
      if (/^Report request failed: HTTP 40[13]\b/.test(err.message)) {
        await db.execute({
          sql: "INSERT OR REPLACE INTO ads_unsupported (profile_id, ad_product, reason, checked_at) VALUES (?, ?, ?, ?)",
          args: [profileId, product, err.message, stamp],
        });
        unsupported.add(product);
      } else {
        summary.failed++;
        summary.errors.push(`${product}: ${err.message}`);
      }
    }
  }

  let round = 0;
  while (activeByProduct.size > 0 && now() < deadline && round < 10) {
    if (round > 0) {
      const beforeWait = now();
      const waitMs = Math.min(TODAY_ADS_POLL_MS, Math.max(0, deadline - beforeWait));
      if (waitMs <= 0) break;
      await sleep(waitMs);
      if (now() <= beforeWait) break;
    }
    round++;
    for (const [product, reportId] of [...activeByProduct.entries()]) {
      if (now() >= deadline) break;
      try {
        const rep = await ads.getReport(profileId, reportId);
        const ts = new Date(now()).toISOString();
        if (rep.status === "COMPLETED") {
          if (now() >= deadline) break;
          const rawRows = await ads.downloadReport(rep.url);
          const totals = (Array.isArray(rawRows) ? rawRows : [])
            .map(r => normalizeTodayAdRow(product, r))
            .filter(r => !r.date || r.date === today)
            .reduce((acc, r) => ({
              cost: acc.cost + r.cost,
              orders: acc.orders + r.orders,
              units: acc.units + r.units,
              sales: acc.sales + r.sales,
            }), { cost: 0, orders: 0, units: 0, sales: 0 });
          await db.batch([
            {
              sql: `INSERT OR REPLACE INTO sp_dashboard_ads_today (profile_id, ad_product, date, cost, orders, units, sales, synced_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              args: [profileId, product, today, round2(totals.cost), totals.orders, totals.units, round2(totals.sales), ts],
            },
            { sql: "UPDATE sp_dashboard_ads_reports SET status = 'COMPLETED', updated_at = ?, error = NULL WHERE report_id = ?", args: [ts, reportId] },
          ], "write");
          activeByProduct.delete(product);
          summary.stored++;
        } else if (rep.status === "FAILED") {
          const reason = rep.failureReason || "Report failed";
          await db.execute({ sql: "UPDATE sp_dashboard_ads_reports SET status = 'FAILED', updated_at = ?, error = ? WHERE report_id = ?", args: [ts, reason, reportId] });
          activeByProduct.delete(product);
          summary.failed++;
          summary.errors.push(`${product}: ${reason}`);
        } else {
          await db.execute({ sql: "UPDATE sp_dashboard_ads_reports SET status = ?, updated_at = ? WHERE report_id = ?", args: [rep.status || "PROCESSING", ts, reportId] });
        }
      } catch (err) {
        summary.failed++;
        summary.errors.push(`${product}: ${err.message}`);
        activeByProduct.delete(product);
      }
    }
  }

  summary.pending = activeByProduct.size;
  const storedToday = (await db.execute({ sql: "SELECT ad_product FROM sp_dashboard_ads_today WHERE profile_id = ? AND date = ?", args: [profileId, today] })).rows.map(r => r.ad_product);
  const storedSet = new Set(storedToday);
  const supported = AD_PRODUCTS.filter(p => !unsupported.has(p));
  const coveredAll = supported.every(p => storedSet.has(p));
  const finishedStamp = new Date(now()).toISOString();
  const syncError = summary.errors.length ? summary.errors.join("; ") : null;
  const succeeded = coveredAll && summary.failed === 0 && summary.pending === 0;
  await db.execute({
    sql: `INSERT INTO sp_dashboard_sync (profile_id, kind, from_date, to_date, synced_at, last_success_at, error) VALUES (?, 'today_ads', ?, ?, ?, ?, ?)
          ON CONFLICT (profile_id, kind) DO UPDATE SET
            from_date = excluded.from_date,
            to_date = excluded.to_date,
            synced_at = excluded.synced_at,
            last_success_at = COALESCE(excluded.last_success_at, sp_dashboard_sync.last_success_at),
            error = excluded.error`,
    args: [profileId, today, today, finishedStamp, succeeded ? finishedStamp : null, syncError],
  });
  return summary;
}

/**
 * Runs a dashboard live refresh: SP-API Orders (recent days incl. Today), SP-API Finances
 * (31-day refunds & account fees), and Today's Ads reports.
 */
export async function refreshDashboardData(db, { sp = null, ads = null, profileId, timeZone = "America/Los_Angeles", now = Date.now, deadline = Infinity, sleep = defaultSleep, todayAdsMs = 12_000 }) {
  await migrate(db);
  const today = todayIn(timeZone, now());
  const ordersFrom = addDays(today, -ORDERS_LOOKBACK_DAYS);
  const financesFrom = addDays(today, -(MAX_FINANCES_DAYS - 1));
  const out = { orders: null, finances: null, todayAds: null, errors: [] };

  if (sp && now() < deadline) {
    try {
      out.orders = await refreshOrders(db, { sp, profileId, timeZone, fromDate: ordersFrom, toDate: today, now, deadline });
    } catch (err) {
      out.errors.push(`Orders: ${err.message}`);
    }
    if (now() < deadline) {
      try {
        out.finances = await refreshFinances(db, { sp, profileId, timeZone, fromDate: financesFrom, toDate: today, now, deadline });
      } catch (err) {
        out.errors.push(`Finances: ${err.message}`);
      }
    }
  }

  if (ads && now() < deadline) {
    const adsDeadline = Math.min(deadline, now() + todayAdsMs);
    out.todayAds = await refreshTodayAds(db, { ads, profileId, today, now, deadline: adsDeadline, sleep });
    if (out.todayAds.errors.length) out.errors.push(...out.todayAds.errors);
  }

  return out;
}

function buildFeeLookup(catalogRows, roiRows) {
  const sorted = [...catalogRows].sort(compareCatalogRowsNewestFirst);
  const byAsinSku = new Map();
  const byAsin = new Map();
  const referralByAsin = new Map();
  const overrideByAsin = new Map(roiRows.map(r => [String(r.asin || "").trim().toUpperCase(), optNum(r.expected_fulfillment_fee)]));

  for (const r of sorted) {
    const asin = String(r.asin || "").trim().toUpperCase();
    const sku = String(r.sku || "").trim();
    if (!asin) continue;
    const fba = optNum(r.fba_fee);
    const other = num(r.other_fees);
    const ref = optNum(r.referral_fee);
    const refPrice = optNum(r.fees_price);
    const referralRate = ref != null && refPrice != null && refPrice > 0 ? ref / refPrice : null;

    if (referralRate != null && !referralByAsin.has(asin)) referralByAsin.set(asin, referralRate);
    if (sku && !byAsinSku.has(`${asin}|${sku}`) && (fba != null || referralRate != null)) {
      byAsinSku.set(`${asin}|${sku}`, { fba, other, referralRate });
    }
    if (!byAsin.has(asin) && (fba != null || referralRate != null)) {
      byAsin.set(asin, { fba, other, referralRate });
    }
  }

  return (asinRaw, skuRaw) => {
    const asin = String(asinRaw || "").trim().toUpperCase();
    const sku = String(skuRaw || "").trim();
    const entry = (sku && byAsinSku.get(`${asin}|${sku}`)) || byAsin.get(asin) || null;
    const fbaFee = entry?.fba ?? overrideByAsin.get(asin) ?? null;
    const otherFees = entry?.other ?? 0;
    const referralRate = entry?.referralRate ?? referralByAsin.get(asin) ?? null;
    return {
      asin,
      referralRate: referralRate ?? 0,
      fbaFee: fbaFee ?? 0,
      otherFees,
      hasFees: fbaFee != null || referralRate != null,
    };
  };
}

const accumulateItemCosts = (rows, date, salesField, feeFor, costsByAsin, missingCostsAsins, missingFeesAsins) => {
  let estFees = 0;
  let cogs = 0;
  for (const row of rows || []) {
    const u = num(row.units);
    const s = num(row[salesField]);
    if (!u && !s) continue;
    const fp = feeFor(row.asin, row.sku);
    estFees += s * fp.referralRate + (fp.fbaFee + fp.otherFees) * u;
    if (u <= 0) continue;
    const costRow = costOn(costsByAsin.get(fp.asin) || [], date);
    if (costRow) cogs += u * (num(costRow.production_cost) + num(costRow.freight_cost));
    else if (fp.asin) missingCostsAsins.add(fp.asin);
    if (!fp.hasFees && fp.asin) missingFeesAsins.add(fp.asin);
  }
  return { estFees, cogs };
};

/**
 * Computes the 5 Dashboard period cards (Today, Yesterday, 7 Days, 14 Days, 30 Days)
 * and sync coverage metadata from stored Selling Partner and Amazon Ads tables.
 */
export async function getDashboardSummary(db, { profileId, timeZone = "America/Los_Angeles", now = Date.now }) {
  await migrate(db);
  const today = todayIn(timeZone, now());
  const yesterday = addDays(today, -1);
  const minDate = addDays(today, -30);

  const [
    salesTotalsRes,
    salesItemsRes,
    syncedSalesRes,
    ordersTotalsRes,
    ordersItemsRes,
    financesRes,
    adsDailyRes,
    adsTodayRes,
    adsSyncedDaysRes,
    unsupportedRes,
    catalogRes,
    costsRes,
    roiRes,
    dashSyncRes,
    todayReportsRes,
    histReportsRes,
  ] = await db.batch([
    { sql: "SELECT start_date, ordered_sales, units, order_items, units_refunded FROM sp_sales_traffic_totals WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ?", args: [profileId, minDate, yesterday] },
    { sql: "SELECT start_date, asin, sku, ordered_sales, units FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ?", args: [profileId, minDate, yesterday] },
    { sql: "SELECT start_date, status, synced_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = 'GET_SALES_AND_TRAFFIC_REPORT' AND period = 'DAY' AND start_date BETWEEN ? AND ?", args: [profileId, minDate, yesterday] },
    { sql: "SELECT date, orders, units, sales, promos, synced_at FROM sp_orders_day_totals WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, minDate, today] },
    { sql: "SELECT date, asin, sku, units, sales, promos FROM sp_orders_daily WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, minDate, today] },
    { sql: "SELECT date, refund_units, refund_amount, account_fees, synced_at FROM sp_finances_daily WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, minDate, today] },
    { sql: "SELECT ad_product, date, cost, orders, units, sales FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, minDate, today] },
    { sql: "SELECT ad_product, cost, orders, units, sales, synced_at FROM sp_dashboard_ads_today WHERE profile_id = ? AND date = ?", args: [profileId, today] },
    { sql: "SELECT ad_product, date, synced_at FROM ads_synced_days WHERE profile_id = ? AND date BETWEEN ? AND ?", args: [profileId, minDate, yesterday] },
    { sql: "SELECT ad_product FROM ads_unsupported WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at FROM sp_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT asin, start_date, end_date, production_cost, freight_cost FROM product_costs WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT asin, expected_fulfillment_fee FROM product_roi_settings WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT kind, from_date, to_date, synced_at, last_success_at, error, undated_fee_amount FROM sp_dashboard_sync WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product FROM sp_dashboard_ads_reports WHERE profile_id = ? AND date = ? AND status IN ('PENDING', 'PROCESSING')", args: [profileId, today] },
    { sql: "SELECT ad_product FROM ads_report_requests WHERE profile_id = ? AND status IN ('PENDING', 'PROCESSING')", args: [profileId] },
  ], "read");

  const feeFor = buildFeeLookup(catalogRes.rows, roiRes.rows);
  const costsByAsin = new Map();
  for (const r of costsRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (!asin) continue;
    if (!costsByAsin.has(asin)) costsByAsin.set(asin, []);
    costsByAsin.get(asin).push(r);
  }

  const salesTotalsByDate = new Map(salesTotalsRes.rows.map(r => [r.start_date, r]));
  const salesItemsByDate = new Map();
  for (const r of salesItemsRes.rows) {
    if (!salesItemsByDate.has(r.start_date)) salesItemsByDate.set(r.start_date, []);
    salesItemsByDate.get(r.start_date).push(r);
  }
  const syncedSalesSet = new Set(
    syncedSalesRes.rows.filter(r => r.status === "done" || r.status === "empty").map(r => r.start_date),
  );
  const ordersTotalsByDate = new Map(ordersTotalsRes.rows.map(r => [r.date, r]));
  const ordersItemsByDate = new Map();
  for (const r of ordersItemsRes.rows) {
    if (!ordersItemsByDate.has(r.date)) ordersItemsByDate.set(r.date, []);
    ordersItemsByDate.get(r.date).push(r);
  }
  const financesByDate = new Map(financesRes.rows.map(r => [r.date, r]));

  const adsByDate = new Map();
  const addAdMetrics = (date, r) => {
    const cur = adsByDate.get(date) || { cost: 0, orders: 0, units: 0, sales: 0 };
    cur.cost += num(r.cost);
    cur.orders += num(r.orders);
    cur.units += num(r.units);
    cur.sales += num(r.sales);
    adsByDate.set(date, cur);
  };
  for (const r of adsDailyRes.rows) {
    if (r.date === today && adsTodayRes.rows.length) continue;
    addAdMetrics(r.date, r);
  }
  for (const r of adsTodayRes.rows) addAdMetrics(today, r);

  const missingCostsAsins = new Set();
  const missingFeesAsins = new Set();
  const daily = new Map();
  let salesDays = 0;

  for (let i = 0; i <= 30; i++) {
    const d = addDays(today, -i);
    let sales = 0;
    let orders = 0;
    let units = 0;
    let promos = 0;
    let estFees = 0;
    let cogs = 0;

    const useSalesTraffic = d < today && (salesTotalsByDate.has(d) || syncedSalesSet.has(d));
    const ordersTot = ordersTotalsByDate.get(d);
    if (useSalesTraffic) {
      // Sales & Traffic reports expose totalOrderItems rather than distinct order IDs; keep
      // its order_items together with ordered_sales and units so figures stay from one cutoff.
      salesDays++;
      const tot = salesTotalsByDate.get(d);
      if (tot) {
        sales = num(tot.ordered_sales);
        orders = num(tot.order_items);
        units = num(tot.units);
      }
      if (ordersTot) promos = num(ordersTot.promos);
      ({ estFees, cogs } = accumulateItemCosts(
        salesItemsByDate.get(d),
        d,
        "ordered_sales",
        feeFor,
        costsByAsin,
        missingCostsAsins,
        missingFeesAsins,
      ));
    } else if (ordersTot) {
      if (d < today) salesDays++;
      sales = num(ordersTot.sales);
      orders = num(ordersTot.orders);
      units = num(ordersTot.units);
      promos = num(ordersTot.promos);
      ({ estFees, cogs } = accumulateItemCosts(
        ordersItemsByDate.get(d),
        d,
        "sales",
        feeFor,
        costsByAsin,
        missingCostsAsins,
        missingFeesAsins,
      ));
    }

    const fin = financesByDate.get(d);
    const ads = adsByDate.get(d);
    daily.set(d, {
      sales,
      orders,
      units,
      promos,
      estFees,
      cogs,
      refunds: num(fin?.refund_units),
      refundAmount: num(fin?.refund_amount),
      accountFees: num(fin?.account_fees),
      ppcCost: num(ads?.cost),
      ppcOrders: num(ads?.orders),
      ppcUnits: num(ads?.units),
      ppcSales: num(ads?.sales),
    });
  }

  const periods = PERIOD_DEFS.map(def => {
    const from = addDays(today, def.fromOffset);
    const to = addDays(today, def.toOffset);
    let sales = 0;
    let orders = 0;
    let units = 0;
    let refunds = 0;
    let refundAmount = 0;
    let accountFees = 0;
    let estFees = 0;
    let promos = 0;
    let cogs = 0;
    let ppcCost = 0;
    let ppcOrders = 0;
    let ppcUnits = 0;
    let ppcSales = 0;

    for (let d = from; d <= to; d = addDays(d, 1)) {
      const m = daily.get(d);
      if (!m) continue;
      sales += m.sales;
      orders += m.orders;
      units += m.units;
      refunds += m.refunds;
      refundAmount += m.refundAmount;
      accountFees += m.accountFees;
      estFees += m.estFees;
      promos += m.promos;
      cogs += m.cogs;
      ppcCost += m.ppcCost;
      ppcOrders += m.ppcOrders;
      ppcUnits += m.ppcUnits;
      ppcSales += m.ppcSales;
    }

    const estPayout = round2(sales - estFees - promos - ppcCost + refundAmount);
    const productProfit = estPayout - cogs;
    const overallPl = round2(productProfit + accountFees);

    return {
      key: def.key,
      title: def.title,
      color: def.color,
      from,
      to,
      sales: round2(sales),
      fees: round2(accountFees),
      pl: overallPl,
      orders: [orders, units, refunds],
      ppc: [ppcOrders, ppcUnits],
      ad: ppcCost > 0 ? -round2(ppcCost) : 0,
      payout: estPayout,
      roi: cogs > 0 ? (productProfit / cogs) * 100 : 0,
      margin: sales > 0 ? (productProfit / sales) * 100 : 0,
      acos: ppcSales > 0 ? (ppcCost / ppcSales) * 100 : null,
      tacos: sales > 0 ? (ppcCost / sales) * 100 : null,
    };
  });

  const unsupported = new Set(unsupportedRes.rows.map(r => r.ad_product));
  const supportedAdProducts = AD_PRODUCTS.filter(p => !unsupported.has(p));
  const syncedAdSet = new Set(adsSyncedDaysRes.rows.map(r => `${r.ad_product}|${r.date}`));
  let adsDays = 0;
  for (let d = minDate; d <= yesterday; d = addDays(d, 1)) {
    if (supportedAdProducts.length && supportedAdProducts.every(p => syncedAdSet.has(`${p}|${d}`))) adsDays++;
  }

  const syncByKind = new Map(dashSyncRes.rows.map(r => [r.kind, r]));
  const ordersSync = syncByKind.get("orders");
  const financesSync = syncByKind.get("finances");
  const todayAdsSync = syncByKind.get("today_ads");
  const todayAdsProducts = new Set(adsTodayRes.rows.map(r => r.ad_product));
  const todayAdsSynced = supportedAdProducts.length
    ? supportedAdProducts.every(p => todayAdsProducts.has(p)) && !todayAdsSync?.error
    : Boolean(todayAdsSync && todayAdsSync.to_date === today && !todayAdsSync.error && todayAdsSync.last_success_at);

  let lastSyncedAt = "";
  for (const r of dashSyncRes.rows) {
    if (r.last_success_at && isNewerTimestamp(r.last_success_at, lastSyncedAt)) lastSyncedAt = String(r.last_success_at);
  }
  for (const r of [...syncedSalesRes.rows, ...adsSyncedDaysRes.rows, ...adsTodayRes.rows, ...ordersTotalsRes.rows, ...financesRes.rows]) {
    if (r.synced_at && isNewerTimestamp(r.synced_at, lastSyncedAt)) lastSyncedAt = String(r.synced_at);
  }

  return {
    today,
    yesterday,
    timeZone,
    periods,
    coverage: {
      adsDays,
      expectedAdsDays: 30,
      adsPending: histReportsRes.rows.length > 0,
      todayAdsSynced,
      todayAdsPending: todayReportsRes.rows.length > 0,
      salesDays,
      expectedSalesDays: 30,
      ordersSynced: Boolean(ordersSync && ordersSync.to_date === today && !ordersSync.error && ordersSync.last_success_at),
      financesSynced: Boolean(financesSync && financesSync.to_date === today && !financesSync.error && financesSync.last_success_at),
      financesCovered: Boolean(financesSync && !financesSync.error && financesSync.last_success_at && financesSync.from_date <= minDate && financesSync.to_date >= today),
      missingCostsCount: missingCostsAsins.size,
      missingFeesCount: missingFeesAsins.size,
      undatedFeeAmount: num(financesSync?.undated_fee_amount),
    },
    lastSyncedAt: lastSyncedAt || null,
  };
}

/**
 * Syncs live Orders/Finances/Today-Ads and fills any historical Ads or Sales & Traffic gaps
 * within `budgetMs`, then returns both sync counts and the recomputed dashboard summary.
 */
export async function syncDashboard(db, { sp = null, ads = null, profileId, timeZone = "America/Los_Angeles", now = Date.now, budgetMs = 42_000, sleep = defaultSleep }) {
  const started = now();
  const deadline = started + budgetMs;
  const refresh = await refreshDashboardData(db, {
    sp,
    ads,
    profileId,
    timeZone,
    now,
    deadline,
    sleep,
    todayAdsMs: Math.min(12_000, Math.max(0, deadline - now())),
  });

  const beforeBackfill = await getDashboardSummary(db, { profileId, timeZone, now });
  let adsSummary = null;
  let spSummary = null;

  if (ads && (beforeBackfill.coverage.adsDays < 30 || beforeBackfill.coverage.adsPending)) {
    const adsBudget = Math.max(0, deadline - now() - (sp ? 8_000 : 0));
    if (adsBudget > 1_000) {
      adsSummary = await syncAds({ db, ads, profileId, timeZone, products: AD_PRODUCTS, budgetMs: adsBudget, now, sleep })
        .catch(err => ({ errors: [err.message] }));
    }
  }

  if (sp && (beforeBackfill.coverage.salesDays < 30 || beforeBackfill.coverage.missingFeesCount > 0)) {
    const spBudget = Math.max(0, deadline - now());
    if (spBudget > 1_000) {
      spSummary = await syncSellingPartner({ db, sp, profileId, timeZone, budgetMs: spBudget, maxRequests: 4, now, deadline })
        .catch(err => ({ errors: [err.message] }));
    }
  }

  const dashboard = await getDashboardSummary(db, { profileId, timeZone, now });
  return { ok: true, refresh, ads: adsSummary, sellingPartner: spSummary, dashboard };
}
