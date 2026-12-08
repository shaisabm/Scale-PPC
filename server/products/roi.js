import { imageSource, refreshProducts } from "../ads/products.js";
import { migrate } from "../db.js";
import { addDays, todayIn } from "../http.js";
import { costOn } from "../mcp/lib/products.js";
import { DeadlineReached, knownAsins, refreshCatalog, refreshInventory } from "../spapi/sync.js";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const DEFAULT_TIME_ZONE = "America/Los_Angeles";

/** Input validation error mapped to HTTP 400 by the API route. */
export class RoiInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "RoiInputError";
    this.status = 400;
  }
}

/** Rounds a finite number to 2 decimal places (half-up in decimal). */
export function round2(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(Number(`${Math.abs(n)}e2`));
  const out = Number.isFinite(r) ? Number(`${r}e-2`) : Math.round(Math.abs(n) * 100) / 100;
  return n < 0 ? -out : out;
}

const optNum = value => (value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));

function parseAsin(raw) {
  const asin = String(raw || "").trim().toUpperCase();
  if (!ASIN_RE.test(asin)) throw new RoiInputError("Choose a valid 10-character ASIN.");
  return asin;
}

function parseCostInput(value, label) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new RoiInputError(`${label} must be 0 or more.`);
  return round2(n);
}

/**
 * Computes payout, profit, ROI %, margin %, break-even price, and days to double ROI from
 * raw unit price, costs, and Amazon fee estimates.
 */
export function computeRoiMetrics(raw) {
  const price = optNum(raw.price);
  const cost = optNum(raw.cost);
  const freight = optNum(raw.freight);
  const expFee = optNum(raw.expFee);
  const fee = optNum(raw.fee);
  const feesPrice = optNum(raw.feesPrice);
  const otherFees = optNum(raw.otherFees);
  const leadTimeDays = optNum(raw.leadTimeDays);
  const baseReferral = optNum(raw.referral);
  const referralRate = optNum(raw.referralRate)
    ?? (feesPrice && baseReferral != null ? baseReferral / feesPrice : null);

  let referral = null;
  if (price != null) {
    if (feesPrice != null && baseReferral != null && Math.abs(price - feesPrice) < 1e-9) {
      referral = round2(baseReferral);
    } else if (referralRate != null) {
      referral = round2(price * referralRate);
    }
  }

  const effFee = fee != null ? fee : expFee;
  const payout = price != null && referral != null && effFee != null
    ? round2(price - effFee - referral - (otherFees || 0))
    : null;
  const hasCost = cost != null || freight != null;
  const landedCost = hasCost ? (cost || 0) + (freight || 0) : null;
  const profit = payout != null && landedCost != null ? round2(payout - landedCost) : null;
  const roi = profit != null && landedCost != null && landedCost > 0 ? round2((profit / landedCost) * 100) : null;
  const margin = profit != null && price != null && price > 0 ? round2((profit / price) * 100) : null;
  const breakEvenPrice = hasCost && effFee != null && referralRate != null && referralRate < 1
    ? round2((effFee + (otherFees || 0) + landedCost) / (1 - referralRate))
    : null;
  const daysToDouble = leadTimeDays != null && leadTimeDays > 0 && roi != null && roi > 0
    ? round2(leadTimeDays * (100 / roi))
    : null;

  return {
    ...raw,
    price: price == null ? null : round2(price),
    cost: cost == null ? null : round2(cost),
    freight: freight == null ? null : round2(freight),
    expFee: expFee == null ? null : round2(expFee),
    fee: fee == null ? null : round2(fee),
    referral,
    feesPrice: feesPrice == null ? null : round2(feesPrice),
    referralRate,
    otherFees: otherFees == null ? null : round2(otherFees),
    payout,
    profit,
    roi,
    margin,
    breakEvenPrice,
    daysToDouble,
  };
}

/** Lists all known products with current prices, fees, costs, and ROI metrics for `/Products/ROI`. */
export async function listRoiProducts(db, { profileId, timeZone = DEFAULT_TIME_ZONE, now = Date.now() } = {}) {
  await migrate(db);
  const asOf = todayIn(timeZone, now);
  const aspStart = addDays(asOf, -30);

  const [catalog, inventory, parents, aspSales, adsProducts, productAds, costs, settings] = await db.batch([
    {
      sql: `SELECT asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at
            FROM sp_products WHERE profile_id = ?
            ORDER BY CASE WHEN sku = '' THEN 1 ELSE 0 END, updated_at DESC, sku ASC`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, product_name FROM sp_inventory
            WHERE profile_id = ? AND date = (SELECT MAX(date) FROM sp_inventory WHERE profile_id = ?)
            ORDER BY total DESC, sku ASC`,
      args: [profileId, profileId],
    },
    {
      sql: `SELECT asin, MAX(parent_asin) AS parent_asin FROM sp_sales_traffic
            WHERE profile_id = ? AND parent_asin <> '' GROUP BY asin`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, SUM(ordered_sales) AS sales, SUM(units) AS units FROM sp_sales_traffic
            WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin`,
      args: [profileId, aspStart, asOf],
    },
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    {
      sql: `SELECT asin, sku FROM ads_product_ads WHERE profile_id = ? AND asin <> '' AND sku <> ''
            ORDER BY CASE WHEN state = 'enabled' THEN 0 WHEN state = 'paused' THEN 1 ELSE 2 END, synced_at DESC`,
      args: [profileId],
    },
    { sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT asin, expected_fulfillment_fee, updated_at FROM product_roi_settings WHERE profile_id = ?", args: [profileId] },
  ], "read");

  const byAsin = new Map();
  const ensure = asin => {
    const clean = String(asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(clean)) return null;
    let entry = byAsin.get(clean);
    if (!entry) {
      entry = {
        asin: clean,
        sku: "",
        parent: "",
        title: "",
        price: null,
        fee: null,
        referral: null,
        feesPrice: null,
        otherFees: null,
        imageUrl: "",
        updatedAt: "",
      };
      byAsin.set(clean, entry);
    }
    return entry;
  };

  for (const r of catalog.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = String(r.sku || "").trim();
    // catalog.rows is ordered with non-empty SKU and newest updated_at first, so only fill missing fields.
    if (!entry.sku && sku) entry.sku = sku;
    if (!entry.parent && r.parent_asin) entry.parent = String(r.parent_asin).trim();
    if (!entry.title && r.title) entry.title = String(r.title);
    if (entry.price == null && r.price != null) entry.price = Number(r.price);
    if (entry.fee == null && r.fba_fee != null) entry.fee = Number(r.fba_fee);
    if (entry.referral == null && r.referral_fee != null) entry.referral = Number(r.referral_fee);
    if (entry.feesPrice == null && r.fees_price != null) entry.feesPrice = Number(r.fees_price);
    if (entry.otherFees == null && r.other_fees != null) entry.otherFees = Number(r.other_fees);
    if (!entry.imageUrl && imageSource(r.image_url)) entry.imageUrl = String(r.image_url);
    if (r.updated_at && (!entry.updatedAt || String(r.updated_at) > entry.updatedAt)) entry.updatedAt = String(r.updated_at);
  }

  for (const r of inventory.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.sku && r.sku) entry.sku = String(r.sku).trim();
    if (!entry.title && r.product_name) entry.title = String(r.product_name).trim();
  }
  for (const r of productAds.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.sku && r.sku) entry.sku = String(r.sku).trim();
  }
  for (const r of adsProducts.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.title && r.title) entry.title = String(r.title).trim();
    if (imageSource(r.image_url)) entry.imageUrl = String(r.image_url);
  }
  for (const r of parents.rows) {
    const entry = byAsin.get(String(r.asin || "").trim().toUpperCase());
    if (entry && !entry.parent && r.parent_asin) entry.parent = String(r.parent_asin).trim();
  }
  for (const r of aspSales.rows) {
    const entry = byAsin.get(String(r.asin || "").trim().toUpperCase());
    if (entry && entry.price == null && Number(r.units) > 0) entry.price = Number(r.sales) / Number(r.units);
  }

  const costsByAsin = new Map();
  for (const r of costs.rows) {
    const asin = String(r.asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(asin)) continue;
    if (!costsByAsin.has(asin)) costsByAsin.set(asin, []);
    costsByAsin.get(asin).push(r);
  }
  const settingsByAsin = new Map(
    settings.rows.map(r => [String(r.asin || "").trim().toUpperCase(), r]),
  );

  let updatedAt = "";
  const products = [];
  for (const entry of byAsin.values()) {
    const effCost = costOn(costsByAsin.get(entry.asin) || [], asOf);
    const setting = settingsByAsin.get(entry.asin);
    if (entry.updatedAt && entry.updatedAt > updatedAt) updatedAt = entry.updatedAt;
    if (effCost?.updated_at && String(effCost.updated_at) > updatedAt) updatedAt = String(effCost.updated_at);
    if (setting?.updated_at && String(setting.updated_at) > updatedAt) updatedAt = String(setting.updated_at);

    const parent = entry.parent && entry.parent !== entry.asin ? entry.parent : "";
    const image = imageSource(entry.imageUrl) ? `/api/ads/product-image?asin=${encodeURIComponent(entry.asin)}` : null;

    products.push(computeRoiMetrics({
      asin: entry.asin,
      sku: entry.sku,
      parent,
      title: entry.title,
      image,
      price: entry.price,
      cost: effCost ? effCost.production_cost : null,
      freight: effCost ? effCost.freight_cost : null,
      costStartDate: effCost ? effCost.start_date : "",
      expFee: setting?.expected_fulfillment_fee ?? null,
      fee: entry.fee,
      referral: entry.referral,
      feesPrice: entry.feesPrice,
      otherFees: entry.otherFees,
      leadTimeDays: null,
    }));
  }

  products.sort((a, b) => {
    const ap = a.price ?? -1, bp = b.price ?? -1;
    if (ap !== bp) return bp - ap;
    return a.asin.localeCompare(b.asin);
  });

  return { products, asOf, updatedAt: updatedAt || null };
}

/**
 * Persists user-entered Production cost, Freight cost, and/or Expected fulfillment fee for one ASIN
 * in Turso (`product_costs` and `product_roi_settings`). Never writes to Amazon.
 */
export async function saveRoiProduct(db, {
  profileId,
  asin: rawAsin,
  productionCost,
  freightCost,
  expectedFee,
  hasProductionCost = false,
  hasFreightCost = false,
  hasExpectedFee = false,
  timeZone = DEFAULT_TIME_ZONE,
  now = Date.now(),
} = {}) {
  await migrate(db);
  const asin = parseAsin(rawAsin);
  const at = new Date(now).toISOString();
  const asOf = todayIn(timeZone, now);
  const stmts = [];

  if (hasProductionCost || hasFreightCost) {
    const { rows } = await db.execute({
      sql: "SELECT start_date, end_date, production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = ?",
      args: [profileId, asin],
    });
    const target = costOn(rows, asOf);
    const startDate = target ? String(target.start_date || "") : "";
    const endDate = target ? String(target.end_date || "") : "";
    const nextProd = hasProductionCost ? parseCostInput(productionCost, "Production cost") : optNum(target?.production_cost);
    const nextFreight = hasFreightCost ? parseCostInput(freightCost, "Freight cost") : optNum(target?.freight_cost);

    if (nextProd == null && nextFreight == null) {
      if (target) {
        stmts.push({
          sql: "DELETE FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
          args: [profileId, asin, startDate],
        });
      }
    } else {
      stmts.push({
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin, start_date) DO UPDATE SET
                production_cost = excluded.production_cost,
                freight_cost = excluded.freight_cost,
                updated_at = excluded.updated_at`,
        args: [profileId, asin, startDate, endDate, nextProd, nextFreight, at],
      });
    }
  }

  if (hasExpectedFee) {
    const nextExpFee = parseCostInput(expectedFee, "Expected fulfillment fee");
    if (nextExpFee == null) {
      stmts.push({
        sql: "DELETE FROM product_roi_settings WHERE profile_id = ? AND asin = ?",
        args: [profileId, asin],
      });
    } else {
      stmts.push({
        sql: `INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                expected_fulfillment_fee = excluded.expected_fulfillment_fee,
                updated_at = excluded.updated_at`,
        args: [profileId, asin, nextExpFee, at],
      });
    }
  }

  if (stmts.length) await db.batch(stmts, "write");
  return listRoiProducts(db, { profileId, timeZone, now });
}

async function allKnownProductAsins(db, profileId) {
  const [fromSync, extra] = await Promise.all([
    knownAsins(db, profileId, profileId),
    db.execute({
      sql: `SELECT asin FROM sp_products WHERE profile_id = ?
            UNION SELECT asin FROM ads_products WHERE profile_id = ?
            UNION SELECT asin FROM product_costs WHERE profile_id = ?`,
      args: [profileId, profileId, profileId],
    }),
  ]);
  return [...new Set([...fromSync, ...extra.rows.map(r => String(r.asin || "").trim().toUpperCase())])]
    .filter(a => ASIN_RE.test(a))
    .sort();
}

/**
 * Refreshes catalog details, prices, fees, and product images using read-only SP-API and Ads calls.
 */
export async function refreshRoiProducts(db, {
  profileId,
  sp = null,
  ads = null,
  timeZone = DEFAULT_TIME_ZONE,
  deadline = Infinity,
  now = Date.now,
} = {}) {
  await migrate(db);
  const at = new Date(now()).toISOString();
  const today = todayIn(timeZone, now());
  const timeUp = () => now() >= deadline;
  const errors = [];
  let refreshed = 0;

  if (sp) {
    const invDone = (await db.execute({
      sql: "SELECT 1 FROM sp_inventory WHERE profile_id = ? AND date = ? LIMIT 1",
      args: [profileId, today],
    })).rows.length > 0;
    if (!invDone && !timeUp()) {
      try {
        await refreshInventory(db, sp, profileId, today, at, { timeUp });
      } catch (err) {
        if (!(err instanceof DeadlineReached)) errors.push(`Inventory: ${err.message}`);
      }
    }
    const asins = await allKnownProductAsins(db, profileId);
    if (asins.length && !timeUp()) {
      const cat = await refreshCatalog(db, sp, profileId, today, asins, at, { timeUp });
      errors.push(...cat.errors);
      const countRes = await db.execute({
        sql: "SELECT COUNT(*) AS n FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND status = 'done' AND synced_at = ?",
        args: [profileId, today, at],
      });
      refreshed = Number(countRes.rows[0]?.n || 0);
    }
  }

  if (ads && !timeUp()) {
    try {
      const timeoutMs = Number.isFinite(deadline) ? Math.min(8000, Math.max(1000, deadline - now())) : 8000;
      await refreshProducts(db, ads, profileId, at, { timeoutMs });
    } catch (err) {
      errors.push(`Metadata: ${err.message}`);
    }
  }

  const data = await listRoiProducts(db, { profileId, timeZone, now: now() });
  return { ...data, refreshed, errors };
}

/**
 * Updates `expected_fulfillment_fee` in Turso from current FBA fee estimates (refreshing from SP-API
 * first when available).
 */
export async function updateExpectedFulfillmentFees(db, {
  profileId,
  sp = null,
  timeZone = DEFAULT_TIME_ZONE,
  deadline = Infinity,
  now = Date.now,
} = {}) {
  await migrate(db);
  const errors = [];
  if (sp) {
    const today = todayIn(timeZone, now());
    const at = new Date(now()).toISOString();
    const asins = await allKnownProductAsins(db, profileId);
    if (asins.length && now() < deadline) {
      const cat = await refreshCatalog(db, sp, profileId, today, asins, at, { timeUp: () => now() >= deadline });
      errors.push(...cat.errors);
    }
  }

  const current = await listRoiProducts(db, { profileId, timeZone, now: now() });
  const at = new Date(now()).toISOString();
  const stmts = [];
  for (const p of current.products) {
    if (p.fee == null) continue;
    stmts.push({
      sql: `INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (profile_id, asin) DO UPDATE SET
              expected_fulfillment_fee = excluded.expected_fulfillment_fee,
              updated_at = excluded.updated_at`,
      args: [profileId, p.asin, p.fee, at],
    });
  }
  if (stmts.length) await db.batch(stmts, "write");

  const next = await listRoiProducts(db, { profileId, timeZone, now: now() });
  return { ...next, updatedCount: stmts.length, errors };
}
