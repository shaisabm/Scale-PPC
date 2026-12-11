import { randomUUID } from "node:crypto";
import { imageSource, refreshProducts } from "./ads/products.js";
import { migrate } from "./db.js";
import { todayIn } from "./http.js";
import { compareCatalogListings } from "./mcp/lib/products.js";
import {
  LISTINGS_GIVE_UP_MS, MERCHANT_LISTINGS, MERCHANT_LISTINGS_OPTIONS,
  catalogRemaining, createAndRecordReport, failMerchantListingsReport, importMerchantListings, isListingsDue, knownAsins,
  reconcileRequestingReports, recordListingsCancelled, refreshCatalog, refreshInventory, reportObservedAt, reserveReportRequest,
} from "./spapi/sync.js";

// Scale PPC product catalog, visibility (hide/show), and product-level settings (COGS, lead
// times, off-Amazon stock stages, carton dimensions, preferred SKU) stored in Turso.

const ASIN_RE = /^[A-Z0-9]{10}$/;
const STOCK_FIELDS = [
  ["production", "stock_production", "Production"],
  ["inbound", "stock_inbound", "Inbound"],
  ["inboundTo3pl", "stock_inbound_3pl", "Inbound to 3PL"],
  ["inboundToAwd", "stock_inbound_awd", "Inbound to AWD"],
  ["tpl", "stock_3pl", "3PL"],
  ["tplToFba", "stock_3pl_fba", "3PL to FBA"],
];

const roundTo = (v, digits = 2) => {
  if (v == null || !Number.isFinite(Number(v))) return null;
  const factor = 10 ** digits;
  return Math.round(Number(v) * factor) / factor;
};

const cents = v => {
  const n = Number(v);
  const r = Math.round(Number(`${n}e2`));
  return Number.isFinite(r) ? Number(`${r}e-2`) : Math.round(n * 100) / 100;
};

const toInches = dim => {
  if (!dim || dim.value == null || !Number.isFinite(Number(dim.value))) return null;
  const v = Number(dim.value);
  const unit = String(dim.unit || "inches").toLowerCase();
  if (unit === "inches" || unit === "in") return roundTo(v, 3);
  if (unit === "centimeters" || unit === "cm") return roundTo(v / 2.54, 3);
  if (unit === "millimeters" || unit === "mm") return roundTo(v / 25.4, 3);
  if (unit === "meters" || unit === "m") return roundTo((v * 100) / 2.54, 3);
  if (unit === "feet" || unit === "ft") return roundTo(v * 12, 3);
  return roundTo(v, 3);
};

const toPounds = weight => {
  if (!weight || weight.value == null || !Number.isFinite(Number(weight.value))) return null;
  const v = Number(weight.value);
  const unit = String(weight.unit || "pounds").toLowerCase();
  if (unit === "pounds" || unit === "lb" || unit === "lbs") return roundTo(v, 4);
  if (unit === "kilograms" || unit === "kg") return roundTo(v * 2.20462, 4);
  if (unit === "grams" || unit === "g") return roundTo(v / 453.59237, 4);
  if (unit === "ounces" || unit === "oz") return roundTo(v / 16, 4);
  return roundTo(v, 4);
};

/** Parses SP-API `sp_products.package` JSON into `{ packageDimensions, unitWeight }` in inches/pounds. */
export function parsePackage(raw) {
  if (!raw) return { packageDimensions: null, unitWeight: null };
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { packageDimensions: null, unitWeight: null };
  }
  const d = parsed?.dimensions || null;
  const length = toInches(d?.length);
  const width = toInches(d?.width);
  const height = toInches(d?.height);
  const packageDimensions = length != null && width != null && height != null ? { length, width, height } : null;
  const unitWeight = toPounds(parsed?.weight);
  return { packageDimensions, unitWeight };
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

const normalizeAsin = raw => {
  const asin = String(raw || "").trim().toUpperCase();
  if (!ASIN_RE.test(asin)) throw new ValidationError("Choose a valid 10-character ASIN.");
  return asin;
};

const parseNumericInput = (raw, msg) => {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new ValidationError(msg);
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) throw new ValidationError(msg);
    const n = Number(trimmed);
    if (!Number.isFinite(n)) throw new ValidationError(msg);
    return n;
  }
  throw new ValidationError(msg);
};

const optionalNonNegNumber = (raw, label, { asCents = false } = {}) => {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = parseNumericInput(raw, `${label} must be 0 or more.`);
  if (n < 0) throw new ValidationError(`${label} must be 0 or more.`);
  const out = asCents ? cents(n) : n;
  if (!Number.isFinite(out)) throw new ValidationError(`${label} must be 0 or more.`);
  return out;
};

const optionalNonNegInt = (raw, label, { defaultZero = false } = {}) => {
  if (raw === undefined || raw === null || raw === "") return defaultZero ? 0 : null;
  const msg = `${label} must be a whole number of 0 or more.`;
  // Text must be digits: Number() would round "1.00000000000000001" to a whole 1.
  if (typeof raw === "string" && !/^\+?\d+$/.test(raw.trim())) throw new ValidationError(msg);
  const n = parseNumericInput(raw, msg);
  if (!Number.isSafeInteger(n) || n < 0) throw new ValidationError(msg);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\+?\d+$/.test(trimmed) && trimmed.replace(/^\+/, "").replace(/^0+(?=\d)/, "") !== String(n)) {
      throw new ValidationError(msg);
    }
  }
  return n;
};

const normTitle = raw => String(raw || "").trim();
const normSku = raw => String(raw || "").trim();

const productImagePath = (asin, imageUrl) => (imageSource(imageUrl) ? `/api/ads/product-image?asin=${encodeURIComponent(asin)}` : null);

/** Set of hidden ASINs for a profile, for reuse across pages and queries. */
export async function hiddenAsinSet(db, profileId) {
  await migrate(db);
  const { rows } = await db.execute({
    sql: "SELECT asin FROM product_settings WHERE profile_id = ? AND hidden = 1",
    args: [profileId],
  });
  return new Set(rows.map(r => String(r.asin).trim().toUpperCase()).filter(Boolean));
}

/**
 * Lists all known products for a profile by combining Seller Central catalog/inventory, Amazon Ads
 * metadata/product ads, default unit costs, and Scale PPC per-product settings.
 */
export async function listProducts(db, profileId, { includeHidden = true } = {}) {
  await migrate(db);
  const [spRows, invRows, adsProdRows, adEntityRows, knownRows, salesSkuRows, costRows, settingRows] = await db.batch([
    {
      sql: `SELECT asin, sku, title, price, status, package, updated_at
            FROM sp_products
            WHERE profile_id = ? AND asin <> ''
            ORDER BY CASE WHEN status = 'Active' THEN 0 WHEN status <> '' THEN 1 ELSE 2 END,
                     CASE WHEN sku = '' THEN 1 ELSE 0 END,
                     CASE WHEN price IS NOT NULL THEN 0 ELSE 1 END,
                     updated_at DESC,
                     sku ASC`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, product_name, total, fulfillable, synced_at
            FROM sp_inventory
            WHERE profile_id = ? AND asin <> ''
              AND date = (
                SELECT MAX(d) FROM (
                  SELECT MAX(date) AS d FROM sp_inventory WHERE profile_id = ?
                  UNION ALL
                  SELECT MAX(date) AS d FROM sp_inventory_snapshots WHERE profile_id = ?
                )
              )
            ORDER BY total DESC, sku ASC`,
      args: [profileId, profileId, profileId],
    },
    {
      sql: "SELECT asin, title, image_url, updated_at FROM ads_products WHERE profile_id = ? AND asin <> ''",
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, state
            FROM ads_product_ads
            WHERE profile_id = ? AND asin <> ''
            ORDER BY CASE state WHEN 'enabled' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, sku ASC`,
      args: [profileId],
    },
    {
      sql: `SELECT DISTINCT asin FROM ads_daily WHERE profile_id = ? AND asin <> ''
            UNION SELECT DISTINCT asin FROM sp_sales_traffic WHERE profile_id = ? AND asin <> ''`,
      args: [profileId, profileId],
    },
    {
      sql: `SELECT asin, sku
            FROM (
              SELECT asin, sku,
                     ROW_NUMBER() OVER (
                       PARTITION BY asin
                       ORDER BY start_date DESC, CASE period WHEN 'DAY' THEN 0 WHEN 'WEEK' THEN 1 ELSE 2 END, sku ASC
                     ) AS rn
              FROM sp_sales_traffic
              WHERE profile_id = ? AND asin <> '' AND sku <> ''
            )
            WHERE rn = 1`,
      args: [profileId],
    },
    {
      sql: "SELECT asin, production_cost, freight_cost, updated_at FROM product_costs WHERE profile_id = ? AND start_date = ''",
      args: [profileId],
    },
    {
      sql: "SELECT * FROM product_settings WHERE profile_id = ?",
      args: [profileId],
    },
  ], "read");

  const byAsin = new Map();
  const ensure = rawAsin => {
    const asin = String(rawAsin || "").trim().toUpperCase();
    if (!asin) return null;
    let entry = byAsin.get(asin);
    if (!entry) {
      entry = {
        asin,
        spSku: "",
        spLeadSku: null,
        spOtherSku: false,
        invSku: "",
        adSku: "",
        salesSku: "",
        title: "",
        adsTitle: "",
        invTitle: "",
        price: null,
        spStatus: "",
        invTotal: null,
        hasActiveAd: false,
        image: null,
        packageRaw: null,
        updatedAt: "",
        cost: null,
        settings: null,
      };
      byAsin.set(asin, entry);
    }
    return entry;
  };
  const bumpTime = (entry, ts) => {
    if (ts && String(ts) > entry.updatedAt) entry.updatedAt = String(ts);
  };

  for (const r of [...spRows.rows].sort(compareCatalogListings)) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = normSku(r.sku);
    if (entry.spLeadSku === null) {
      entry.spLeadSku = sku;
      entry.spSku = sku;
      if (r.price != null && Number.isFinite(Number(r.price))) entry.price = Number(r.price);
    } else if (sku === entry.spLeadSku) {
      if (entry.price == null && r.price != null && Number.isFinite(Number(r.price))) entry.price = Number(r.price);
    } else if (sku) {
      entry.spOtherSku = true;
    }
    if (!entry.title && normTitle(r.title)) entry.title = normTitle(r.title);
    if (!entry.spStatus && r.status) entry.spStatus = String(r.status).trim();
    if (!entry.packageRaw && r.package) entry.packageRaw = r.package;
    bumpTime(entry, r.updated_at);
  }
  for (const r of invRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = normSku(r.sku);
    if (!entry.invSku && sku) entry.invSku = sku;
    if (!entry.invTitle && normTitle(r.product_name)) entry.invTitle = normTitle(r.product_name);
    entry.invTotal = (entry.invTotal || 0) + Number(r.total || 0);
    bumpTime(entry, r.synced_at);
  }
  for (const r of adsProdRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.adsTitle && normTitle(r.title)) entry.adsTitle = normTitle(r.title);
    if (!entry.image) entry.image = productImagePath(entry.asin, r.image_url);
    bumpTime(entry, r.updated_at);
  }
  for (const r of adEntityRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = normSku(r.sku);
    if (!entry.adSku && sku) entry.adSku = sku;
    if (r.state === "enabled" || r.state === "paused") entry.hasActiveAd = true;
  }
  for (const r of knownRows.rows) ensure(r.asin);
  for (const r of salesSkuRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = normSku(r.sku);
    if (!entry.salesSku && sku) entry.salesSku = sku;
  }
  for (const r of costRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    entry.cost = {
      productionCost: r.production_cost != null ? Number(r.production_cost) : null,
      freightCost: r.freight_cost != null ? Number(r.freight_cost) : null,
    };
    bumpTime(entry, r.updated_at);
  }
  for (const r of settingRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    entry.settings = r;
    bumpTime(entry, r.updated_at);
  }

  let updatedAt = "";
  const products = [];
  for (const entry of byAsin.values()) {
    const s = entry.settings;
    const hidden = Boolean(s?.hidden);
    if (!includeHidden && hidden) continue;
    const preferredSku = normSku(s?.preferred_sku);
    // The SKU is the leading listing's own. When that listing has none but other listings do, which
    // SKU goes with its price and status is unknown, so none is shown rather than another's.
    const sku = entry.spSku || (entry.spOtherSku ? "" : entry.invSku || entry.adSku || entry.salesSku || preferredSku);
    const title = entry.title || entry.adsTitle || entry.invTitle || "";
    const status = entry.spStatus
      || (entry.invTotal === 0 && entry.price == null && !entry.hasActiveAd ? "Inactive" : "Active");
    const { packageDimensions, unitWeight } = parsePackage(entry.packageRaw);
    if (entry.updatedAt > updatedAt) updatedAt = entry.updatedAt;
    products.push({
      asin: entry.asin,
      sku,
      title,
      price: entry.price,
      status,
      hidden,
      image: entry.image,
      packageDimensions,
      unitWeight,
      productionCost: entry.cost?.productionCost ?? null,
      freightCost: entry.cost?.freightCost ?? null,
      productionTime: s?.production_time != null ? Number(s.production_time) : null,
      freightTime: s?.freight_time != null ? Number(s.freight_time) : null,
      stocks: Object.fromEntries(STOCK_FIELDS.map(([key, col]) => [key, Number(s?.[col] ?? 0)])),
      carton: {
        length: s?.carton_length != null ? Number(s.carton_length) : null,
        width: s?.carton_width != null ? Number(s.carton_width) : null,
        height: s?.carton_height != null ? Number(s.carton_height) : null,
        weight: s?.carton_weight != null ? Number(s.carton_weight) : null,
        unitsPerCarton: s?.units_per_carton != null ? Number(s.units_per_carton) : null,
      },
      preferredSku,
    });
  }

  products.sort((a, b) => {
    const activeA = a.status === "Active" ? 0 : 1;
    const activeB = b.status === "Active" ? 0 : 1;
    return activeA - activeB
      || (b.price ?? -1) - (a.price ?? -1)
      || a.asin.localeCompare(b.asin);
  });

  return { products, updatedAt: updatedAt || null };
}

function logProductChangeStmts(profileId, asin, changes, at) {
  return changes.map(c => ({
    sql: `INSERT INTO mcp_change_log (profile_id, changed_at, source, actor, tool, ad_product, entity_type, entity_id, entity_name, campaign_id, ad_group_id, field, old_value, new_value, details, change_set_id)
          VALUES (?, ?, 'app', 'Seller Portal', 'products_hide_show', '', 'product', ?, ?, '', '', ?, ?, ?, NULL, NULL)`,
    args: [profileId, at, asin, asin, c.field, c.old == null ? null : JSON.stringify(c.old), c.new == null ? null : JSON.stringify(c.new)],
  }));
}

async function reloadProductsAfterSave(db, profileId) {
  try {
    const { products, updatedAt } = await listProducts(db, profileId);
    return { products, updatedAt, reloadError: null };
  } catch (err) {
    return { products: null, updatedAt: null, reloadError: err.message || "Could not reload products." };
  }
}

/** Sets `hidden` (Yes/No) in `product_settings` for one or more ASINs. */
export async function bulkSetProductHidden(db, profileId, { asins, hidden }, at = new Date().toISOString()) {
  if (!Array.isArray(asins) || !asins.length) throw new ValidationError("Select at least one product.");
  if (typeof hidden !== "boolean") throw new ValidationError("Choose Yes or No first.");
  const normalized = [...new Set(asins.map(normalizeAsin))];
  await migrate(db);
  const placeholders = normalized.map(() => "?").join(", ");
  const tx = await db.transaction("write");
  try {
    const existingRows = await tx.execute({
      sql: `SELECT asin, hidden FROM product_settings WHERE profile_id = ? AND asin IN (${placeholders})`,
      args: [profileId, ...normalized],
    });
    const prevByAsin = new Map(existingRows.rows.map(r => [String(r.asin), Boolean(r.hidden)]));
    const stmts = [];
    for (const asin of normalized) {
      stmts.push({
        sql: `INSERT INTO product_settings (profile_id, asin, hidden, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                hidden = excluded.hidden,
                updated_at = excluded.updated_at`,
        args: [profileId, asin, hidden ? 1 : 0, at],
      });
      const prev = prevByAsin.get(asin) ?? false;
      if (prev !== hidden) {
        stmts.push(...logProductChangeStmts(profileId, asin, [{ field: "hidden", old: prev, new: hidden }], at));
      }
    }
    await tx.batch(stmts);
    await tx.commit();
  } finally {
    tx.close();
  }
  const { products, updatedAt, reloadError } = await reloadProductsAfterSave(db, profileId);
  return { committed: true, updated: normalized.length, products, updatedAt, ...(reloadError ? { reloadError } : {}) };
}

/** Validates and saves full or partial product settings + default unit costs from the Edit product modal. */
export async function saveProductDetails(db, profileId, rawAsin, input = {}, at = new Date().toISOString()) {
  const asin = normalizeAsin(rawAsin);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ValidationError("Invalid product update.");
  const has = (obj, k) => Object.hasOwn(obj, k) && obj[k] !== undefined;

  const hasHidden = has(input, "hidden");
  if (hasHidden && typeof input.hidden !== "boolean") throw new ValidationError("Discontinued / hide must be true or false.");

  const hasPreferredSku = has(input, "preferredSku");
  if (hasPreferredSku && input.preferredSku !== null && typeof input.preferredSku !== "string") {
    throw new ValidationError("Preferred SKU must be text.");
  }

  const hasProdCost = has(input, "productionCost");
  const hasFreightCost = has(input, "freightCost");
  const nextProdCost = hasProdCost ? optionalNonNegNumber(input.productionCost, "Production cost", { asCents: true }) : undefined;
  const nextFreightCost = hasFreightCost ? optionalNonNegNumber(input.freightCost, "Freight cost", { asCents: true }) : undefined;

  const hasProdTime = has(input, "productionTime");
  const hasFreightTime = has(input, "freightTime");
  const nextProdTime = hasProdTime ? optionalNonNegInt(input.productionTime, "Production time") : undefined;
  const nextFreightTime = hasFreightTime ? optionalNonNegInt(input.freightTime, "Freight time") : undefined;

  if (has(input, "stocks") && (!input.stocks || typeof input.stocks !== "object" || Array.isArray(input.stocks))) {
    throw new ValidationError("Invalid stock values.");
  }
  const rawStocks = input.stocks || {};
  const nextStocks = {};
  for (const [key, , label] of STOCK_FIELDS) {
    if (has(rawStocks, key)) nextStocks[key] = optionalNonNegInt(rawStocks[key], label, { defaultZero: true });
  }

  if (has(input, "carton") && (!input.carton || typeof input.carton !== "object" || Array.isArray(input.carton))) {
    throw new ValidationError("Invalid carton details.");
  }
  const rawCarton = input.carton || {};
  const nextCarton = {
    length: has(rawCarton, "length") ? optionalNonNegNumber(rawCarton.length, "Carton length") : undefined,
    width: has(rawCarton, "width") ? optionalNonNegNumber(rawCarton.width, "Carton width") : undefined,
    height: has(rawCarton, "height") ? optionalNonNegNumber(rawCarton.height, "Carton height") : undefined,
    weight: has(rawCarton, "weight") ? optionalNonNegNumber(rawCarton.weight, "Carton weight") : undefined,
    unitsPerCarton: has(rawCarton, "unitsPerCarton") ? optionalNonNegInt(rawCarton.unitsPerCarton, "Units per carton") : undefined,
  };

  await migrate(db);
  const tx = await db.transaction("write");
  try {
    const [prevSettingsRes, prevCostRes] = await tx.batch([
      { sql: "SELECT * FROM product_settings WHERE profile_id = ? AND asin = ?", args: [profileId, asin] },
      { sql: "SELECT production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ''", args: [profileId, asin] },
    ]);
    const prevSettings = prevSettingsRes.rows[0] || null;
    const prevCost = prevCostRes.rows[0] || null;

    const hidden = hasHidden ? input.hidden : Boolean(prevSettings?.hidden);
    const preferredSku = hasPreferredSku ? normSku(input.preferredSku) : normSku(prevSettings?.preferred_sku);
    const productionTime = hasProdTime ? nextProdTime : (prevSettings?.production_time != null ? Number(prevSettings.production_time) : null);
    const freightTime = hasFreightTime ? nextFreightTime : (prevSettings?.freight_time != null ? Number(prevSettings.freight_time) : null);
    const stocks = Object.fromEntries(STOCK_FIELDS.map(([key, col]) => [
      key,
      Object.hasOwn(nextStocks, key) ? nextStocks[key] : Number(prevSettings?.[col] ?? 0),
    ]));
    const cartonLength = nextCarton.length !== undefined ? nextCarton.length : (prevSettings?.carton_length != null ? Number(prevSettings.carton_length) : null);
    const cartonWidth = nextCarton.width !== undefined ? nextCarton.width : (prevSettings?.carton_width != null ? Number(prevSettings.carton_width) : null);
    const cartonHeight = nextCarton.height !== undefined ? nextCarton.height : (prevSettings?.carton_height != null ? Number(prevSettings.carton_height) : null);
    const cartonWeight = nextCarton.weight !== undefined ? nextCarton.weight : (prevSettings?.carton_weight != null ? Number(prevSettings.carton_weight) : null);
    const unitsPerCarton = nextCarton.unitsPerCarton !== undefined ? nextCarton.unitsPerCarton : (prevSettings?.units_per_carton != null ? Number(prevSettings.units_per_carton) : null);

    const stmts = [
      {
        sql: `INSERT INTO product_settings (
                profile_id, asin, hidden, preferred_sku, production_time, freight_time,
                stock_production, stock_inbound, stock_inbound_3pl, stock_inbound_awd, stock_3pl, stock_3pl_fba,
                carton_length, carton_width, carton_height, carton_weight, units_per_carton, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                hidden = excluded.hidden,
                preferred_sku = excluded.preferred_sku,
                production_time = excluded.production_time,
                freight_time = excluded.freight_time,
                stock_production = excluded.stock_production,
                stock_inbound = excluded.stock_inbound,
                stock_inbound_3pl = excluded.stock_inbound_3pl,
                stock_inbound_awd = excluded.stock_inbound_awd,
                stock_3pl = excluded.stock_3pl,
                stock_3pl_fba = excluded.stock_3pl_fba,
                carton_length = excluded.carton_length,
                carton_width = excluded.carton_width,
                carton_height = excluded.carton_height,
                carton_weight = excluded.carton_weight,
                units_per_carton = excluded.units_per_carton,
                updated_at = excluded.updated_at`,
        args: [
          profileId, asin, hidden ? 1 : 0, preferredSku, productionTime, freightTime,
          stocks.production, stocks.inbound, stocks.inboundTo3pl, stocks.inboundToAwd, stocks.tpl, stocks.tplToFba,
          cartonLength, cartonWidth, cartonHeight, cartonWeight, unitsPerCarton, at,
        ],
      },
    ];

    const oldCost = {
      production_cost: prevCost?.production_cost != null ? Number(prevCost.production_cost) : null,
      freight_cost: prevCost?.freight_cost != null ? Number(prevCost.freight_cost) : null,
    };
    const newCost = {
      production_cost: hasProdCost ? nextProdCost : oldCost.production_cost,
      freight_cost: hasFreightCost ? nextFreightCost : oldCost.freight_cost,
    };
    if (hasProdCost || hasFreightCost) {
      if (newCost.production_cost == null && newCost.freight_cost == null) {
        stmts.push({
          sql: "DELETE FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ''",
          args: [profileId, asin],
        });
      } else {
        stmts.push({
          sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
                VALUES (?, ?, '', '', ?, ?, ?)
                ON CONFLICT (profile_id, asin, start_date) DO UPDATE SET
                  production_cost = excluded.production_cost,
                  freight_cost = excluded.freight_cost,
                  updated_at = excluded.updated_at`,
          args: [profileId, asin, newCost.production_cost, newCost.freight_cost, at],
        });
      }
    }

    const logs = [];
    const prevHidden = Boolean(prevSettings?.hidden);
    if (prevHidden !== hidden) logs.push({ field: "hidden", old: prevHidden, new: hidden });
    if (oldCost.production_cost !== newCost.production_cost || oldCost.freight_cost !== newCost.freight_cost) {
      logs.push({ field: "unit_costs", old: oldCost, new: newCost });
    }
    // The other settings are logged too, one entry per group that changed.
    const prevNum = col => (prevSettings?.[col] != null ? Number(prevSettings[col]) : null);
    const prevPreferredSku = normSku(prevSettings?.preferred_sku);
    const settingGroups = [
      ["preferred_sku", prevPreferredSku || null, preferredSku || null],
      ["lead_times",
        { production_time: prevNum("production_time"), freight_time: prevNum("freight_time") },
        { production_time: productionTime, freight_time: freightTime }],
      ["stocks",
        Object.fromEntries(STOCK_FIELDS.map(([key, col]) => [key, Number(prevSettings?.[col] ?? 0)])),
        stocks],
      ["carton",
        { length: prevNum("carton_length"), width: prevNum("carton_width"), height: prevNum("carton_height"), weight: prevNum("carton_weight"), units_per_carton: prevNum("units_per_carton") },
        { length: cartonLength, width: cartonWidth, height: cartonHeight, weight: cartonWeight, units_per_carton: unitsPerCarton }],
    ];
    for (const [field, old, next] of settingGroups) {
      if (JSON.stringify(old) !== JSON.stringify(next)) logs.push({ field, old, new: next });
    }
    if (logs.length) stmts.push(...logProductChangeStmts(profileId, asin, logs, at));
    await tx.batch(stmts);
    await tx.commit();
  } finally {
    tx.close();
  }

  const { products, updatedAt, reloadError } = await reloadProductsAfterSave(db, profileId);
  return { committed: true, product: products ? products.find(p => p.asin === asin) || null : null, products, updatedAt, ...(reloadError ? { reloadError } : {}) };
}

/**
 * Refreshes products from read-only Selling Partner API (inventory, catalog/pricing/fees, and
 * merchant listings report) and Amazon Ads product metadata (titles & images), then returns the
 * updated product list along with any non-fatal upstream warnings.
 */
export async function refreshProductCatalog(db, { profileId, timeZone = "America/Los_Angeles", ads = null, sp = null, now = Date.now, deadline = now() + 25_000, sleep = ms => new Promise(r => setTimeout(r, ms)), listingWaitMs = 0 } = {}) {
  await migrate(db);
  const warnings = [];
  const iso = () => new Date(now()).toISOString();
  const today = todayIn(timeZone, now());
  const timeUp = (reserve = 1_500) => now() + reserve >= deadline;
  // Steps the time limit cut, so the page doesn't call a partial refresh complete.
  const skipped = [];
  const hasTime = step => {
    if (!timeUp()) return true;
    skipped.push(step);
    return false;
  };

  if (sp) {
    if (hasTime("inventory")) {
      try {
        await refreshInventory(db, sp, profileId, today, iso(), { timeUp });
      } catch (err) {
        warnings.push(`Inventory refresh: ${err.message}`);
      }
    }

    // Collect any pending merchant listings report, or request one when none is open/fresh.
    if (hasTime("listings report")) {
      try {
        let reconcileComplete = true;
        try {
          ({ complete: reconcileComplete } = await reconcileRequestingReports(db, sp, { profileId, reportType: MERCHANT_LISTINGS, at: iso(), nowMs: now(), timeUp }));
        } catch (err) {
          reconcileComplete = false;
          warnings.push(`Listings reconciliation: ${err.message}`);
        }
        const { rows: openReqs } = await db.execute({
          sql: "SELECT report_id, requested_at FROM sp_report_requests WHERE profile_id = ? AND report_type = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS') ORDER BY requested_at DESC LIMIT 1",
          args: [profileId, MERCHANT_LISTINGS],
        });
        let reportId = openReqs[0]?.report_id || null;
        let reportRequestedAt = openReqs[0]?.requested_at || null;
        let alreadyPending = false;
        let deferredByRetry = false;
        if (!reportId) {
          const { rows: lastSync } = await db.execute({
            sql: "SELECT status, synced_at, attempts, failed_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = 'SNAPSHOT' AND start_date = ''",
            args: [profileId, MERCHANT_LISTINGS],
          });
          const ls = lastSync[0] || null;
          if (isListingsDue(ls, now())) {
            const placeholder = `reserved:${randomUUID()}`;
            const optionsJson = JSON.stringify(MERCHANT_LISTINGS_OPTIONS);
            const reqAt = iso();
            const reserved = await reserveReportRequest(db, {
              placeholder,
              profileId,
              reportType: MERCHANT_LISTINGS,
              period: "SNAPSHOT",
              start: "",
              end: "",
              optionsJson,
              nowMs: now(),
              at: reqAt,
              blockUnreconciled: !reconcileComplete,
            });
            if (reserved) {
              reportId = await createAndRecordReport(db, {
                sp,
                placeholder,
                profileId,
                reportType: MERCHANT_LISTINGS,
                period: "SNAPSHOT",
                start: "",
                end: "",
                optionsJson,
                createArgs: { reportType: MERCHANT_LISTINGS, options: MERCHANT_LISTINGS_OPTIONS },
                at: iso(),
              });
              reportRequestedAt = reqAt;
            } else {
              alreadyPending = true;
            }
          } else if (ls && (ls.status === "failed" || Number(ls.attempts) > 0)) {
            deferredByRetry = true;
          }
        }
        let listingsHandled = false;
        if (reportId && !timeUp()) {
          const waitUntil = Math.min(deadline - 2_000, now() + Math.max(0, listingWaitMs));
          const expired = Boolean(reportRequestedAt && Date.parse(reportRequestedAt) && now() - Date.parse(reportRequestedAt) > LISTINGS_GIVE_UP_MS);
          for (;;) {
            let report;
            try {
              report = await sp.getReport(reportId);
            } catch (err) {
              if (expired && /HTTP 404\b/.test(err.message)) {
                await failMerchantListingsReport(db, { profileId, reportId, at: iso(), error: "Report not found after 24 hours" });
                warnings.push("Listings report: Report not found after 24 hours.");
                listingsHandled = true;
                break;
              }
              throw err;
            }
            const state = report.processingStatus;
            if (state === "DONE" && report.reportDocumentId) {
              let text;
              try {
                text = await sp.getDocument(report.reportDocumentId);
              } catch (err) {
                if (expired) {
                  await failMerchantListingsReport(db, { profileId, reportId, at: iso(), error: "Not ready after 24 hours" });
                }
                throw err;
              }
              await importMerchantListings(db, { profileId, text, at: iso(), channelAt: reportObservedAt(report, iso()), reportId, expired });
              listingsHandled = true;
              break;
            }
            if (state === "CANCELLED") {
              await recordListingsCancelled(db, { profileId, reportId, at: iso(), nowMs: now() });
              warnings.push("Listings report was cancelled by Amazon; cached listings shown until the next refresh.");
              listingsHandled = true;
              break;
            }
            if (state === "FATAL" || expired) {
              const reason = state === "FATAL" ? "Amazon could not produce the report" : "Not ready after 24 hours";
              await failMerchantListingsReport(db, { profileId, reportId, at: iso(), error: reason });
              warnings.push(`Listings report: ${reason}.`);
              listingsHandled = true;
              break;
            }
            if (state && state !== "IN_QUEUE") {
              await db.execute({ sql: "UPDATE sp_report_requests SET status = ?, updated_at = ? WHERE report_id = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS')", args: [state, iso(), reportId] });
            }
            if (now() + 2_000 >= waitUntil) break;
            await sleep(2_000);
          }
          if (!listingsHandled) {
            warnings.push("Listings report is still processing on Amazon; cached listings shown until it finishes.");
          }
        } else if (reportId || alreadyPending) {
          warnings.push("Listings report is still processing on Amazon; cached listings shown until it finishes.");
        } else if (deferredByRetry) {
          warnings.push("Listings report recently failed on Amazon; retrying later.");
        }
      } catch (err) {
        warnings.push(`Listings report: ${err.message}`);
      }
    }

    if (hasTime("catalog")) {
      try {
        const extraKnown = await db.execute({
          sql: `SELECT asin FROM sp_products WHERE profile_id = ? AND asin <> ''
                UNION SELECT asin FROM product_settings WHERE profile_id = ?
                UNION SELECT asin FROM product_costs WHERE profile_id = ?
                UNION SELECT asin FROM ads_product_ads WHERE profile_id = ?`,
          args: [profileId, profileId, profileId, profileId],
        });
        const spAsins = await knownAsins(db, profileId);
        const allAsins = [...new Set([...spAsins, ...extraKnown.rows.map(r => String(r.asin).trim().toUpperCase()).filter(a => ASIN_RE.test(a))])].sort();
        const due = await catalogRemaining(db, profileId, today, allAsins);
        const target = due.length ? due : allAsins;
        if (target.length) {
          const { errors, complete } = await refreshCatalog(db, sp, profileId, today, target, iso(), { timeUp });
          if (errors.length) warnings.push(...errors);
          if (!complete) warnings.push("Catalog refresh stopped before covering all products; refresh again to finish the rest.");
        }
      } catch (err) {
        warnings.push(`Catalog refresh: ${err.message}`);
      }
    }
  }

  if (ads && hasTime("product images")) {
    try {
      const spKnown = await db.execute({
        sql: `SELECT asin FROM sp_products WHERE profile_id = ? AND asin <> ''
              UNION SELECT asin FROM sp_inventory WHERE profile_id = ? AND asin <> ''
              UNION SELECT asin FROM sp_sales_traffic WHERE profile_id = ? AND asin <> ''
              UNION SELECT asin FROM product_settings WHERE profile_id = ? AND asin <> ''`,
        args: [profileId, profileId, profileId, profileId],
      });
      const extraAsins = spKnown.rows.map(r => String(r.asin).trim().toUpperCase()).filter(a => ASIN_RE.test(a));
      await refreshProducts(db, ads, profileId, iso(), {
        timeoutMs: Math.max(1_000, deadline - now()),
        extraAsins,
      });
    } catch (err) {
      warnings.push(`Product images: ${err.message}`);
    }
  }
  if (skipped.length) warnings.push(`Ran out of time before refreshing ${skipped.join(", ")}; refresh again to finish.`);

  return { ...(await listProducts(db, profileId)), warnings };
}
