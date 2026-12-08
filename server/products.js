import { randomUUID } from "node:crypto";
import { imageSource, refreshProducts } from "./ads/products.js";
import { migrate } from "./db.js";
import { todayIn } from "./http.js";
import { MERCHANT_LISTINGS, catalogRemaining, knownAsins, refreshCatalog, refreshInventory, storeMerchantListings } from "./spapi/sync.js";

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

const optionalNonNegNumber = (raw, label, { asCents = false } = {}) => {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "boolean") throw new ValidationError(`${label} must be 0 or more.`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new ValidationError(`${label} must be 0 or more.`);
  return asCents ? cents(n) : n;
};

const optionalNonNegInt = (raw, label, { defaultZero = false } = {}) => {
  if (raw === undefined || raw === null || raw === "") return defaultZero ? 0 : null;
  if (typeof raw === "boolean") throw new ValidationError(`${label} must be a whole number of 0 or more.`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new ValidationError(`${label} must be a whole number of 0 or more.`);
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
                     updated_at DESC`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, product_name, total, fulfillable, synced_at
            FROM sp_inventory
            WHERE profile_id = ? AND asin <> '' AND date = (SELECT MAX(date) FROM sp_inventory WHERE profile_id = ?)
            ORDER BY total DESC, sku ASC`,
      args: [profileId, profileId],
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
            FROM sp_sales_traffic
            WHERE profile_id = ? AND asin <> '' AND sku <> ''
            ORDER BY start_date DESC`,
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

  for (const r of spRows.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = normSku(r.sku);
    if (!entry.spSku && sku) entry.spSku = sku;
    if (!entry.title && normTitle(r.title)) entry.title = normTitle(r.title);
    if (entry.price == null && r.price != null && Number.isFinite(Number(r.price))) entry.price = Number(r.price);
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
    const sku = entry.spSku || entry.invSku || entry.adSku || entry.salesSku || preferredSku;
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
  const { products, updatedAt } = await listProducts(db, profileId);
  return { updated: normalized.length, products, updatedAt };
}

/** Validates and saves full product settings + default unit costs from the Edit product modal. */
export async function saveProductDetails(db, profileId, rawAsin, input = {}, at = new Date().toISOString()) {
  const asin = normalizeAsin(rawAsin);
  if (!input || typeof input !== "object") throw new ValidationError("Invalid product update.");
  const hidden = Boolean(input.hidden);
  const preferredSku = normSku(input.preferredSku);
  const productionCost = optionalNonNegNumber(input.productionCost, "Production cost", { asCents: true });
  const freightCost = optionalNonNegNumber(input.freightCost, "Freight cost", { asCents: true });
  const productionTime = optionalNonNegInt(input.productionTime, "Production time");
  const freightTime = optionalNonNegInt(input.freightTime, "Freight time");
  const rawStocks = input.stocks && typeof input.stocks === "object" ? input.stocks : {};
  const stocks = {};
  for (const [key, , label] of STOCK_FIELDS) {
    stocks[key] = optionalNonNegInt(rawStocks[key], label, { defaultZero: true });
  }
  const rawCarton = input.carton && typeof input.carton === "object" ? input.carton : {};
  const cartonLength = optionalNonNegNumber(rawCarton.length, "Carton length");
  const cartonWidth = optionalNonNegNumber(rawCarton.width, "Carton width");
  const cartonHeight = optionalNonNegNumber(rawCarton.height, "Carton height");
  const cartonWeight = optionalNonNegNumber(rawCarton.weight, "Carton weight");
  const unitsPerCarton = optionalNonNegInt(rawCarton.unitsPerCarton, "Units per carton");

  await migrate(db);
  const tx = await db.transaction("write");
  try {
    const [prevSettingsRes, prevCostRes] = await tx.batch([
      { sql: "SELECT * FROM product_settings WHERE profile_id = ? AND asin = ?", args: [profileId, asin] },
      { sql: "SELECT production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ''", args: [profileId, asin] },
    ]);
    const prevSettings = prevSettingsRes.rows[0] || null;
    const prevCost = prevCostRes.rows[0] || null;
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
    if (productionCost == null && freightCost == null) {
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
        args: [profileId, asin, productionCost, freightCost, at],
      });
    }

    const logs = [];
    const prevHidden = Boolean(prevSettings?.hidden);
    if (prevHidden !== hidden) logs.push({ field: "hidden", old: prevHidden, new: hidden });
    const oldCost = {
      production_cost: prevCost?.production_cost != null ? Number(prevCost.production_cost) : null,
      freight_cost: prevCost?.freight_cost != null ? Number(prevCost.freight_cost) : null,
    };
    const newCost = { production_cost: productionCost, freight_cost: freightCost };
    if (oldCost.production_cost !== newCost.production_cost || oldCost.freight_cost !== newCost.freight_cost) {
      logs.push({ field: "unit_costs", old: oldCost, new: newCost });
    }
    if (logs.length) stmts.push(...logProductChangeStmts(profileId, asin, logs, at));
    await tx.batch(stmts);
    await tx.commit();
  } finally {
    tx.close();
  }

  const { products, updatedAt } = await listProducts(db, profileId);
  return { product: products.find(p => p.asin === asin) || null, products, updatedAt };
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

  if (sp) {
    if (!timeUp()) {
      try {
        await refreshInventory(db, sp, profileId, today, iso(), { timeUp });
      } catch (err) {
        warnings.push(`Inventory refresh: ${err.message}`);
      }
    }

    // Collect any pending merchant listings report, or request one when none is open/fresh.
    if (!timeUp()) {
      try {
        const { rows: openReqs } = await db.execute({
          sql: "SELECT report_id FROM sp_report_requests WHERE profile_id = ? AND report_type = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS') ORDER BY requested_at DESC LIMIT 1",
          args: [profileId, MERCHANT_LISTINGS],
        });
        let reportId = openReqs[0]?.report_id || null;
        if (!reportId) {
          const { rows: lastSync } = await db.execute({
            sql: "SELECT synced_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = 'SNAPSHOT' AND start_date = '' AND status IN ('done', 'empty')",
            args: [profileId, MERCHANT_LISTINGS],
          });
          const lastAt = lastSync[0]?.synced_at ? Date.parse(lastSync[0].synced_at) : 0;
          if (!lastAt || now() - lastAt > 20 * 3600_000) {
            const placeholder = `reserved:${randomUUID()}`;
            const reserved = await db.execute({
              sql: `INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at)
                    SELECT ?, ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', ?, ?
                    WHERE NOT EXISTS (
                      SELECT 1 FROM sp_report_requests
                      WHERE profile_id = ? AND report_type = ? AND status IN ('IN_QUEUE', 'IN_PROGRESS', 'REQUESTING')
                    )`,
              args: [placeholder, profileId, MERCHANT_LISTINGS, iso(), iso(), profileId, MERCHANT_LISTINGS],
            });
            if (reserved.rowsAffected) {
              try {
                reportId = await sp.createReport({ reportType: MERCHANT_LISTINGS });
                await db.execute({
                  sql: "UPDATE sp_report_requests SET report_id = ?, status = 'IN_QUEUE', updated_at = ? WHERE report_id = ?",
                  args: [reportId, iso(), placeholder],
                });
              } catch (err) {
                await db.execute({ sql: "DELETE FROM sp_report_requests WHERE report_id = ?", args: [placeholder] }).catch(() => {});
                throw err;
              }
            }
          }
        }
        if (reportId && !timeUp()) {
          const waitUntil = Math.min(deadline - 2_000, now() + Math.max(0, listingWaitMs));
          for (;;) {
            const report = await sp.getReport(reportId);
            if (report.processingStatus === "DONE" && report.reportDocumentId) {
              const text = await sp.getDocument(report.reportDocumentId);
              await storeMerchantListings(db, { profileId, text, at: iso() });
              await db.execute({ sql: "UPDATE sp_report_requests SET status = 'DONE', updated_at = ? WHERE report_id = ?", args: [iso(), reportId] });
              break;
            }
            if (report.processingStatus === "CANCELLED" || report.processingStatus === "FATAL") {
              await db.execute({ sql: "UPDATE sp_report_requests SET status = ?, updated_at = ? WHERE report_id = ?", args: [report.processingStatus, iso(), reportId] });
              break;
            }
            if (report.processingStatus && report.processingStatus !== "IN_QUEUE") {
              await db.execute({ sql: "UPDATE sp_report_requests SET status = ?, updated_at = ? WHERE report_id = ?", args: [report.processingStatus, iso(), reportId] });
            }
            if (now() + 2_000 >= waitUntil) break;
            await sleep(2_000);
          }
        }
      } catch (err) {
        warnings.push(`Listings report: ${err.message}`);
      }
    }

    if (!timeUp()) {
      try {
        const extraKnown = await db.execute({
          sql: "SELECT asin FROM product_settings WHERE profile_id = ? UNION SELECT asin FROM product_costs WHERE profile_id = ? UNION SELECT asin FROM ads_product_ads WHERE profile_id = ?",
          args: [profileId, profileId, profileId],
        });
        const spAsins = await knownAsins(db, profileId);
        const allAsins = [...new Set([...spAsins, ...extraKnown.rows.map(r => String(r.asin).trim().toUpperCase()).filter(a => ASIN_RE.test(a))])].sort();
        const due = await catalogRemaining(db, profileId, today, allAsins);
        const target = due.length ? due : allAsins;
        if (target.length) {
          const { errors } = await refreshCatalog(db, sp, profileId, today, target, iso(), { timeUp });
          if (errors.length) warnings.push(...errors);
        }
      } catch (err) {
        warnings.push(`Catalog refresh: ${err.message}`);
      }
    }
  }

  if (ads && !timeUp()) {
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

  return { ...(await listProducts(db, profileId)), warnings };
}
