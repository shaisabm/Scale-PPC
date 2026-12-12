import { createAdsClient } from "../amazon/ads.js";
import { refreshProducts } from "../ads/products.js";
import { adsConfig } from "../config.js";
import { requireUser } from "../auth.js";
import { getDb, migrate } from "../db.js";
import { addDays, json, todayIn } from "../http.js";
import { round } from "../mcp/lib/metrics.js";
import { HIDDEN_ASINS_SQL, isAsinHidden, toHiddenAsinSet } from "./hidden.js";
import { STOCK_STAGE_MAP, hasNonZeroSettingStocks, resolveSyncedStocks, writeStockLocationsTx } from "./stock-sync.js";
import { createSpClient, hasSpCredentials, spConfig } from "../spapi/client.js";
import { catalogRemaining, knownAsins, refreshCatalog, refreshInventory } from "../spapi/sync.js";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const MAX_STOCK = 9_999_999;
const REFRESH_DEADLINE_MS = 25_000;

const PIPELINE_LABELS = {
  prod: "Production",
  freight: "Freight",
  to3pl: "To 3PL",
  toawd: "To AWD",
  tpl: "3PL",
  tplfba: "3PL to FBA",
};

export const PIPELINE_FIELDS = [
  ["prod", "production"],
  ["freight", "freight"],
  ["to3pl", "to_3pl"],
  ["toawd", "to_awd"],
  ["tpl", "tpl"],
  ["tplfba", "tpl_to_fba"],
];

const hasAdsCreds = (env = process.env) =>
  ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(k => env[k]);

const cleanCount = (value, label) => {
  if (value == null || value === "") return 0;
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) {
    throw new Error(`${label} must be a whole number between 0 and ${MAX_STOCK.toLocaleString("en-US")}.`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_STOCK) {
    throw new Error(`${label} must be a whole number between 0 and ${MAX_STOCK.toLocaleString("en-US")}.`);
  }
  return n;
};

/** Computes payout, stock totals, and payout values for one product row. */
export function computeInventoryRow(row) {
  const price = row.price == null ? null : round(Number(row.price));
  const referralRate = row.referralRate == null ? null : Number(row.referralRate);
  const fbaFee = row.fbaFee == null ? null : Number(row.fbaFee);
  const otherFees = row.otherFees == null ? null : Number(row.otherFees);
  const hasFees = referralRate != null && fbaFee != null && otherFees != null;
  const payout = price != null && hasFees ? round(price - (price * referralRate + fbaFee + otherFees)) : null;

  const prod = Number(row.prod || 0);
  const freight = Number(row.freight || 0);
  const to3pl = Number(row.to3pl || 0);
  const toawd = Number(row.toawd || 0);
  const tpl = Number(row.tpl || 0);
  const tplfba = Number(row.tplfba || 0);
  const inbound = Number(row.inbound || 0);
  const avail = Number(row.avail || 0);
  const transfer = Number(row.transfer || 0);
  const awdToFba = Number(row.awdToFba || 0);
  const awd = Number(row.awd || 0);

  const incomingUnits = prod + freight + to3pl + toawd + tpl + tplfba;
  const inAmazonUnits = inbound + avail + transfer + awdToFba + awd;
  const totalStock = incomingUnits + inAmazonUnits;
  const incomingValue = payout != null && incomingUnits > 0 ? round(incomingUnits * payout) : null;
  const inAmazonValue = payout != null && inAmazonUnits > 0 ? round(inAmazonUnits * payout) : null;
  const totalValue = payout != null && totalStock > 0 ? round((incomingValue || 0) + (inAmazonValue || 0)) : null;

  return {
    ...row,
    price,
    referralRate,
    fbaFee,
    otherFees,
    hasFees,
    payout,
    prod,
    freight,
    to3pl,
    toawd,
    tpl,
    tplfba,
    inbound,
    avail,
    transfer,
    awdToFba,
    awd,
    totalStock,
    incomingValue,
    inAmazonValue,
    totalValue,
  };
}

/** Summarizes inventory counts and payout values across rows, leaving zero-sum columns null. */
export function summarizeInventoryRows(rows) {
  const sumInt = key => {
    const total = rows.reduce((acc, r) => acc + Number(r[key] || 0), 0);
    return total > 0 ? total : null;
  };
  const sumMoney = key => {
    let any = false;
    let total = 0;
    for (const r of rows) {
      if (r[key] == null) continue;
      any = true;
      total += Number(r[key]);
    }
    return any ? round(total) : null;
  };
  return {
    prod: sumInt("prod"),
    freight: sumInt("freight"),
    to3pl: sumInt("to3pl"),
    toawd: sumInt("toawd"),
    tpl: sumInt("tpl"),
    tplfba: sumInt("tplfba"),
    inbound: sumInt("inbound"),
    avail: sumInt("avail"),
    transfer: sumInt("transfer"),
    awdToFba: sumInt("awdToFba"),
    awd: sumInt("awd"),
    totalStock: sumInt("totalStock"),
    incomingValue: sumMoney("incomingValue"),
    inAmazonValue: sumMoney("inAmazonValue"),
    totalValue: sumMoney("totalValue"),
  };
}

const hasImageUrl = v => String(v || "").trim() !== "";

async function readInventoryState(db, { profileId, today }) {
  const start = addDays(today, -30);
  const [catalogRes, latestRes, snapRes, aspRes, adsProdRes, locRes, settingRes] = await db.batch([
    {
      sql: `SELECT asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at
            FROM sp_products WHERE profile_id = ?`,
      args: [profileId],
    },
    { sql: "SELECT MAX(date) AS d FROM sp_inventory WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT date, synced_at FROM sp_inventory_snapshots WHERE profile_id = ? ORDER BY date DESC, synced_at DESC LIMIT 1", args: [profileId] },
    {
      sql: `SELECT asin, SUM(ordered_sales) AS s, SUM(units) AS u
            FROM sp_sales_traffic
            WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ?
            GROUP BY asin`,
      args: [profileId, start, today],
    },
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT * FROM product_stock_locations WHERE profile_id = ?", args: [profileId] },
    {
      sql: `SELECT asin, hidden, preferred_sku, stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba, stocks_updated_at, updated_at
            FROM product_settings WHERE profile_id = ?`,
      args: [profileId],
    },
  ], "read");

  const invDate = latestRes.rows[0]?.d ? String(latestRes.rows[0].d) : null;
  const snapDate = snapRes.rows[0]?.date ? String(snapRes.rows[0].date) : null;
  const snapSyncedAt = snapRes.rows[0]?.synced_at ? String(snapRes.rows[0].synced_at) : null;
  // A newer completed snapshot marker supersedes prior inventory rows even when that snapshot had 0 rows.
  const snapshotDate = snapDate && (!invDate || snapDate >= invDate) ? snapDate : invDate;
  const invRes = snapshotDate
    ? await db.execute({ sql: "SELECT * FROM sp_inventory WHERE profile_id = ? AND date = ?", args: [profileId, snapshotDate] })
    : { rows: [] };

  const invByAsin = new Map();
  let syncedAt = snapshotDate && snapshotDate === snapDate ? snapSyncedAt : null;
  for (const r of invRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(asin)) continue;
    const sku = String(r.sku || "").trim();
    const prev = invByAsin.get(asin) || { sku: "", skus: new Set(), title: "", inbound: 0, avail: 0, transfer: 0, awd: 0 };
    if (sku) prev.skus.add(sku);
    if (!prev.sku && sku) prev.sku = sku;
    if (!prev.title && r.product_name) prev.title = String(r.product_name);
    prev.inbound += Number(r.inbound_shipped || 0) + Number(r.inbound_receiving || 0);
    prev.avail += Number(r.fulfillable || 0);
    prev.transfer += Number(r.fc_transfer || 0);
    prev.awd += Number(r.awd_on_hand || 0);
    invByAsin.set(asin, prev);
    const stamp = r.synced_at ? String(r.synced_at) : null;
    if (stamp && (!syncedAt || stamp > syncedAt)) syncedAt = stamp;
  }

  const catalogRowsByAsin = new Map();
  for (const r of catalogRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(asin)) continue;
    if (!catalogRowsByAsin.has(asin)) catalogRowsByAsin.set(asin, []);
    catalogRowsByAsin.get(asin).push({ ...r, image_url: String(r.image_url || "").trim() });
  }
  const catalog = new Map();
  for (const [asin, list] of catalogRowsByAsin) {
    const activeSkus = invByAsin.get(asin)?.skus;
    const isCurrent = r => activeSkus.has(String(r.sku || "").trim());
    list.sort((a, b) => {
      if (activeSkus?.size) {
        const aCur = isCurrent(a) ? 0 : 1;
        const bCur = isCurrent(b) ? 0 : 1;
        if (aCur !== bCur) return aCur - bCur;
      }
      const aPrice = a.price != null ? 0 : 1;
      const bPrice = b.price != null ? 0 : 1;
      if (aPrice !== bPrice) return aPrice - bPrice;
      const aFees = a.fees_price != null ? 0 : 1;
      const bFees = b.fees_price != null ? 0 : 1;
      if (aFees !== bFees) return aFees - bFees;
      const aSku = a.sku ? 0 : 1;
      const bSku = b.sku ? 0 : 1;
      if (aSku !== bSku) return aSku - bSku;
      return String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
    });
    // Inventory names this ASIN's SKUs but no catalog row is one of them (the catalog refresh has not
    // stored the current SKU yet): a retired offer's price and fees would misvalue the stock, so those
    // rows only lend a title and image, and the row falls back to the inventory SKU and the ASP.
    const retiredOnly = Boolean(activeSkus?.size) && !list.some(isCurrent);
    const best = retiredOnly
      ? { asin, sku: "", title: "", image_url: "", price: null, referral_fee: null, fba_fee: null, other_fees: null, fees_price: null }
      : { ...list[0] };
    for (const other of retiredOnly ? list : list.slice(1)) {
      if (!retiredOnly && !best.sku && other.sku) best.sku = other.sku;
      if (!best.title && other.title) best.title = other.title;
      if (!best.image_url && other.image_url) best.image_url = other.image_url;
    }
    catalog.set(asin, best);
  }

  const aspByAsin = new Map();
  for (const r of aspRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    const u = Number(r.u || 0);
    if (ASIN_RE.test(asin) && u > 0) aspByAsin.set(asin, Number(r.s || 0) / u);
  }

  const adsProd = new Map();
  for (const r of adsProdRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (ASIN_RE.test(asin)) adsProd.set(asin, { title: String(r.title || ""), imageUrl: String(r.image_url || "").trim() });
  }

  const locByAsin = new Map();
  for (const r of locRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (ASIN_RE.test(asin)) locByAsin.set(asin, r);
  }

  const settingsByAsin = new Map();
  const hiddenRows = [];
  const settingStockAsins = [];
  for (const r of settingRes.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(asin)) continue;
    settingsByAsin.set(asin, r);
    if (r.hidden) hiddenRows.push({ asin });
    if (hasNonZeroSettingStocks(r)) settingStockAsins.push(asin);
  }

  const hiddenAsins = toHiddenAsinSet(hiddenRows);
  const candidateAsins = [...new Set([...catalog.keys(), ...invByAsin.keys(), ...locByAsin.keys(), ...settingStockAsins])];
  const allAsins = candidateAsins.filter(asin => !hiddenAsins.has(asin)).sort();
  const hiddenInventoryCount = candidateAsins.length - allAsins.length;
  return { snapshotDate, syncedAt, allAsins, hiddenAsins, hiddenInventoryCount, catalog, invByAsin, aspByAsin, adsProd, locByAsin, settingsByAsin };
}

function buildRows(state) {
  const rows = state.allAsins.map(asin => {
    const cat = state.catalog.get(asin);
    const inv = state.invByAsin.get(asin);
    const ads = state.adsProd.get(asin);
    const loc = state.locByAsin.get(asin);
    const stocks = resolveSyncedStocks(state.settingsByAsin?.get(asin), loc);

    const title = String(cat?.title || ads?.title || inv?.title || "");
    const prefSku = String(state.settingsByAsin?.get(asin)?.preferred_sku || "").trim();
    const defaultSku = String(cat?.sku || inv?.sku || "");
    const sku = prefSku || defaultSku;
    const price = cat?.price != null ? Number(cat.price) : state.aspByAsin.get(asin) ?? null;
    const referralRate = cat?.fees_price && cat?.referral_fee != null
      ? Number(cat.referral_fee) / Number(cat.fees_price)
      : null;
    const fbaFee = cat?.fba_fee != null ? Number(cat.fba_fee) : null;
    const otherFees = cat?.other_fees != null ? Number(cat.other_fees) : null;
    const hasImage = Boolean(ads?.imageUrl || cat?.image_url);

    return computeInventoryRow({
      asin,
      sku,
      defaultSku,
      title,
      image: hasImage ? `/api/ads/product-image?asin=${encodeURIComponent(asin)}` : null,
      price,
      referralRate,
      fbaFee,
      otherFees,
      prod: stocks.production,
      freight: stocks.inbound,
      to3pl: stocks.inboundTo3pl,
      toawd: stocks.inboundToAwd,
      tpl: stocks.tpl,
      tplfba: stocks.tplToFba,
      inbound: inv?.inbound || 0,
      avail: inv?.avail || 0,
      transfer: inv?.transfer || 0,
      awdToFba: 0,
      awd: inv?.awd || 0,
    });
  });

  rows.sort((a, b) => (b.totalStock - a.totalStock) || (b.avail - a.avail) || a.asin.localeCompare(b.asin));
  return rows;
}

/** Loads current Inventory Value rows and totals from Turso (filling missing images via Ads metadata when available). */
export async function getInventoryValue(db, { profileId, today = todayIn("America/Los_Angeles"), ads, hasSpCreds = hasSpCredentials() } = {}) {
  await migrate(db);
  let state = await readInventoryState(db, { profileId, today });
  const missingImages = state.allAsins.filter(asin => !state.adsProd.get(asin)?.imageUrl && !state.catalog.get(asin)?.image_url);
  if (ads && missingImages.length) {
    let stored = 0;
    try {
      await refreshProducts(db, ads, profileId, new Date().toISOString(), {
        timeoutMs: 4000, missingImageOnly: true, extraOnly: true, extraAsins: missingImages, excludeAsins: state.hiddenAsins, onStored: n => { stored += n; },
      });
    } catch {
      // Missing thumbnails are non-fatal; any earlier pages stored in Turso are still read below.
    }
    // A lookup that stored nothing (every candidate cooling down, or Amazon returned none) changes no row.
    if (stored > 0) {
      try {
        state = await readInventoryState(db, { profileId, today });
      } catch {
        // Retain prior snapshot if reread fails.
      }
    }
  }
  const rows = buildRows(state);
  return {
    snapshotDate: state.snapshotDate,
    syncedAt: state.syncedAt,
    hasSpCreds,
    rows,
    hiddenAsins: [...state.hiddenAsins].sort(),
    hiddenInventoryCount: state.hiddenInventoryCount,
    totals: summarizeInventoryRows(rows),
  };
}

const STOCK_LOCATION_ASINS_SQL = `SELECT asin FROM product_stock_locations WHERE profile_id = ?
  UNION SELECT asin FROM product_settings WHERE profile_id = ?
    AND (stock_production > 0 OR stock_inbound > 0 OR stock_inbound_3pl > 0 OR stock_inbound_awd > 0 OR stock_3pl > 0 OR stock_3pl_fba > 0)`;
const CATALOG_CANDIDATE_ASINS_SQL = `${STOCK_LOCATION_ASINS_SQL}
  UNION SELECT DISTINCT asin FROM sp_products WHERE profile_id = ?`;
const normAsin = v => String(v || "").trim().toUpperCase();
const mergeAsins = (...lists) => [...new Set(lists.flat().map(normAsin))].filter(a => ASIN_RE.test(a)).sort();

/**
 * Refresh's candidates for the Ads image lookup: the known ASINs plus products entered only through
 * manual stock counts (on the grid but in none of the synced tables), skipping any that already have
 * an Ads or catalog image, as the page load does.
 */
async function missingImageAsins(db, profileId, knownList, hiddenAsins = new Set()) {
  const [stockRes, imagedRes] = await db.batch([
    { sql: STOCK_LOCATION_ASINS_SQL, args: [profileId, profileId] },
    {
      sql: `SELECT asin, image_url FROM sp_products WHERE profile_id = ? AND image_url <> ''
            UNION ALL SELECT asin, image_url FROM ads_products WHERE profile_id = ? AND image_url <> ''`,
      args: [profileId, profileId],
    },
  ], "read");
  const imaged = new Set(imagedRes.rows.filter(r => hasImageUrl(r.image_url)).map(r => normAsin(r.asin)));
  return mergeAsins(knownList, stockRes.rows.map(r => r.asin)).filter(a => !imaged.has(a) && !hiddenAsins.has(a));
}

/** Runs a read-only SP-API inventory & catalog refresh plus Ads image lookup, then returns updated rows. */
export async function refreshInventoryValue(db, { sp, ads, profileId, adsProfileId = profileId, today = todayIn("America/Los_Angeles"), at = new Date().toISOString(), deadline = Infinity } = {}) {
  await migrate(db);
  const errors = [];
  const timeUp = () => Date.now() + 2000 >= deadline;

  if (timeUp()) {
    errors.push("Inventory refresh reached the time limit.");
  } else {
    try {
      await refreshInventory(db, sp, profileId, today, at, { timeUp });
    } catch (err) {
      errors.push(`Inventory: ${err.message}`);
    }
  }
  let asins = [];
  let hiddenAsins = null;
  const [catalogRes, hiddenRes] = await Promise.allSettled([
    Promise.all([
      knownAsins(db, profileId, adsProfileId),
      db.execute({ sql: CATALOG_CANDIDATE_ASINS_SQL, args: [profileId, profileId, profileId] }),
    ]),
    db.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] }),
  ]);
  if (hiddenRes.status === "fulfilled") {
    hiddenAsins = toHiddenAsinSet(hiddenRes.value.rows);
  } else {
    errors.push(`Catalog: ${hiddenRes.reason.message}`);
  }
  if (catalogRes.status === "fulfilled") {
    const [known, extraRes] = catalogRes.value;
    if (hiddenAsins) {
      asins = mergeAsins(known, extraRes.rows.map(r => r.asin)).filter(a => !hiddenAsins.has(a));
    }
  } else {
    errors.push(`Catalog: ${catalogRes.reason.message}`);
  }
  if (asins.length) {
    if (timeUp()) {
      errors.push("Catalog refresh reached the time limit; remaining products can be refreshed again.");
    } else {
      try {
        const due = await catalogRemaining(db, profileId, today, asins);
        const dueSet = new Set(due);
        const orderedAsins = [...due, ...asins.filter(a => !dueSet.has(a))];
        const { errors: catErrors, complete } = await refreshCatalog(db, sp, profileId, today, orderedAsins, at, {
          timeUp,
          shouldSkip: asin => isAsinHidden(db, profileId, asin),
        });
        errors.push(...catErrors);
        if (!complete && timeUp()) errors.push("Catalog refresh reached the time limit; remaining products can be refreshed again.");
      } catch (err) {
        errors.push(`Catalog: ${err.message}`);
      }
    }
  }
  const remainingAdsMs = () => (deadline === Infinity ? 5000 : Math.min(5000, Math.floor(deadline - Date.now() - 2000)));
  if (ads && hiddenAsins && remainingAdsMs() >= 250) {
    try {
      const imageAsins = await missingImageAsins(db, profileId, asins, hiddenAsins);
      const adsBudgetMs = remainingAdsMs();
      if (imageAsins.length && adsBudgetMs >= 250) {
        await refreshProducts(db, ads, profileId, at, {
          signal: AbortSignal.timeout(adsBudgetMs),
          missingImageOnly: true,
          extraOnly: true,
          extraAsins: imageAsins,
          excludeAsins: hiddenAsins,
        });
      }
    } catch {
      // Non-fatal; catalog images or placeholders are still used.
    }
  }

  const result = await getInventoryValue(db, { profileId, today, hasSpCreds: true });
  return {
    ...result,
    ...(errors.length ? { warning: `Some product data could not be refreshed (${errors[0]}). Showing stored data.` } : {}),
  };
}

/** Validates and stores supplied manual pipeline stock counts per ASIN in Turso atomically. */
export async function saveProductStockLocations(db, { profileId, asin, locations, at = new Date().toISOString() }) {
  const cleanAsin = String(asin || "").trim().toUpperCase();
  if (!ASIN_RE.test(cleanAsin)) throw new Error("Choose a valid 10-character ASIN.");
  const supplied = [];
  const values = {};
  for (const [key, col] of PIPELINE_FIELDS) {
    const has = locations && Object.prototype.hasOwnProperty.call(locations, key) && locations[key] !== undefined;
    if (has) {
      values[key] = cleanCount(locations[key], PIPELINE_LABELS[key]);
      supplied.push([key, col]);
    } else {
      values[key] = 0;
    }
  }
  await migrate(db);
  const locStmt = {
    sql: "SELECT production, freight, to_3pl, to_awd, tpl, tpl_to_fba, updated_at FROM product_stock_locations WHERE profile_id = ? AND asin = ?",
    args: [profileId, cleanAsin],
  };
  const setStmt = {
    sql: "SELECT stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba, updated_at, stocks_updated_at FROM product_settings WHERE profile_id = ? AND asin = ?",
    args: [profileId, cleanAsin],
  };
  let merged;
  if (!supplied.length) {
    const [locRes, setRes] = await db.batch([locStmt, setStmt], "read");
    merged = resolveSyncedStocks(setRes.rows[0], locRes.rows[0]);
  } else {
    const suppliedKeys = new Set(supplied.map(([k]) => k));
    const tx = await db.transaction("write");
    try {
      const [locRes, setRes] = await Promise.all([tx.execute(locStmt), tx.execute(setStmt)]);
      merged = resolveSyncedStocks(setRes.rows[0], locRes.rows[0]);
      for (const stage of STOCK_STAGE_MAP) {
        if (suppliedKeys.has(stage.invKey)) merged[stage.key] = values[stage.invKey];
      }
      await writeStockLocationsTx(tx, { profileId, asin: cleanAsin, stocks: merged, at });
      await tx.execute({
        sql: `INSERT INTO product_settings (profile_id, asin, stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba, stocks_updated_at, settings_version, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                stock_production = excluded.stock_production,
                stock_inbound = excluded.stock_inbound,
                stock_inbound_3pl = excluded.stock_inbound_3pl,
                stock_inbound_awd = excluded.stock_inbound_awd,
                stock_3pl = excluded.stock_3pl,
                stock_3pl_fba = excluded.stock_3pl_fba,
                stocks_updated_at = excluded.stocks_updated_at,
                settings_version = product_settings.settings_version + 1,
                updated_at = excluded.updated_at`,
        args: [profileId, cleanAsin, ...STOCK_STAGE_MAP.map(s => merged[s.key]), at, at],
      });
      await tx.commit();
    } catch (err) {
      await tx.rollback().catch(() => {});
      throw err;
    } finally {
      tx.close();
    }
  }
  return {
    asin: cleanAsin,
    ...Object.fromEntries(STOCK_STAGE_MAP.map(s => [s.invKey, Number(merged[s.key] || 0)])),
  };
}

function sameOriginError(request, reqUrl) {
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((origin && origin !== reqUrl.origin) || (!origin && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
    return json({ error: "Cross-origin requests are forbidden." }, 403);
  }
  return null;
}

/** HTTP handler for /api/products (mounted in api/[route].js). */
export async function handleProductsRoute(request) {
  const denied = requireUser(request);
  if (denied) return denied;

  const reqUrl = new URL(request.url);
  const view = reqUrl.searchParams.get("view") || "inventory-value";
  if (view !== "inventory-value") return json({ error: "Unknown products view." }, 404);

  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  const timeZone = process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles";
  const today = todayIn(timeZone);
  const db = getDb();

  if (request.method === "GET") {
    const ads = hasAdsCreds() ? createAdsClient(adsConfig()) : undefined;
    return json(await getInventoryValue(db, { profileId, today, ads, hasSpCreds: hasSpCredentials() }));
  }

  const crossOrigin = sameOriginError(request, reqUrl);
  if (crossOrigin) return crossOrigin;

  if (request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (body?.action !== "refresh") return json({ error: "Unsupported action." }, 400);
    if (!hasSpCredentials()) return json({ error: "Selling Partner API is not configured." }, 500);
    const deadline = Date.now() + REFRESH_DEADLINE_MS;
    const sp = createSpClient(spConfig(), { deadline });
    const ads = hasAdsCreds() ? createAdsClient(adsConfig()) : undefined;
    return json(await refreshInventoryValue(db, { sp, ads, profileId, today, deadline }));
  }

  if (request.method === "PUT") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "Invalid request body." }, 400);
    try {
      const saved = await saveProductStockLocations(db, { profileId, asin: body.asin, locations: body });
      return json(saved);
    } catch (err) {
      return json({ error: err.message }, 400);
    }
  }

  return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST, PUT" });
}
