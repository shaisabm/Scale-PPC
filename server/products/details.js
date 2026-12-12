import { createAdsClient } from "../amazon/ads.js";
import { pickProductImage, refreshProducts } from "../ads/products.js";
import { requireUser } from "../auth.js";
import { adsConfig } from "../config.js";
import { getDb, migrate } from "../db.js";
import { addDays, isoDate, json, todayIn } from "../http.js";
import { costOn } from "../mcp/lib/products.js";
import { HIDDEN_ASINS_SQL, isAsinHidden, toHiddenAsinSet } from "./hidden.js";
import { parseCartonFields, parsePackageDimensions } from "./package.js";
import { STOCK_STAGE_MAP, cmpTsDesc, nextStockSyncState, resolveSyncedStocks, writeStockLocationsTx } from "./stock-sync.js";
import { createSpClient, hasSpCredentials, spConfig } from "../spapi/client.js";
import { catalogAsins, refreshCatalog, refreshInventory, roiRevisionStmt } from "../spapi/sync.js";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const MAX_ADS_IMAGE_HYDRATION_ATTEMPTS = 3;
const ADS_HYDRATION_LEASE_MS = 15_000;
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const hasAdsCreds = (env = process.env) => ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(k => env[k]);
const formatSettingsVersion = (rev, ts) => {
  const n = Number(rev || 0);
  const stamp = String(ts || "");
  return n === 0 && !stamp ? "" : `${n}:${stamp}`;
};

export class ProductInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "ProductInputError";
    this.status = status;
  }
}

const normalizeAsin = raw => {
  const asin = String(raw || "").trim().toUpperCase();
  if (!ASIN_RE.test(asin)) throw new ProductInputError("Choose a valid 10-character ASIN.");
  return asin;
};

const cents = value => {
  const n = Number(value);
  const rounded = Math.round(Number(`${n}e2`));
  return Number.isFinite(rounded) ? Number(`${rounded}e-2`) : Math.round(n * 100) / 100;
};

const parseCost = (raw, label) => {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "number" && typeof raw !== "string") throw new ProductInputError(`${label} must be a number.`);
  if (typeof raw === "string" && raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new ProductInputError(`${label} must be 0 or greater.`);
  if (n > 1_000_000_000) throw new ProductInputError(`${label} is too large.`);
  const out = cents(n);
  if (!Number.isFinite(out)) throw new ProductInputError(`${label} is too large.`);
  return out;
};

const parseLeadTime = (raw, label) => {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "number" && typeof raw !== "string") throw new ProductInputError(`${label} must be a whole number of days.`);
  if (typeof raw === "string" && raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 3650) throw new ProductInputError(`${label} must be a whole number between 0 and 3650 days.`);
  return n;
};

// Units at each stage before Amazon's FBA stock: [payload key, column, label].
const STOCK_FIELDS = STOCK_STAGE_MAP.map(s => [s.key, s.settingsCol, s.label]);

/** A partial stock edit: whole numbers of 0 or more for the stages it names (blank is 0). */
const parseStocks = raw => {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ProductInputError("Stock values must be an object.");
  const known = new Set(STOCK_FIELDS.map(([key]) => key));
  const badKey = Object.keys(raw).find(key => !known.has(key));
  if (badKey !== undefined) throw new ProductInputError(`Unknown stock field: ${badKey}.`);
  const out = {};
  for (const [key, , label] of STOCK_FIELDS) {
    if (!has(raw, key)) continue;
    const v = typeof raw[key] === "string" ? raw[key].trim() : raw[key];
    if (v === null || v === "") {
      out[key] = 0;
      continue;
    }
    // Text must be digits: Number() would round "1.00000000000000001" to a whole 1.
    const n = typeof v === "number" ? v : typeof v === "string" && /^\+?\d+$/.test(v) ? Number(v) : NaN;
    if (!Number.isSafeInteger(n) || n < 0) throw new ProductInputError(`${label} stock must be a whole number of 0 or more.`);
    out[key] = n;
  }
  return out;
};

/** An mcp_change_log row for a change made on the Products pages. */
const changeLogStmt = (profileId, asin, field, oldValue, newValue, at) => ({
  sql: `INSERT INTO mcp_change_log (profile_id, changed_at, source, actor, tool, ad_product, entity_type, entity_id, entity_name, campaign_id, ad_group_id, field, old_value, new_value, details, change_set_id)
        VALUES (?, ?, 'app', 'Seller Portal', 'products', '', 'product', ?, ?, '', '', ?, ?, ?, NULL, NULL)`,
  args: [profileId, at, asin, asin, field, oldValue == null ? null : JSON.stringify(oldValue), newValue == null ? null : JSON.stringify(newValue)],
});

/** The catalog's unit package as `packageDimensions` (inches, or null) and `unitWeight` (pounds). */
const unitPackage = raw => {
  const pkg = parsePackageDimensions(raw);
  const dims = pkg.length != null && pkg.width != null && pkg.height != null ? { length: pkg.length, width: pkg.width, height: pkg.height } : null;
  return { packageDimensions: dims, unitWeight: pkg.weight };
};

const parseText = (raw, label, maxLen) => {
  if (raw === undefined) return undefined;
  if (raw === null) return "";
  if (typeof raw !== "string") throw new ProductInputError(`${label} must be text.`);
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) throw new ProductInputError(`${label} must be at most ${maxLen} characters.`);
  return trimmed;
};

const validDate = (raw, label, { required = false } = {}) => {
  if (raw === undefined) {
    if (required) throw new ProductInputError(`${label} is required.`);
    return undefined;
  }
  const s = String(raw || "").trim();
  if (!s) {
    if (required) throw new ProductInputError(`${label} is required.`);
    return "";
  }
  if (!isoDate(s)) throw new ProductInputError(`${label} must be a valid date (YYYY-MM-DD).`);
  return s;
};

async function refreshAfterMutation(db, profileId, asin, today, { includeHidden = true } = {}) {
  try {
    const state = await listProducts(db, profileId, { today, includeHidden });
    return { saved: true, ...state, product: state.products.find(p => p.asin === asin) || null };
  } catch (err) {
    return { saved: true, refreshFailed: true, refreshError: err.message };
  }
}

function resolveParentAsin(asin, spRows = [], salesRows = []) {
  const authoritative = spRows.filter(r => String(r.updated_at || "") !== "");
  if (authoritative.length) {
    authoritative.sort((a, b) => {
      const tCmp = cmpTsDesc(a.updated_at, b.updated_at);
      if (tCmp) return tCmp;
      const pa = String(a.parent_asin || "").trim().toUpperCase();
      const pb = String(b.parent_asin || "").trim().toUpperCase();
      const validA = pa && pa !== asin ? 0 : 1;
      const validB = pb && pb !== asin ? 0 : 1;
      if (validA !== validB) return validA - validB;
      const skuA = String(a.sku || "").trim() ? 0 : 1;
      const skuB = String(b.sku || "").trim() ? 0 : 1;
      return skuA - skuB || String(a.sku || "").localeCompare(String(b.sku || ""));
    });
    const top = String(authoritative[0].parent_asin || "").trim().toUpperCase();
    return top && top !== asin ? top : "";
  }
  const salesSorted = [...salesRows].sort((a, b) =>
    cmpTsDesc(a.latest_date ?? a.start_date, b.latest_date ?? b.start_date)
  );
  for (const r of salesSorted) {
    const p = String(r.parent_asin || "").trim().toUpperCase();
    if (p && p !== asin) return p;
  }
  return "";
}

async function parentAsinFor(db, profileId, asin) {
  const [spRes, stRes] = await Promise.all([
    db.execute({
      sql: "SELECT sku, parent_asin, updated_at FROM sp_products WHERE profile_id = ? AND asin = ?",
      args: [profileId, asin],
    }),
    db.execute({
      sql: `SELECT parent_asin, MAX(start_date) AS latest_date FROM sp_sales_traffic
            WHERE profile_id = ? AND asin = ? AND parent_asin <> '' AND parent_asin <> ?
            GROUP BY parent_asin ORDER BY latest_date DESC LIMIT 1`,
      args: [profileId, asin, asin],
    }),
  ]);
  return resolveParentAsin(asin, spRes.rows, stRes.rows);
}

/**
 * Lists all known products for a seller profile with status, SKUs, parent ASIN, images,
 * user-managed product settings, default costs, and dated landing cost schedules.
 */
export async function listProducts(db, profileId, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), includeHidden = true, asin = null } = {}) {
  await migrate(db);
  const targetAsin = asin != null ? normalizeAsin(asin) : null;
  const asinClause = targetAsin ? "asin = ?" : "asin <> ''";
  const asinArgs = targetAsin ? [profileId, targetAsin] : [profileId];
  const [spRows, invRows, invSnapRows, salesRows, adsProdRows, productAdRows, adsDailyRows, costRows, settingRows, parentRows, spStatusRows, cartonRows, locRows, invLatestRows] = await db.batch([
    {
      sql: `SELECT asin, sku, parent_asin, title, price, image_url, status, status_updated_at, package, updated_at
            FROM sp_products WHERE profile_id = ? AND ${asinClause}
            ORDER BY updated_at DESC, CASE WHEN sku = '' THEN 1 ELSE 0 END, sku ASC`,
      args: asinArgs,
    },
    {
      sql: `SELECT asin, sku, product_name, date, total, synced_at
            FROM sp_inventory WHERE profile_id = ? AND ${asinClause}
            ORDER BY date DESC, total DESC, sku ASC`,
      args: asinArgs,
    },
    {
      sql: "SELECT date FROM sp_inventory_snapshots WHERE profile_id = ? ORDER BY date DESC LIMIT 1",
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, parent_asin, MAX(start_date) AS latest_date
            FROM sp_sales_traffic WHERE profile_id = ? AND ${asinClause}
            GROUP BY asin, sku, parent_asin
            ORDER BY latest_date DESC`,
      args: asinArgs,
    },
    {
      sql: `SELECT asin, title, image_url, updated_at FROM ads_products WHERE profile_id = ? AND ${asinClause}`,
      args: asinArgs,
    },
    {
      sql: `SELECT asin, sku, state, synced_at
            FROM ads_product_ads WHERE profile_id = ? AND ${asinClause}
            ORDER BY CASE state WHEN 'enabled' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, synced_at DESC`,
      args: asinArgs,
    },
    {
      sql: `SELECT DISTINCT asin FROM ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND ${asinClause}`,
      args: asinArgs,
    },
    {
      sql: `SELECT asin, start_date, end_date, production_cost, freight_cost, updated_at
            FROM product_costs WHERE profile_id = ? AND ${asinClause}
            ORDER BY asin ASC, start_date DESC`,
      args: asinArgs,
    },
    {
      sql: `SELECT * FROM product_settings WHERE profile_id = ? AND ${asinClause}`,
      args: asinArgs,
    },
    targetAsin
      ? {
        sql: `SELECT parent_asin, short_name, updated_at FROM parent_product_settings
              WHERE profile_id = ? AND parent_asin IN (
                SELECT DISTINCT UPPER(TRIM(parent_asin)) FROM sp_products WHERE profile_id = ? AND asin = ? AND parent_asin <> ''
                UNION SELECT DISTINCT UPPER(TRIM(parent_asin)) FROM sp_sales_traffic WHERE profile_id = ? AND asin = ? AND parent_asin <> ''
              )`,
        args: [profileId, profileId, targetAsin, profileId, targetAsin],
      }
      : {
        sql: "SELECT parent_asin, short_name, updated_at FROM parent_product_settings WHERE profile_id = ? AND parent_asin <> ''",
        args: [profileId],
      },
    {
      sql: `SELECT asin, status, updated_at FROM sp_product_statuses WHERE profile_id = ? AND ${asinClause} AND status <> ''`,
      args: asinArgs,
    },
    {
      sql: `SELECT asin, length_in, width_in, height_in, weight_lb, units_per_carton, updated_at FROM product_cartons WHERE profile_id = ? AND ${asinClause}`,
      args: asinArgs,
    },
    {
      sql: `SELECT asin, production, freight, to_3pl, to_awd, tpl, tpl_to_fba, updated_at FROM product_stock_locations WHERE profile_id = ? AND ${asinClause}`,
      args: asinArgs,
    },
    ...(targetAsin ? [{
      sql: "SELECT COALESCE(MAX(date), '') AS date FROM sp_inventory WHERE profile_id = ? AND asin <> ''",
      args: [profileId],
    }] : []),
  ], "read");

  const productsByAsin = new Map();
  const ensure = rawAsin => {
    const asin = String(rawAsin || "").trim().toUpperCase();
    if (!ASIN_RE.test(asin)) return null;
    let entry = productsByAsin.get(asin);
    if (!entry) {
      entry = {
        asin,
        _catalogRows: [],
        _salesRows: [],
        skus: [],
        _skuSet: new Set(),
        title: "",
        price: null,
        adsImages: [],
        spImages: [],
        explicitStatus: "",
        explicitStatusAt: "",
        hasInventory: false,
        hasOffer: false,
        hasActiveAd: false,
        updatedAt: "",
        costs: [],
        packageRaw: null,
      };
      productsByAsin.set(asin, entry);
    }
    return entry;
  };
  const addSku = (entry, rawSku) => {
    const sku = String(rawSku || "").trim();
    if (!sku || entry._skuSet.has(sku)) return;
    entry._skuSet.add(sku);
    entry.skus.push(sku);
  };
  const bumpUpdated = (entry, ts) => {
    const val = String(ts || "");
    if (val && cmpTsDesc(val, entry.updatedAt) < 0) entry.updatedAt = val;
  };
  const applyStatus = (entry, rawStatus, rawObsAt) => {
    const status = String(rawStatus || "");
    if (!status) return;
    const obsAt = String(rawObsAt || "");
    bumpUpdated(entry, obsAt);
    if (!entry.explicitStatus || (obsAt && (!entry.explicitStatusAt || cmpTsDesc(obsAt, entry.explicitStatusAt) < 0))) {
      entry.explicitStatus = status;
      entry.explicitStatusAt = obsAt;
    }
  };

  for (const r of spRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    e._catalogRows.push({ sku: r.sku, parent_asin: r.parent_asin, updated_at: r.updated_at });
    if (!e.title && r.title) e.title = String(r.title);
    if (e.price == null && r.price != null && Number.isFinite(Number(r.price))) e.price = Number(r.price);
    if (r.image_url) e.spImages.push(String(r.image_url));
    if (!e.packageRaw && r.package) e.packageRaw = r.package;
    applyStatus(e, r.status, r.status_updated_at || r.updated_at);
    if (String(r.sku || "").trim() && r.price != null) e.hasOffer = true;
    bumpUpdated(e, r.updated_at);
  }
  const latestRowDate = targetAsin ? String(invLatestRows?.rows[0]?.date || "") : String(invRows.rows[0]?.date || "");
  const latestSnapDate = String(invSnapRows.rows[0]?.date || "");
  const latestInvDate = latestSnapDate > latestRowDate ? latestSnapDate : latestRowDate;
  for (const r of invRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    if (!e.title && r.product_name) e.title = String(r.product_name);
    if (latestInvDate && r.date === latestInvDate && Number(r.total) > 0) e.hasInventory = true;
    bumpUpdated(e, r.synced_at);
  }
  for (const r of salesRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    e._salesRows.push({ parent_asin: r.parent_asin, latest_date: r.latest_date });
  }
  for (const r of adsProdRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    if (!e.title && r.title) e.title = String(r.title);
    if (r.image_url) e.adsImages.push(String(r.image_url));
    bumpUpdated(e, r.updated_at);
  }
  for (const r of productAdRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    if (r.state === "enabled") e.hasActiveAd = true;
  }
  for (const r of adsDailyRows.rows) ensure(r.asin);
  for (const r of spStatusRows.rows) {
    const e = productsByAsin.get(String(r.asin || "").trim().toUpperCase());
    if (!e) continue;
    applyStatus(e, r.status, r.updated_at);
  }

  const settingsMap = new Map();
  for (const r of settingRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    settingsMap.set(e.asin, r);
    e.defaultSku ??= e.skus[0] || "";
    if (r.preferred_sku) addSku(e, r.preferred_sku);
    bumpUpdated(e, r.updated_at);
  }
  const parentMap = new Map(parentRows.rows.map(r => [String(r.parent_asin).trim().toUpperCase(), r]));
  const cartonMap = new Map();
  for (const r of cartonRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    cartonMap.set(e.asin, r);
    bumpUpdated(e, r.updated_at);
  }
  const locMap = new Map();
  for (const r of locRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    locMap.set(e.asin, r);
    bumpUpdated(e, r.updated_at);
  }
  const numOrNull = v => (v != null ? Number(v) : null);
  for (const r of costRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    e.costs.push(r);
    bumpUpdated(e, r.updated_at);
  }

  let latestUpdate = "";
  const products = [];
  for (const e of productsByAsin.values()) {
    const s = settingsMap.get(e.asin);
    const hidden = Boolean(s?.hidden);
    const parentAsin = resolveParentAsin(e.asin, e._catalogRows, e._salesRows);
    const parentSetting = parentAsin ? parentMap.get(parentAsin) : null;
    if (parentSetting?.updated_at && cmpTsDesc(parentSetting.updated_at, e.updatedAt) < 0) {
      e.updatedAt = String(parentSetting.updated_at);
    }
    if (e.updatedAt && cmpTsDesc(e.updatedAt, latestUpdate) < 0) latestUpdate = e.updatedAt;
    if (!includeHidden && hidden) continue;

    const defCost = e.costs.find(c => !c.start_date) || null;
    const datedRaw = e.costs.filter(c => Boolean(c.start_date)).sort((a, b) => b.start_date.localeCompare(a.start_date));
    const activeDated = costOn(datedRaw, today);
    const preferredSku = String(s?.preferred_sku || "").trim() || e.skus[0] || "";
    const status = e.explicitStatus || (e.hasInventory || e.hasOffer || e.hasActiveAd ? "Active" : "Inactive");
    const obsolete = Boolean(s?.obsolete);
    const validImg = pickProductImage(e.adsImages, e.spImages);

    products.push({
      asin: e.asin,
      parentAsin,
      status,
      obsolete,
      obsoleteDisplay: obsolete ? "True" : "False",
      image: validImg ? `/api/ads/product-image?asin=${encodeURIComponent(e.asin)}` : null,
      price: e.price,
      title: e.title,
      preferredSku,
      defaultSku: e.defaultSku ?? (e.skus[0] || ""),
      // The stored override alone (preferredSku falls back to the first known SKU), for editors.
      preferredSkuSetting: String(s?.preferred_sku || "").trim(),
      skus: preferredSku && !e.skus.includes(preferredSku) ? [preferredSku, ...e.skus] : e.skus,
      shortName: String(s?.short_name || ""),
      parentShortName: parentAsin ? String(parentSetting?.short_name || "") : "",
      productionCost: defCost?.production_cost != null ? Number(defCost.production_cost) : null,
      freightCost: defCost?.freight_cost != null ? Number(defCost.freight_cost) : null,
      customProductionCost: activeDated?.production_cost != null ? Number(activeDated.production_cost) : null,
      customFreightCost: activeDated?.freight_cost != null ? Number(activeDated.freight_cost) : null,
      productionLeadTime: s?.production_lead_time != null ? Number(s.production_lead_time) : null,
      freightLeadTime: s?.freight_lead_time != null ? Number(s.freight_lead_time) : null,
      note: String(s?.note || ""),
      hidden,
      // When this product's settings, default cost or carton last changed; an editor sends it back as
      // expectedVersion so a save made from an older view is refused.
      settingsVersion: formatSettingsVersion(
        s?.settings_version,
        [s?.updated_at, defCost?.updated_at, cartonMap.get(e.asin)?.updated_at, locMap.get(e.asin)?.updated_at].map(v => String(v || "")).reduce((a, b) => (b > a ? b : a), ""),
      ),
      stocks: resolveSyncedStocks(s, locMap.get(e.asin)),
      carton: {
        length: numOrNull(cartonMap.get(e.asin)?.length_in),
        width: numOrNull(cartonMap.get(e.asin)?.width_in),
        height: numOrNull(cartonMap.get(e.asin)?.height_in),
        weight: numOrNull(cartonMap.get(e.asin)?.weight_lb),
        unitsPerCarton: numOrNull(cartonMap.get(e.asin)?.units_per_carton),
      },
      ...unitPackage(e.packageRaw),
      landingCosts: datedRaw.map(c => ({
        startDate: String(c.start_date),
        endDate: String(c.end_date || ""),
        productionCost: c.production_cost != null ? Number(c.production_cost) : null,
        freightCost: c.freight_cost != null ? Number(c.freight_cost) : null,
      })),
    });
  }

  products.sort((a, b) => {
    const statusCmp = (a.status === "Active" ? 0 : 1) - (b.status === "Active" ? 0 : 1);
    if (statusCmp) return statusCmp;
    const obsCmp = Number(a.obsolete) - Number(b.obsolete);
    if (obsCmp) return obsCmp;
    const priceA = a.price ?? -Infinity, priceB = b.price ?? -Infinity;
    if (priceA !== priceB) return priceB - priceA;
    return a.asin.localeCompare(b.asin);
  });

  return { products, updatedAt: latestUpdate || null };
}

/**
 * Updates user-editable settings and/or default unit costs for a product ASIN.
 * Clearing both default production and freight costs deletes the default row from product_costs
 * so MCP unit-economics tools keep treating unset costs as unknown.
 */
export async function updateProduct(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), at = new Date().toISOString(), includeHidden = true } = {}) {
  await migrate(db);
  if (!input || typeof input !== "object") throw new ProductInputError("Invalid update payload.");
  const asin = normalizeAsin(input.asin);

  const obsolete = has(input, "obsolete") ? Boolean(input.obsolete) : undefined;
  const preferredSku = parseText(input.preferredSku, "Preferred SKU", 100);
  const shortName = parseText(input.shortName, "Short name", 200);
  const parentShortName = parseText(input.parentShortName, "Parent short name", 200);
  const productionCost = parseCost(input.productionCost, "Default production cost");
  const freightCost = parseCost(input.freightCost, "Default freight cost");
  const productionLeadTime = parseLeadTime(input.productionLeadTime, "Production lead time");
  const freightLeadTime = parseLeadTime(input.freightLeadTime, "Freight lead time");
  const note = parseText(input.note, "Note", 1000);
  if (has(input, "hidden") && typeof input.hidden !== "boolean") throw new ProductInputError("Hide must be true or false.");
  const hidden = has(input, "hidden") ? input.hidden : undefined;
  const stocks = parseStocks(input.stocks);
  let carton;
  if (has(input, "carton")) {
    try {
      carton = parseCartonFields(input.carton);
    } catch (err) {
      throw new ProductInputError(err.message);
    }
  }
  const expectedVersion = has(input, "expectedVersion") ? String(input.expectedVersion ?? "") : undefined;
  const hasExpectedParent = has(input, "expectedParentAsin");
  const expectedParentAsin = hasExpectedParent ? String(input.expectedParentAsin || "").trim().toUpperCase() : "";

  let parentAsin = "";
  let committedRev = null;
  const tx = await db.transaction("write");
  try {
    if (expectedVersion !== undefined) {
      const { rows: [current] } = await tx.execute({
        sql: `SELECT COALESCE((SELECT settings_version FROM product_settings WHERE profile_id = ? AND asin = ?), 0) AS rev,
                     COALESCE(MAX(v), '') AS ts FROM (
                SELECT updated_at AS v FROM product_settings WHERE profile_id = ? AND asin = ?
                UNION ALL SELECT updated_at FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ''
                UNION ALL SELECT updated_at FROM product_cartons WHERE profile_id = ? AND asin = ?
                UNION ALL SELECT updated_at FROM product_stock_locations WHERE profile_id = ? AND asin = ?)`,
        args: [profileId, asin, profileId, asin, profileId, asin, profileId, asin, profileId, asin],
      });
      if (formatSettingsVersion(current?.rev, current?.ts) !== expectedVersion) {
        throw new ProductInputError("This product changed since the page loaded. Reload and try again.", 409);
      }
    }
    if (parentShortName !== undefined) {
      parentAsin = await parentAsinFor(tx, profileId, asin);
      if (hasExpectedParent && expectedParentAsin !== parentAsin) {
        throw new ProductInputError("This product's parent ASIN changed since the page loaded. Reload and try again.", 409);
      }
      if (!parentAsin) {
        throw new ProductInputError("Parent short name can only be set when Amazon reports a parent ASIN for this product.");
      }
    }
    // Changes are logged to mcp_change_log in this transaction, one entry per setting that changed.
    const logs = [];
    const logIfChanged = (field, oldValue, newValue) => {
      if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) logs.push(changeLogStmt(profileId, asin, field, oldValue, newValue, at));
    };
    const touchesSettings = [obsolete, hidden, preferredSku, shortName, productionLeadTime, freightLeadTime, note, stocks].some(v => v !== undefined);
    const touchesCostOrCarton = productionCost !== undefined || freightCost !== undefined || Boolean(carton && Object.keys(carton).length);
    let existing = null;
    let existingLoc = null;
    if (touchesSettings || touchesCostOrCarton) {
      const [existingRes, existingLocRes] = await Promise.all([
        tx.execute({
          sql: "SELECT * FROM product_settings WHERE profile_id = ? AND asin = ?",
          args: [profileId, asin],
        }),
        tx.execute({
          sql: "SELECT production, freight, to_3pl, to_awd, tpl, tpl_to_fba, updated_at FROM product_stock_locations WHERE profile_id = ? AND asin = ?",
          args: [profileId, asin],
        }),
      ]);
      existing = existingRes.rows[0] || null;
      existingLoc = existingLocRes.rows[0] || null;
    }
    if (touchesSettings) {
      const { currentStocks, nextStocks, stocksUpdatedAt } = nextStockSyncState(existing, existingLoc, { stocks, at });
      const next = {
        obsolete: obsolete !== undefined ? (obsolete ? 1 : 0) : Number(existing?.obsolete || 0),
        hidden: hidden !== undefined ? (hidden ? 1 : 0) : Number(existing?.hidden || 0),
        preferredSku: preferredSku !== undefined ? preferredSku : String(existing?.preferred_sku || ""),
        shortName: shortName !== undefined ? shortName : String(existing?.short_name || ""),
        productionLeadTime: productionLeadTime !== undefined ? productionLeadTime : (existing?.production_lead_time ?? null),
        freightLeadTime: freightLeadTime !== undefined ? freightLeadTime : (existing?.freight_lead_time ?? null),
        note: note !== undefined ? note : String(existing?.note || ""),
        stocks: nextStocks,
      };
      const prevStocks = currentStocks;
      logIfChanged("hidden", Boolean(existing?.hidden), Boolean(next.hidden));
      logIfChanged("obsolete", Boolean(existing?.obsolete), Boolean(next.obsolete));
      logIfChanged("preferred_sku", String(existing?.preferred_sku || "") || null, next.preferredSku || null);
      logIfChanged("short_name", String(existing?.short_name || "") || null, next.shortName || null);
      logIfChanged("lead_times",
        { production: existing?.production_lead_time ?? null, freight: existing?.freight_lead_time ?? null },
        { production: next.productionLeadTime, freight: next.freightLeadTime });
      logIfChanged("note", String(existing?.note || "") || null, next.note || null);
      logIfChanged("stocks", prevStocks, next.stocks);
      await tx.execute({
        sql: `INSERT INTO product_settings (profile_id, asin, obsolete, hidden, preferred_sku, short_name, production_lead_time, freight_lead_time, note,
                stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba, stocks_updated_at, settings_version, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                obsolete = excluded.obsolete,
                hidden = excluded.hidden,
                stock_production = excluded.stock_production,
                stock_inbound = excluded.stock_inbound,
                stock_inbound_3pl = excluded.stock_inbound_3pl,
                stock_inbound_awd = excluded.stock_inbound_awd,
                stock_3pl = excluded.stock_3pl,
                stock_3pl_fba = excluded.stock_3pl_fba,
                stocks_updated_at = excluded.stocks_updated_at,
                preferred_sku = excluded.preferred_sku,
                short_name = excluded.short_name,
                production_lead_time = excluded.production_lead_time,
                freight_lead_time = excluded.freight_lead_time,
                note = excluded.note,
                settings_version = product_settings.settings_version + 1,
                updated_at = excluded.updated_at`,
        args: [profileId, asin, next.obsolete, next.hidden, next.preferredSku, next.shortName, next.productionLeadTime, next.freightLeadTime, next.note,
          ...STOCK_FIELDS.map(([key]) => next.stocks[key]), stocksUpdatedAt, at],
      });
      if (stocks !== undefined) {
        await writeStockLocationsTx(tx, { profileId, asin, stocks: next.stocks, at });
      }
    }

    if (parentShortName !== undefined) {
      const prevParent = (await tx.execute({
        sql: "SELECT short_name FROM parent_product_settings WHERE profile_id = ? AND parent_asin = ?",
        args: [profileId, parentAsin],
      })).rows[0];
      const prevName = String(prevParent?.short_name || "") || null;
      if (prevName !== (parentShortName || null)) logs.push(changeLogStmt(profileId, parentAsin, "short_name", prevName, parentShortName || null, at));
      await tx.execute({
        sql: `INSERT INTO parent_product_settings (profile_id, parent_asin, short_name, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT (profile_id, parent_asin) DO UPDATE SET
                short_name = excluded.short_name, updated_at = excluded.updated_at`,
        args: [profileId, parentAsin, parentShortName, at],
      });
    }

    if (productionCost !== undefined || freightCost !== undefined) {
      const def = (await tx.execute({
        sql: "SELECT production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ''",
        args: [profileId, asin],
      })).rows[0];
      const nextProd = productionCost !== undefined ? productionCost : (def?.production_cost ?? null);
      const nextFreight = freightCost !== undefined ? freightCost : (def?.freight_cost ?? null);
      logIfChanged("unit_costs",
        { production_cost: def?.production_cost ?? null, freight_cost: def?.freight_cost ?? null },
        { production_cost: nextProd, freight_cost: nextFreight });
      if (nextProd == null && nextFreight == null) {
        await tx.execute({
          sql: "DELETE FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ''",
          args: [profileId, asin],
        });
      } else {
        await tx.execute({
          sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
                VALUES (?, ?, '', '', ?, ?, ?)
                ON CONFLICT (profile_id, asin, start_date) DO UPDATE SET
                  production_cost = excluded.production_cost,
                  freight_cost = excluded.freight_cost,
                  updated_at = excluded.updated_at`,
          args: [profileId, asin, nextProd, nextFreight, at],
        });
      }
    }

    // A carton edit names only the fields it changes; the rest keep their stored values.
    if (carton && Object.keys(carton).length) {
      const prev = (await tx.execute({
        sql: "SELECT length_in, width_in, height_in, weight_lb, units_per_carton FROM product_cartons WHERE profile_id = ? AND asin = ?",
        args: [profileId, asin],
      })).rows[0];
      const before = {
        length: prev?.length_in ?? null, width: prev?.width_in ?? null, height: prev?.height_in ?? null,
        weight: prev?.weight_lb ?? null, unitsPerCarton: prev?.units_per_carton ?? null,
      };
      const after = { ...before, ...carton };
      logIfChanged("carton", before, after);
      if (Object.values(after).every(v => v == null)) {
        await tx.execute({ sql: "DELETE FROM product_cartons WHERE profile_id = ? AND asin = ?", args: [profileId, asin] });
      } else {
        await tx.execute({
          sql: `INSERT INTO product_cartons (profile_id, asin, length_in, width_in, height_in, weight_lb, units_per_carton, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (profile_id, asin) DO UPDATE SET
                  length_in = excluded.length_in, width_in = excluded.width_in, height_in = excluded.height_in,
                  weight_lb = excluded.weight_lb, units_per_carton = excluded.units_per_carton, updated_at = excluded.updated_at`,
          args: [profileId, asin, after.length, after.width, after.height, after.weight, after.unitsPerCarton, at],
        });
      }
    }
    // Advance monotonic settings_version even when cost/carton edits leave timestamps equal or delete rows,
    // while reconciling legacy stock rows without advancing stock freshness ahead of location stock.
    if (!touchesSettings && touchesCostOrCarton) {
      const { nextStocks, stocksUpdatedAt } = nextStockSyncState(existing, existingLoc);
      await tx.execute({
        sql: `INSERT INTO product_settings (profile_id, asin,
                stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba,
                stocks_updated_at, settings_version, updated_at)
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
        args: [profileId, asin, ...STOCK_FIELDS.map(([key]) => nextStocks[key]), stocksUpdatedAt, at],
      });
    }
    if (touchesSettings || touchesCostOrCarton) {
      await tx.execute(roiRevisionStmt(profileId, at, "manual"));
      committedRev = Number((await tx.execute({
        sql: "SELECT COALESCE(SUM(rev), 0) AS rev FROM product_roi_refresh WHERE profile_id = ?",
        args: [profileId],
      })).rows[0]?.rev || 0);
    }
    if (logs.length) await tx.batch(logs);
    await tx.commit();
  } finally {
    tx.close();
  }

  const out = await refreshAfterMutation(db, profileId, asin, today, { includeHidden });
  return committedRev != null ? { ...out, rev: committedRev } : out;
}

/** Sets the Hide/show flag for one or more ASINs, logging each change. */
export async function bulkSetProductHidden(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), at = new Date().toISOString(), includeHidden = true } = {}) {
  await migrate(db);
  const { asins, hidden } = input || {};
  if (!Array.isArray(asins) || !asins.length) throw new ProductInputError("Select at least one product.");
  if (typeof hidden !== "boolean") throw new ProductInputError("Choose Yes or No first.");
  const normalized = [...new Set(asins.map(normalizeAsin))];
  const tx = await db.transaction("write");
  try {
    // Read in batches, so a large selection stays within SQLite's limit on bound values.
    const prevByAsin = new Map();
    const settingByAsin = new Map();
    const locByAsin = new Map();
    for (let i = 0; i < normalized.length; i += 500) {
      const part = normalized.slice(i, i + 500);
      const placeholders = part.map(() => "?").join(", ");
      const [existing, existingLocs] = await Promise.all([
        tx.execute({
          sql: `SELECT * FROM product_settings WHERE profile_id = ? AND asin IN (${placeholders})`,
          args: [profileId, ...part],
        }),
        tx.execute({
          sql: `SELECT asin, production, freight, to_3pl, to_awd, tpl, tpl_to_fba, updated_at FROM product_stock_locations WHERE profile_id = ? AND asin IN (${placeholders})`,
          args: [profileId, ...part],
        }),
      ]);
      for (const r of existing.rows) {
        const key = String(r.asin);
        prevByAsin.set(key, Boolean(r.hidden));
        settingByAsin.set(key, r);
      }
      for (const r of existingLocs.rows) locByAsin.set(String(r.asin), r);
    }
    const stmts = [];
    for (const asin of normalized) {
      const { nextStocks, stocksUpdatedAt } = nextStockSyncState(settingByAsin.get(asin), locByAsin.get(asin));
      stmts.push({
        sql: `INSERT INTO product_settings (profile_id, asin, hidden,
                stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba,
                stocks_updated_at, settings_version, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                hidden = excluded.hidden,
                stock_production = excluded.stock_production,
                stock_inbound = excluded.stock_inbound,
                stock_inbound_3pl = excluded.stock_inbound_3pl,
                stock_inbound_awd = excluded.stock_inbound_awd,
                stock_3pl = excluded.stock_3pl,
                stock_3pl_fba = excluded.stock_3pl_fba,
                stocks_updated_at = excluded.stocks_updated_at,
                settings_version = product_settings.settings_version + 1,
                updated_at = excluded.updated_at`,
        args: [profileId, asin, hidden ? 1 : 0, ...STOCK_FIELDS.map(([key]) => nextStocks[key]), stocksUpdatedAt, at],
      });
      const prev = prevByAsin.get(asin) ?? false;
      if (prev !== hidden) stmts.push(changeLogStmt(profileId, asin, "hidden", prev, hidden, at));
    }
    stmts.push(roiRevisionStmt(profileId, at, "manual"));
    await tx.batch(stmts);
    await tx.commit();
  } finally {
    tx.close();
  }
  const state = await refreshAfterMutation(db, profileId, null, today, { includeHidden });
  return { ...state, updated: normalized.length };
}

/** Creates or updates a dated landing cost row in product_costs. */
export async function saveLandingCost(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), at = new Date().toISOString(), includeHidden = true } = {}) {
  await migrate(db);
  if (!input || typeof input !== "object") throw new ProductInputError("Invalid landing cost payload.");
  const asin = normalizeAsin(input.asin);
  const startDate = validDate(input.startDate, "Start date", { required: true });
  const endDate = validDate(input.endDate, "End date", { required: false }) || "";
  if (endDate && endDate < startDate) {
    throw new ProductInputError("End date must be on or after the start date.");
  }
  const oldStartDate = has(input, "oldStartDate") && input.oldStartDate ? validDate(input.oldStartDate, "Previous start date", { required: true }) : "";
  const hasProd = has(input, "productionCost");
  const hasFreight = has(input, "freightCost");
  const parsedProd = hasProd ? parseCost(input.productionCost, "Production cost") : undefined;
  const parsedFreight = hasFreight ? parseCost(input.freightCost, "Freight cost") : undefined;

  const tx = await db.transaction("write");
  try {
    if (oldStartDate) {
      const existing = (await tx.execute({
        sql: "SELECT production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
        args: [profileId, asin, oldStartDate],
      })).rows[0];
      if (!existing) throw new ProductInputError("Landing cost record was not found.", 404);
      const nextProd = hasProd ? parsedProd : (existing.production_cost != null ? Number(existing.production_cost) : null);
      const nextFreight = hasFreight ? parsedFreight : (existing.freight_cost != null ? Number(existing.freight_cost) : null);
      if (nextProd == null && nextFreight == null) {
        throw new ProductInputError("Enter a production cost, freight cost, or both.");
      }
      if (oldStartDate !== startDate) {
        const collision = (await tx.execute({
          sql: "SELECT 1 FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
          args: [profileId, asin, startDate],
        })).rows[0];
        if (collision) throw new ProductInputError("A landing cost already exists for that start date.");
      }
      await tx.execute({
        sql: `UPDATE product_costs
              SET start_date = ?, end_date = ?, production_cost = ?, freight_cost = ?, updated_at = ?
              WHERE profile_id = ? AND asin = ? AND start_date = ?`,
        args: [startDate, endDate, nextProd, nextFreight, at, profileId, asin, oldStartDate],
      });
    } else {
      const nextProd = hasProd ? parsedProd : null;
      const nextFreight = hasFreight ? parsedFreight : null;
      if (nextProd == null && nextFreight == null) {
        throw new ProductInputError("Enter a production cost, freight cost, or both.");
      }
      const collision = (await tx.execute({
        sql: "SELECT 1 FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
        args: [profileId, asin, startDate],
      })).rows[0];
      if (collision) throw new ProductInputError("A landing cost already exists for that start date.");
      await tx.execute({
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [profileId, asin, startDate, endDate, nextProd, nextFreight, at],
      });
    }
    await tx.execute(roiRevisionStmt(profileId, at, "manual"));
    await tx.commit();
  } finally {
    tx.close();
  }

  return refreshAfterMutation(db, profileId, asin, today, { includeHidden });
}

/** Deletes a dated landing cost row from product_costs. */
export async function deleteLandingCost(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), at = new Date().toISOString(), includeHidden = true } = {}) {
  await migrate(db);
  if (!input || typeof input !== "object") throw new ProductInputError("Invalid delete payload.");
  const asin = normalizeAsin(input.asin);
  const startDate = validDate(input.startDate, "Start date", { required: true });
  await db.batch([
    {
      sql: "DELETE FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
      args: [profileId, asin, startDate],
    },
    roiRevisionStmt(profileId, at, "manual"),
  ], "write");
  return refreshAfterMutation(db, profileId, asin, today, { includeHidden });
}

async function markAdsImageDone(db, profileId, today, asins, at) {
  if (!asins.length) return;
  await db.batch([
    { sql: "DELETE FROM ads_product_image_attempts WHERE profile_id = ? AND date < ?", args: [profileId, addDays(today, -7)] },
    ...asins.map(asin => ({
      sql: `INSERT INTO ads_product_image_attempts (profile_id, date, asin, status, attempts, updated_at)
            VALUES (?, ?, ?, 'done', 0, ?)
            ON CONFLICT (profile_id, date, asin) DO UPDATE SET
              status = 'done',
              updated_at = excluded.updated_at`,
      args: [profileId, today, asin, at],
    })),
  ], "write");
}

async function reserveAdsImageAttempts(db, profileId, today, candidates, at) {
  if (!candidates.length) return [];
  const leaseSecs = ADS_HYDRATION_LEASE_MS / 1000;
  const results = await db.batch([
    { sql: "DELETE FROM ads_product_image_attempts WHERE profile_id = ? AND date < ?", args: [profileId, addDays(today, -7)] },
    ...candidates.map(asin => ({
      sql: `INSERT INTO ads_product_image_attempts (profile_id, date, asin, status, attempts, updated_at)
            VALUES (?, ?, ?, 'pending', 1, ?)
            ON CONFLICT (profile_id, date, asin) DO UPDATE SET
              status = 'pending',
              attempts = ads_product_image_attempts.attempts + 1,
              updated_at = excluded.updated_at
            WHERE ads_product_image_attempts.status <> 'done'
              AND ads_product_image_attempts.attempts < ?
              AND (
                ads_product_image_attempts.status <> 'pending'
                OR julianday(?) IS NULL
                OR julianday(ads_product_image_attempts.updated_at) IS NULL
                OR (julianday(?) - julianday(ads_product_image_attempts.updated_at)) * 86400.0 >= ?
              )
            RETURNING asin`,
      args: [profileId, today, asin, at, MAX_ADS_IMAGE_HYDRATION_ATTEMPTS, at, at, leaseSecs],
    })),
  ], "write");
  return results.slice(1).flatMap(r => r.rows.map(row => String(row.asin)));
}

async function finalizeAdsImageAttempts(db, profileId, today, asins, status, at, reservedAt = null) {
  if (!asins.length) return;
  await db.batch(
    asins.map(asin => ({
      sql: `UPDATE ads_product_image_attempts
            SET status = ?, updated_at = ?
            WHERE profile_id = ? AND date = ? AND asin = ? AND status = 'pending'${reservedAt ? " AND updated_at = ?" : ""}`,
      args: reservedAt ? [status, at, profileId, today, asin, reservedAt] : [status, at, profileId, today, asin],
    })),
    "write",
  );
}

async function releaseSkippedAdsImageAttempts(db, profileId, today, asins, reservedAt) {
  if (!asins.length) return;
  await db.batch(
    asins.flatMap(asin => [
      {
        sql: `DELETE FROM ads_product_image_attempts
              WHERE profile_id = ? AND date = ? AND asin = ? AND status = 'pending' AND updated_at = ? AND attempts <= 1`,
        args: [profileId, today, asin, reservedAt],
      },
      {
        sql: `UPDATE ads_product_image_attempts
              SET status = 'failed', attempts = attempts - 1
              WHERE profile_id = ? AND date = ? AND asin = ? AND status = 'pending' AND updated_at = ? AND attempts > 1`,
        args: [profileId, today, asin, reservedAt],
      },
    ]),
    "write",
  );
}

/**
 * Refreshes product inventory, catalog details (price, parent ASIN, status, image), and Ads
 * product metadata through read-only API clients, returning updated product details.
 */
export async function refreshProductCatalog(db, { profileId, sp, ads, timeZone = "America/Los_Angeles", now = Date.now, deadline = now() + 25_000, cursor = "", reset = false, includeHidden = true } = {}) {
  await migrate(db);
  const today = todayIn(timeZone, now());
  const at = new Date(now()).toISOString();
  const warnings = [];
  const summary = { inventoryCount: 0, catalogErrors: 0, metadataUpdated: 0, nextCursor: null };
  const startFrom = reset ? "" : String(cursor || "").trim().toUpperCase();
  let hiddenAsins = includeHidden
    ? new Set()
    : toHiddenAsinSet((await db.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] })).rows);
  const visibleCatalogAsins = async (refreshHidden = false) => {
    if (refreshHidden && !includeHidden) {
      hiddenAsins = toHiddenAsinSet((await db.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] })).rows);
    }
    const all = await catalogAsins(db, profileId, profileId);
    return hiddenAsins.size ? all.filter(a => !hiddenAsins.has(a)) : all;
  };

  if (sp) {
    if (!startFrom) {
      try {
        summary.inventoryCount = await refreshInventory(db, sp, profileId, today, at, { timeUp: () => now() + 3000 >= deadline });
      } catch (err) {
        warnings.push(`Inventory refresh: ${err.message}`);
      }
    }
    const allAsins = await visibleCatalogAsins();
    const { rows: notFoundRows } = await db.execute({
      sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND status = 'failed' AND error LIKE '%HTTP 404%'",
      args: [profileId, today],
    });
    const missingToday = new Set(notFoundRows.map(r => String(r.asin)));
    const due = allAsins.filter(a => !missingToday.has(a));
    const asins = startFrom ? due.filter(a => a >= startFrom) : due;
    if (asins.length) {
      if (now() + 3000 >= deadline) {
        summary.nextCursor = asins[0];
        warnings.push("Catalog refresh stopped at the time limit; remaining products can be resumed.");
      } else {
        let stoppedAt = null;
        const cat = await refreshCatalog(db, sp, profileId, today, asins, at, {
          timeUp: () => now() + 2000 >= deadline,
          shouldSkip: includeHidden ? null : asin => isAsinHidden(db, profileId, asin),
          onIncomplete: a => { stoppedAt = a; },
        });
        const realErrors = cat.errors.filter(e => !e.includes("catalog HTTP 404"));
        summary.catalogErrors = realErrors.length;
        if (realErrors.length) warnings.push(...realErrors.slice(0, 5));
        if (!cat.complete) {
          summary.nextCursor = stoppedAt || asins[0];
          warnings.push("Catalog refresh stopped at the time limit; remaining products can be resumed.");
        }
      }
    }
  }

  if (ads) {
    const remainingMs = deadline - now();
    if (remainingMs < 2000) {
      warnings.push("Ads metadata refresh skipped at the time limit.");
    } else {
      try {
        const asins = await visibleCatalogAsins(true);
        const skippedAds = new Set();
        summary.metadataUpdated = await refreshProducts(db, ads, profileId, at, {
          timeoutMs: Math.min(8000, remainingMs),
          extraAsins: asins,
          excludeAsins: includeHidden ? null : hiddenAsins,
          onSkip: asin => skippedAds.add(asin),
        });
        const hydratedAsins = skippedAds.size ? asins.filter(a => !skippedAds.has(a)) : asins;
        await markAdsImageDone(db, profileId, today, hydratedAsins, at);
      } catch (err) {
        warnings.push(`Ads metadata refresh: ${err.message}`);
      }
    }
  }

  const state = await listProducts(db, profileId, { today, includeHidden });
  return { ...state, summary, warnings };
}

async function hydrateMissingCatalog(db, { profileId, createSp, createAds, timeZone = "America/Los_Angeles", now = Date.now, includeHidden = true } = {}) {
  const nowMs = now();
  const today = todayIn(timeZone, nowMs);
  const state = await listProducts(db, profileId, { today, includeHidden });
  const batchRes = await db.batch([
    {
      sql: "SELECT DISTINCT asin FROM sp_products WHERE profile_id = ? AND asin <> '' AND status = ''",
      args: [profileId],
    },
    {
      sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND (status = 'done' OR (status = 'failed' AND error LIKE '%HTTP 404%'))",
      args: [profileId, today],
    },
    {
      sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND status = 'failed' AND error LIKE '%HTTP 404%'",
      args: [profileId, today],
    },
    {
      sql: "SELECT asin, status, attempts, updated_at FROM ads_product_image_attempts WHERE profile_id = ? AND date = ?",
      args: [profileId, today],
    },
    ...(includeHidden ? [] : [{ sql: HIDDEN_ASINS_SQL, args: [profileId] }]),
  ], "read");
  const [unhydratedRes, snapRes, missing404Res, adsAttemptRes, hiddenRes] = batchRes;
  const hiddenAsins = hiddenRes ? toHiddenAsinSet(hiddenRes.rows) : new Set();
  const missingStatus = new Set(
    unhydratedRes.rows.map(r => String(r.asin).trim().toUpperCase()).filter(a => !hiddenAsins.has(a)),
  );
  const spCheckedToday = new Set(snapRes.rows.map(r => String(r.asin)));
  const missing404 = new Set(missing404Res.rows.map(r => String(r.asin)));
  const staleBefore = nowMs - ADS_HYDRATION_LEASE_MS;
  const adsBlockedToday = new Set(
    adsAttemptRes.rows
      .filter(r => {
        if (r.status === "done" || Number(r.attempts) >= MAX_ADS_IMAGE_HYDRATION_ATTEMPTS) return true;
        if (r.status === "pending") {
          const startedMs = Date.parse(String(r.updated_at || ""));
          return Number.isFinite(startedMs) && startedMs > staleBefore;
        }
        return false;
      })
      .map(r => String(r.asin)),
  );

  const activeNoImageForSp = state.products
    .filter(p => p.status === "Active" && !p.image && !spCheckedToday.has(p.asin))
    .map(p => p.asin);
  const spCandidates = [...new Set([...missingStatus, ...activeNoImageForSp])].filter(a => !missing404.has(a));
  const initialAdsCandidates = state.products
    .filter(p => p.status === "Active" && !p.image && !missing404.has(p.asin) && !adsBlockedToday.has(p.asin))
    .map(p => p.asin);
  if (!spCandidates.length && !initialAdsCandidates.length) return state;

  const deadline = nowMs + 8_000;
  const sp = spCandidates.length ? (createSp ? createSp({ deadline }) : (hasSpCredentials() ? createSpClient(spConfig(), { deadline }) : null)) : null;

  const at = new Date(nowMs).toISOString();
  if (sp && spCandidates.length) {
    try {
      await refreshCatalog(db, sp, profileId, today, spCandidates, at, {
        timeUp: () => now() + 1500 >= deadline,
        shouldSkip: includeHidden ? null : asin => isAsinHidden(db, profileId, asin),
      });
    } catch {
      // Best-effort auto-hydration on GET; Refresh products surfaces upstream warnings.
    }
  }
  const afterSp = sp && spCandidates.length ? await listProducts(db, profileId, { today, includeHidden }) : state;
  const adsCandidates = afterSp.products
    .filter(p => p.status === "Active" && !p.image && !adsBlockedToday.has(p.asin))
    .map(p => p.asin);
  const remainingMs = deadline - now();
  const ads = adsCandidates.length && remainingMs >= 1500
    ? (createAds ? createAds() : (hasAdsCreds() ? createAdsClient(adsConfig()) : null))
    : null;
  if (ads && adsCandidates.length) {
    const atAds = new Date(now()).toISOString();
    const reserved = await reserveAdsImageAttempts(db, profileId, today, adsCandidates, atAds);
    if (!reserved.length) return afterSp;
    const skippedAuto = new Set();
    const requestedAuto = new Set();
    try {
      await refreshProducts(db, ads, profileId, atAds, {
        timeoutMs: Math.min(5000, Math.max(0, deadline - now())),
        extraAsins: reserved,
        extraOnly: true,
        excludeAsins: includeHidden ? null : new Set(),
        onSkip: asin => skippedAuto.add(asin),
        onPageDone: pageAsins => pageAsins.forEach(a => requestedAuto.add(a)),
      });
      const finishAt = new Date(now()).toISOString();
      const processed = reserved.filter(a => requestedAuto.has(a) && !skippedAuto.has(a));
      const unprocessed = reserved.filter(a => !requestedAuto.has(a) && !skippedAuto.has(a));
      await finalizeAdsImageAttempts(db, profileId, today, processed, "done", finishAt, atAds);
      await finalizeAdsImageAttempts(db, profileId, today, unprocessed, "failed", finishAt, atAds).catch(() => {});
      await releaseSkippedAdsImageAttempts(db, profileId, today, [...skippedAuto], atAds).catch(() => {});
    } catch {
      const failAt = new Date(now()).toISOString();
      const processed = reserved.filter(a => requestedAuto.has(a) && !skippedAuto.has(a));
      const unrequested = reserved.filter(a => !requestedAuto.has(a) && !skippedAuto.has(a));
      await finalizeAdsImageAttempts(db, profileId, today, processed, "done", failAt, atAds).catch(() => {});
      await finalizeAdsImageAttempts(db, profileId, today, unrequested, "failed", failAt, atAds).catch(() => {});
      await releaseSkippedAdsImageAttempts(db, profileId, today, [...skippedAuto], atAds).catch(() => {});
    }
    return listProducts(db, profileId, { today, includeHidden });
  }
  return afterSp;
}

/** Handles GET and POST /api/products requests via api/[route].js. */
export async function handleProductsRoute(request, { db: getDatabase = () => migrate(getDb()), createSp, createAds, now = Date.now } = {}) {
  const denied = requireUser(request);
  if (denied) return denied;
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  const timeZone = process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles";
  const today = todayIn(timeZone, now());
  const reqUrl = new URL(request.url);
  const view = reqUrl.searchParams.get("view");
  const includeHiddenParam = reqUrl.searchParams.get("includeHidden");
  const includeHidden = includeHiddenParam === "1" || (includeHiddenParam !== "0" && view === "hide-show");

  if (request.method === "GET") {
    const db = await getDatabase();
    const asinParam = reqUrl.searchParams.get("asin");
    if (asinParam !== null) {
      try {
        const asin = normalizeAsin(asinParam);
        const state = await listProducts(db, profileId, { today, includeHidden, asin });
        return json({ product: state.products[0] || null, updatedAt: state.updatedAt });
      } catch (err) {
        const status = err instanceof ProductInputError ? err.status : 500;
        return json({ error: err.message }, status);
      }
    }
    return json(await hydrateMissingCatalog(db, { profileId, createSp, createAds, timeZone, now, includeHidden }));
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
  }

  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((origin && origin !== reqUrl.origin) || (!origin && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
    return json({ error: "Cross-origin requests are forbidden." }, 403);
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Invalid request body." }, 400);
  const db = await getDatabase();

  try {
    if (body.action === "update") return json(await updateProduct(db, profileId, body, { today, at: new Date(now()).toISOString(), includeHidden }));
    if (body.action === "bulkHide") return json(await bulkSetProductHidden(db, profileId, body, { today, at: new Date(now()).toISOString(), includeHidden: includeHiddenParam !== "0" }));
    if (body.action === "save-cost") return json(await saveLandingCost(db, profileId, body, { today, at: new Date(now()).toISOString(), includeHidden }));
    if (body.action === "delete-cost") return json(await deleteLandingCost(db, profileId, body, { today, includeHidden }));
    if (body.action === "refresh") {
      const deadline = now() + 25_000;
      const sp = createSp ? createSp({ deadline }) : (hasSpCredentials() ? createSpClient(spConfig(), { deadline }) : null);
      const ads = createAds ? createAds() : (hasAdsCreds() ? createAdsClient(adsConfig()) : null);
      if (!sp && !ads) return json({ error: "Amazon API credentials are not configured." }, 500);
      return json(await refreshProductCatalog(db, { profileId, sp, ads, timeZone, now, deadline, cursor: body.cursor, reset: Boolean(body.reset), includeHidden }));
    }
    return json({ error: "Unsupported product action." }, 400);
  } catch (err) {
    const status = err instanceof ProductInputError ? err.status : 500;
    return json({ error: err.message }, status);
  }
}
