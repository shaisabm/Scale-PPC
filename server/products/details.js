import { createAdsClient } from "../amazon/ads.js";
import { pickProductImage, refreshProducts } from "../ads/products.js";
import { requireUser } from "../auth.js";
import { adsConfig } from "../config.js";
import { getDb, migrate } from "../db.js";
import { isoDate, json, todayIn } from "../http.js";
import { costOn } from "../mcp/lib/products.js";
import { createSpClient, hasSpCredentials, spConfig } from "../spapi/client.js";
import { catalogAsins, refreshCatalog, refreshInventory } from "../spapi/sync.js";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const hasAdsCreds = (env = process.env) => ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(k => env[k]);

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
  if (raw === null || String(raw).trim() === "") return null;
  if (typeof raw !== "number" && typeof raw !== "string") throw new ProductInputError(`${label} must be a number.`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new ProductInputError(`${label} must be 0 or greater.`);
  if (n > 1_000_000_000) throw new ProductInputError(`${label} is too large.`);
  const out = cents(n);
  if (!Number.isFinite(out)) throw new ProductInputError(`${label} is too large.`);
  return out;
};

const parseLeadTime = (raw, label) => {
  if (raw === undefined) return undefined;
  if (raw === null || String(raw).trim() === "") return null;
  if (typeof raw !== "number" && typeof raw !== "string") throw new ProductInputError(`${label} must be a whole number of days.`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 3650) throw new ProductInputError(`${label} must be a whole number between 0 and 3650 days.`);
  return n;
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

async function refreshAfterMutation(db, profileId, asin, today) {
  try {
    const state = await listProducts(db, profileId, { today });
    return { saved: true, ...state, product: state.products.find(p => p.asin === asin) || null };
  } catch (err) {
    return { saved: true, refreshFailed: true, refreshError: err.message };
  }
}

async function parentAsinFor(db, profileId, asin) {
  const { rows } = await db.execute({
    sql: `SELECT parent_asin FROM sp_products WHERE profile_id = ? AND asin = ? AND parent_asin <> '' AND parent_asin <> asin
          ORDER BY updated_at DESC LIMIT 1`,
    args: [profileId, asin],
  });
  if (rows.length) return String(rows[0].parent_asin).trim().toUpperCase();
  const st = await db.execute({
    sql: `SELECT parent_asin FROM sp_sales_traffic WHERE profile_id = ? AND asin = ? AND parent_asin <> '' AND parent_asin <> asin
          ORDER BY start_date DESC LIMIT 1`,
    args: [profileId, asin],
  });
  return st.rows.length ? String(st.rows[0].parent_asin).trim().toUpperCase() : "";
}

/**
 * Lists all known products for a seller profile with status, SKUs, parent ASIN, images,
 * user-managed product settings, default costs, and dated landing cost schedules.
 */
export async function listProducts(db, profileId, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles") } = {}) {
  await migrate(db);
  const [spRows, invRows, salesRows, adsProdRows, productAdRows, adsDailyRows, costRows, settingRows, parentRows] = await db.batch([
    {
      sql: `SELECT asin, sku, parent_asin, title, price, image_url, status, status_updated_at, updated_at
            FROM sp_products WHERE profile_id = ? AND asin <> ''
            ORDER BY updated_at DESC, CASE WHEN sku = '' THEN 1 ELSE 0 END, sku ASC`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, product_name, date, total, synced_at
            FROM sp_inventory WHERE profile_id = ? AND asin <> ''
            ORDER BY date DESC, total DESC, sku ASC`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, parent_asin, MAX(start_date) AS latest_date
            FROM sp_sales_traffic WHERE profile_id = ? AND asin <> ''
            GROUP BY asin, sku, parent_asin
            ORDER BY latest_date DESC`,
      args: [profileId],
    },
    {
      sql: "SELECT asin, title, image_url, updated_at FROM ads_products WHERE profile_id = ? AND asin <> ''",
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, state, synced_at
            FROM ads_product_ads WHERE profile_id = ? AND asin <> ''
            ORDER BY CASE state WHEN 'enabled' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, synced_at DESC`,
      args: [profileId],
    },
    {
      sql: "SELECT DISTINCT asin FROM ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND asin <> ''",
      args: [profileId],
    },
    {
      sql: `SELECT asin, start_date, end_date, production_cost, freight_cost, updated_at
            FROM product_costs WHERE profile_id = ? AND asin <> ''
            ORDER BY asin ASC, start_date DESC`,
      args: [profileId],
    },
    {
      sql: "SELECT * FROM product_settings WHERE profile_id = ? AND asin <> ''",
      args: [profileId],
    },
    {
      sql: "SELECT parent_asin, short_name, updated_at FROM parent_product_settings WHERE profile_id = ? AND parent_asin <> ''",
      args: [profileId],
    },
  ], "read");

  const productsByAsin = new Map();
  const ensure = rawAsin => {
    const asin = String(rawAsin || "").trim().toUpperCase();
    if (!ASIN_RE.test(asin)) return null;
    let entry = productsByAsin.get(asin);
    if (!entry) {
      entry = {
        asin,
        parentAsin: "",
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
    if (val && val > entry.updatedAt) entry.updatedAt = val;
  };

  for (const r of spRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    if (!e.parentAsin && r.parent_asin && String(r.parent_asin).trim().toUpperCase() !== e.asin) {
      e.parentAsin = String(r.parent_asin).trim().toUpperCase();
    }
    if (!e.title && r.title) e.title = String(r.title);
    if (e.price == null && r.price != null && Number.isFinite(Number(r.price))) e.price = Number(r.price);
    if (r.image_url) e.spImages.push(String(r.image_url));
    if (r.status) {
      const obsAt = String(r.status_updated_at || r.updated_at || "");
      if (!e.explicitStatus || obsAt > e.explicitStatusAt) {
        e.explicitStatus = String(r.status);
        e.explicitStatusAt = obsAt;
      }
    }
    if (String(r.sku || "").trim() && r.price != null) e.hasOffer = true;
    bumpUpdated(e, r.updated_at);
  }
  const latestInvDate = invRows.rows[0]?.date || "";
  for (const r of invRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    if (!e.title && r.product_name) e.title = String(r.product_name);
    if (r.date === latestInvDate && Number(r.total) > 0) e.hasInventory = true;
    bumpUpdated(e, r.synced_at);
  }
  for (const r of salesRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    addSku(e, r.sku);
    if (!e.parentAsin && r.parent_asin && String(r.parent_asin).trim().toUpperCase() !== e.asin) {
      e.parentAsin = String(r.parent_asin).trim().toUpperCase();
    }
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

  const settingsMap = new Map();
  for (const r of settingRows.rows) {
    const e = ensure(r.asin);
    if (!e) continue;
    settingsMap.set(e.asin, r);
    if (r.preferred_sku) addSku(e, r.preferred_sku);
    bumpUpdated(e, r.updated_at);
  }
  const parentMap = new Map(parentRows.rows.map(r => [String(r.parent_asin).trim().toUpperCase(), r]));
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
    const parentSetting = e.parentAsin ? parentMap.get(e.parentAsin) : null;
    if (parentSetting?.updated_at && String(parentSetting.updated_at) > e.updatedAt) {
      e.updatedAt = String(parentSetting.updated_at);
    }
    if (e.updatedAt > latestUpdate) latestUpdate = e.updatedAt;

    const defCost = e.costs.find(c => !c.start_date) || null;
    const datedRaw = e.costs.filter(c => Boolean(c.start_date)).sort((a, b) => b.start_date.localeCompare(a.start_date));
    const activeDated = costOn(datedRaw, today);
    const preferredSku = String(s?.preferred_sku || "").trim() || e.skus[0] || "";
    const status = e.explicitStatus || (e.hasInventory || e.hasOffer || e.hasActiveAd ? "Active" : "Inactive");
    const obsolete = Boolean(s?.obsolete);
    const validImg = pickProductImage(e.adsImages, e.spImages);

    products.push({
      asin: e.asin,
      parentAsin: e.parentAsin,
      status,
      obsolete,
      obsoleteDisplay: obsolete ? "True" : "False",
      image: validImg ? `/api/ads/product-image?asin=${encodeURIComponent(e.asin)}` : null,
      price: e.price,
      title: e.title,
      preferredSku,
      skus: preferredSku && !e.skus.includes(preferredSku) ? [preferredSku, ...e.skus] : e.skus,
      shortName: String(s?.short_name || ""),
      parentShortName: e.parentAsin ? String(parentSetting?.short_name || "") : "",
      productionCost: defCost?.production_cost != null ? Number(defCost.production_cost) : null,
      freightCost: defCost?.freight_cost != null ? Number(defCost.freight_cost) : null,
      customProductionCost: activeDated?.production_cost != null ? Number(activeDated.production_cost) : null,
      customFreightCost: activeDated?.freight_cost != null ? Number(activeDated.freight_cost) : null,
      productionLeadTime: s?.production_lead_time != null ? Number(s.production_lead_time) : null,
      freightLeadTime: s?.freight_lead_time != null ? Number(s.freight_lead_time) : null,
      note: String(s?.note || ""),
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
export async function updateProduct(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), at = new Date().toISOString() } = {}) {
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
  const hasExpectedParent = has(input, "expectedParentAsin");
  const expectedParentAsin = hasExpectedParent ? String(input.expectedParentAsin || "").trim().toUpperCase() : "";

  let parentAsin = "";
  const tx = await db.transaction("write");
  try {
    if (parentShortName !== undefined) {
      parentAsin = await parentAsinFor(tx, profileId, asin);
      if (!parentAsin) {
        throw new ProductInputError("Parent short name can only be set when Amazon reports a parent ASIN for this product.");
      }
      if (hasExpectedParent && expectedParentAsin !== parentAsin) {
        throw new ProductInputError("This product's parent ASIN changed since the page loaded. Reload and try again.", 409);
      }
    }
    const touchesSettings = [obsolete, preferredSku, shortName, productionLeadTime, freightLeadTime, note].some(v => v !== undefined);
    if (touchesSettings) {
      const existing = (await tx.execute({
        sql: "SELECT * FROM product_settings WHERE profile_id = ? AND asin = ?",
        args: [profileId, asin],
      })).rows[0];
      const next = {
        obsolete: obsolete !== undefined ? (obsolete ? 1 : 0) : Number(existing?.obsolete || 0),
        hidden: Number(existing?.hidden || 0),
        preferredSku: preferredSku !== undefined ? preferredSku : String(existing?.preferred_sku || ""),
        shortName: shortName !== undefined ? shortName : String(existing?.short_name || ""),
        productionLeadTime: productionLeadTime !== undefined ? productionLeadTime : (existing?.production_lead_time ?? null),
        freightLeadTime: freightLeadTime !== undefined ? freightLeadTime : (existing?.freight_lead_time ?? null),
        note: note !== undefined ? note : String(existing?.note || ""),
      };
      await tx.execute({
        sql: `INSERT INTO product_settings (profile_id, asin, obsolete, hidden, preferred_sku, short_name, production_lead_time, freight_lead_time, note, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                obsolete = excluded.obsolete,
                preferred_sku = excluded.preferred_sku,
                short_name = excluded.short_name,
                production_lead_time = excluded.production_lead_time,
                freight_lead_time = excluded.freight_lead_time,
                note = excluded.note,
                updated_at = excluded.updated_at`,
        args: [profileId, asin, next.obsolete, next.hidden, next.preferredSku, next.shortName, next.productionLeadTime, next.freightLeadTime, next.note, at],
      });
    }

    if (parentShortName !== undefined) {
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
    await tx.commit();
  } finally {
    tx.close();
  }

  return refreshAfterMutation(db, profileId, asin, today);
}

/** Creates or updates a dated landing cost row in product_costs. */
export async function saveLandingCost(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), at = new Date().toISOString() } = {}) {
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
    await tx.commit();
  } finally {
    tx.close();
  }

  return refreshAfterMutation(db, profileId, asin, today);
}

/** Deletes a dated landing cost row from product_costs. */
export async function deleteLandingCost(db, profileId, input, { today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles") } = {}) {
  await migrate(db);
  if (!input || typeof input !== "object") throw new ProductInputError("Invalid delete payload.");
  const asin = normalizeAsin(input.asin);
  const startDate = validDate(input.startDate, "Start date", { required: true });
  await db.execute({
    sql: "DELETE FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
    args: [profileId, asin, startDate],
  });
  return refreshAfterMutation(db, profileId, asin, today);
}

/**
 * Refreshes product inventory, catalog details (price, parent ASIN, status, image), and Ads
 * product metadata through read-only API clients, returning updated product details.
 */
export async function refreshProductCatalog(db, { profileId, sp, ads, timeZone = "America/Los_Angeles", deadline = Date.now() + 25_000, now = Date.now, cursor = "", reset = false } = {}) {
  await migrate(db);
  const today = todayIn(timeZone, now());
  const at = new Date(now()).toISOString();
  const warnings = [];
  const summary = { inventoryCount: 0, catalogErrors: 0, metadataUpdated: 0, nextCursor: null };
  const startFrom = reset ? "" : String(cursor || "").trim().toUpperCase();

  if (sp) {
    if (!startFrom) {
      try {
        summary.inventoryCount = await refreshInventory(db, sp, profileId, today, at, { timeUp: () => now() + 3000 >= deadline });
      } catch (err) {
        warnings.push(`Inventory refresh: ${err.message}`);
      }
    }
    const allAsins = await catalogAsins(db, profileId, profileId);
    const { rows: notFoundRows } = await db.execute({
      sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND status = 'failed' AND error LIKE '%HTTP 404%'",
      args: [profileId, today],
    });
    const missingToday = new Set(notFoundRows.map(r => String(r.asin)));
    const due = allAsins.filter(a => !missingToday.has(a));
    const resumed = startFrom ? due.filter(a => a >= startFrom) : due;
    const asins = resumed.length || !startFrom ? resumed : due;
    if (asins.length) {
      if (now() + 3000 >= deadline) {
        summary.nextCursor = asins[0];
        warnings.push("Catalog refresh stopped at the time limit; remaining products can be resumed.");
      } else {
        let stoppedAt = null;
        const cat = await refreshCatalog(db, sp, profileId, today, asins, at, {
          timeUp: () => now() + 2000 >= deadline,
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
    try {
      const asins = await catalogAsins(db, profileId, profileId);
      summary.metadataUpdated = await refreshProducts(db, ads, profileId, at, { timeoutMs: Math.max(2000, Math.min(8000, deadline - now())), extraAsins: asins });
    } catch (err) {
      warnings.push(`Ads metadata refresh: ${err.message}`);
    }
  }

  const state = await listProducts(db, profileId, { today });
  return { ...state, summary, warnings };
}

async function hydrateMissingCatalog(db, { profileId, createSp, createAds, timeZone = "America/Los_Angeles", now = Date.now } = {}) {
  const today = todayIn(timeZone, now());
  const state = await listProducts(db, profileId, { today });
  const { rows: unhydratedRows } = await db.execute({
    sql: "SELECT DISTINCT asin FROM sp_products WHERE profile_id = ? AND asin <> '' AND status = ''",
    args: [profileId],
  });
  const missingStatus = new Set(unhydratedRows.map(r => String(r.asin)));
  const { rows: snapRows } = await db.execute({
    sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND (status = 'done' OR (status = 'failed' AND error LIKE '%HTTP 404%'))",
    args: [profileId, today],
  });
  const checkedToday = new Set(snapRows.map(r => String(r.asin)));
  const { rows: missing404Rows } = await db.execute({
    sql: "SELECT asin FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND status = 'failed' AND error LIKE '%HTTP 404%'",
    args: [profileId, today],
  });
  const missing404 = new Set(missing404Rows.map(r => String(r.asin)));
  const activeNoImage = state.products
    .filter(p => p.status === "Active" && !p.image && !checkedToday.has(p.asin))
    .map(p => p.asin);
  const candidates = [...new Set([...missingStatus, ...activeNoImage])].filter(a => !missing404.has(a));
  if (!candidates.length) return state;

  const deadline = now() + 8_000;
  const sp = createSp ? createSp({ deadline }) : (hasSpCredentials() ? createSpClient(spConfig(), { deadline }) : null);
  const ads = createAds ? createAds() : (hasAdsCreds() ? createAdsClient(adsConfig()) : null);
  if (!sp && !ads) return state;

  const at = new Date(now()).toISOString();
  if (sp) {
    try {
      await refreshCatalog(db, sp, profileId, today, candidates, at, { timeUp: () => now() + 1500 >= deadline });
    } catch {
      // Best-effort auto-hydration on GET; Refresh products surfaces upstream warnings.
    }
  }
  const afterSp = await listProducts(db, profileId, { today });
  const stillNoImage = new Set(candidates.filter(a => !afterSp.products.find(p => p.asin === a)?.image));
  if (ads && stillNoImage.size) {
    try {
      await refreshProducts(db, ads, profileId, at, {
        timeoutMs: Math.max(1500, Math.min(5000, deadline - now())),
        extraAsins: [...stillNoImage],
      });
    } catch {
      // Best-effort auto-hydration on GET.
    }
    return listProducts(db, profileId, { today });
  }
  return afterSp;
}

/** Handles GET and POST /api/products requests via api/[route].js. */
export async function handleProductsRoute(request, { db: getDatabase = () => migrate(getDb()), createSp, createAds } = {}) {
  const denied = requireUser(request);
  if (denied) return denied;
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  const timeZone = process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles";
  const today = todayIn(timeZone);

  if (request.method === "GET") {
    const db = await getDatabase();
    return json(await hydrateMissingCatalog(db, { profileId, createSp, createAds, timeZone }));
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
  }

  const reqUrl = new URL(request.url);
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((origin && origin !== reqUrl.origin) || (!origin && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
    return json({ error: "Cross-origin requests are forbidden." }, 403);
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Invalid request body." }, 400);
  const db = await getDatabase();

  try {
    if (body.action === "update") return json(await updateProduct(db, profileId, body, { today }));
    if (body.action === "save-cost") return json(await saveLandingCost(db, profileId, body, { today }));
    if (body.action === "delete-cost") return json(await deleteLandingCost(db, profileId, body, { today }));
    if (body.action === "refresh") {
      const deadline = Date.now() + 25_000;
      const sp = createSp ? createSp({ deadline }) : (hasSpCredentials() ? createSpClient(spConfig(), { deadline }) : null);
      const ads = createAds ? createAds() : (hasAdsCreds() ? createAdsClient(adsConfig()) : null);
      if (!sp && !ads) return json({ error: "Amazon API credentials are not configured." }, 500);
      return json(await refreshProductCatalog(db, { profileId, sp, ads, timeZone, deadline, cursor: body.cursor, reset: Boolean(body.reset) }));
    }
    return json({ error: "Unsupported product action." }, 400);
  } catch (err) {
    const status = err instanceof ProductInputError ? err.status : 500;
    return json({ error: err.message }, status);
  }
}
