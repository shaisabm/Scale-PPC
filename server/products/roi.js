import { ADS_KNOWN_ASINS_SQL, adsKnownAsinArgs, imageSource, refreshProducts } from "../ads/products.js";
import { migrate } from "../db.js";
import { addDays, todayIn } from "../http.js";
import { HIDDEN_ASINS_SQL, isAsinHidden, toHiddenAsinSet } from "./hidden.js";
import { costOn } from "../mcp/lib/products.js";
import { DeadlineReached, applyCatalogWrite, inventorySyncedOn, isNewerTimestamp, knownAsins, refreshCatalog, refreshInventory, roiRevisionStmt } from "../spapi/sync.js";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const DEFAULT_TIME_ZONE = "America/Los_Angeles";
const MAX_AMOUNT = 1_000_000_000;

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
  const mag = Math.abs(n);
  const out = mag > 0 && mag < 1e15 && !/e/i.test(String(mag))
    ? Number(`${Math.round(Number(`${mag}e2`))}e-2`)
    : Math.round(mag * 100) / 100;
  if (!Number.isFinite(out) || out === 0) return Number.isFinite(out) ? 0 : null;
  return n < 0 ? -out : out;
}

const optNum = value => (value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));

const centsHalfUp = (num, den, negative = false) => {
  if (den <= 0n) return null;
  const quotient = num / den;
  const remainder = num % den;
  const cents = remainder * 2n >= den ? quotient + 1n : quotient;
  if (cents === 0n) return 0;
  const out = Number(`${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`);
  return negative ? -out : out;
};

// `amount × price ÷ basePrice` in whole cents, rounded half-up, so a tie such as $0.615 isn't lost to
// floating point first (4.10 × 0.15 is 0.6149999…).
const scaleCents = (amount, price, basePrice) => centsHalfUp(
  BigInt(Math.round(Math.abs(amount) * 100)) * BigInt(Math.round(Math.abs(price) * 100)),
  BigInt(Math.round(basePrice * 100)),
  (amount < 0) !== (price < 0),
);

const rateCents = (price, rate) => {
  const dec = String(Math.abs(rate));
  if (!/^\d+(?:\.\d+)?$/.test(dec)) return round2(price * rate);
  const dot = dec.indexOf(".");
  const frac = dot === -1 ? 0 : dec.length - dot - 1;
  return centsHalfUp(
    BigInt(Math.round(Math.abs(price) * 100)) * BigInt(dec.replace(".", "")),
    10n ** BigInt(frac),
    (price < 0) !== (rate < 0),
  );
};

const breakEvenCents = ({ cost, freight, effFee, otherFees, feesPrice, baseReferral, rawRate, referralRate }) => {
  if ((cost == null && freight == null) || effFee == null || otherFees == null || referralRate == null || referralRate >= 1) return null;
  const fixedCents = BigInt(Math.round(effFee * 100))
    + BigInt(Math.round(otherFees * 100))
    + BigInt(Math.round((cost || 0) * 100))
    + BigInt(Math.round((freight || 0) * 100));
  const negative = fixedCents < 0n;
  const absFixed = negative ? -fixedCents : fixedCents;
  if (feesPrice > 0 && baseReferral != null && (rawRate == null || Math.abs(rawRate - baseReferral / feesPrice) < 1e-12)) {
    const baseCents = BigInt(Math.round(feesPrice * 100));
    const refCents = BigInt(Math.round(baseReferral * 100));
    return centsHalfUp(absFixed * baseCents, baseCents - refCents, negative);
  }
  const dec = String(referralRate);
  if (/^-?\d+(?:\.\d+)?$/.test(dec)) {
    const dot = dec.indexOf(".");
    const frac = dot === -1 ? 0 : dec.length - dot - 1;
    const scale = 10n ** BigInt(frac);
    const rateNum = dec.startsWith("-") ? -BigInt(dec.slice(1).replace(".", "")) : BigInt(dec.replace(".", ""));
    return centsHalfUp(absFixed * scale, scale - rateNum, negative);
  }
  const fixed = effFee + otherFees + (cost || 0) + (freight || 0);
  return round2(fixed / (1 - referralRate));
};
// Compute `(numerator / denominator) * 100` from exact integer-cent amounts before floating-point division can lose half-up ties (e.g. 57c / 800c = 7.125% -> 7.13%).
const pctFromCents = (numerator, denominator) => {
  if (numerator == null || denominator == null || denominator <= 0) return null;
  const numCents = BigInt(Math.round(Math.abs(numerator) * 100));
  const denCents = BigInt(Math.round(denominator * 100));
  if (denCents <= 0n || numCents === 0n) return 0;
  const scaled = numCents * 10000n;
  const quotient = scaled / denCents;
  const remainder = scaled % denCents;
  const bp = remainder * 2n >= denCents ? quotient + 1n : quotient;
  if (bp === 0n) return 0;
  const val = Number(`${bp / 100n}.${String(bp % 100n).padStart(2, "0")}`);
  return numerator < 0 ? -val : val;
};

const isLockError = err => {
  const msg = String(err?.message || "");
  return err?.code === "TRANSACTION_ACTIVE" || err?.code === "SQLITE_BUSY"
    || /TRANSACTION_ACTIVE|SQLITE_BUSY|database is locked/i.test(msg);
};

async function retryBusy(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isLockError(err) && attempt < 20) {
        await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

const withWriteTx = (db, fn) => retryBusy(async () => {
  const tx = await db.transaction("write");
  try {
    const out = await fn(tx);
    await tx.commit();
    return out;
  } finally {
    tx.close();
  }
});

function parseAsin(raw) {
  if (typeof raw !== "string") throw new RoiInputError("Choose a valid 10-character ASIN.");
  const asin = raw.trim().toUpperCase();
  if (!ASIN_RE.test(asin)) throw new RoiInputError("Choose a valid 10-character ASIN.");
  return asin;
}

function parseCostInput(value, label) {
  if (value == null || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") {
    throw new RoiInputError(`${label} must be between 0 and ${MAX_AMOUNT.toLocaleString("en-US")}.`);
  }
  if (typeof value === "string" && value.trim() === "") {
    throw new RoiInputError(`${label} must be between 0 and ${MAX_AMOUNT.toLocaleString("en-US")}.`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) {
    throw new RoiInputError(`${label} must be between 0 and ${MAX_AMOUNT.toLocaleString("en-US")}.`);
  }
  const rounded = round2(n);
  if (rounded == null || !Number.isFinite(rounded)) {
    throw new RoiInputError(`${label} must be between 0 and ${MAX_AMOUNT.toLocaleString("en-US")}.`);
  }
  return rounded;
}

async function bumpRoiRevision(runner, profileId, at, kind = "refresh") {
  await runner.execute(roiRevisionStmt(profileId, at, kind));
}

/**
 * Computes payout, profit, ROI %, margin %, break-even price, and days to double ROI from
 * raw unit price, costs, and Amazon fee estimates.
 */
export function computeRoiMetrics(raw) {
  const rawPrice = optNum(raw.price);
  const rawCost = optNum(raw.cost);
  const rawFreight = optNum(raw.freight);
  const rawExpFee = optNum(raw.expFee);
  const rawFee = optNum(raw.fee);
  const rawOtherFees = optNum(raw.otherFees);
  const price = rawPrice == null ? null : round2(rawPrice);
  const cost = rawCost == null ? null : round2(rawCost);
  const freight = rawFreight == null ? null : round2(rawFreight);
  const expFee = rawExpFee == null ? null : round2(rawExpFee);
  const fee = rawFee == null ? null : round2(rawFee);
  const otherFees = rawOtherFees == null ? null : round2(rawOtherFees);
  const feesPrice = optNum(raw.feesPrice);
  const leadTimeDays = optNum(raw.leadTimeDays);
  const baseReferral = optNum(raw.feesReferral ?? raw.referral);
  const rawRate = optNum(raw.referralRate);
  const referralRate = rawRate
    ?? (feesPrice && baseReferral != null ? baseReferral / feesPrice : null);

  let referral = null;
  if (price != null) {
    if (feesPrice != null && baseReferral != null && Math.abs(price - feesPrice) < 1e-9) {
      referral = round2(baseReferral);
    } else if (feesPrice > 0 && baseReferral != null) {
      referral = scaleCents(baseReferral, price, feesPrice);
    } else if (referralRate != null) {
      referral = rateCents(price, referralRate);
    }
  }

  const effFee = fee != null ? fee : expFee;
  const payout = price != null && referral != null && effFee != null && otherFees != null
    ? round2(price - effFee - referral - otherFees)
    : null;
  const hasCost = cost != null || freight != null;
  const landedCost = hasCost ? (cost || 0) + (freight || 0) : null;
  const profit = payout != null && landedCost != null ? round2(payout - landedCost) : null;
  const roi = pctFromCents(profit, landedCost);
  const margin = pctFromCents(profit, price);
  const breakEvenPrice = breakEvenCents({ cost, freight, effFee, otherFees, feesPrice, baseReferral, rawRate, referralRate });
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
    feesReferral: baseReferral == null ? null : round2(baseReferral),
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

/** Catalog rows of one ASIN, newest first by `stamp`, then those with a SKU before those without, then by SKU. */
export function sortCatalogRowsNewestFirst(rows, stamp = row => row.updated_at) {
  const dated = row => /^[0-9]{4}-/.test(String(stamp(row) || ""));
  return [...rows].sort((a, b) => {
    // Dated rows come before legacy ones (such as "t0"), so the order is the same whichever pair is compared.
    if (dated(a) !== dated(b)) return dated(a) ? -1 : 1;
    const saTs = stamp(a), sbTs = stamp(b);
    if (isNewerTimestamp(saTs, sbTs)) return -1;
    if (isNewerTimestamp(sbTs, saTs)) return 1;
    const sa = String(a.sku || "").trim(), sb = String(b.sku || "").trim();
    const ea = sa === "" ? 1 : 0, eb = sb === "" ? 1 : 0;
    if (ea !== eb) return ea - eb;
    return sa.localeCompare(sb);
  });
}

/** Lists all known products with current prices, fees, costs, and ROI metrics for `/Products/ROI`. */
export async function listRoiProducts(db, { profileId, timeZone = DEFAULT_TIME_ZONE, now = Date.now } = {}) {
  await migrate(db);
  const getNow = typeof now === "function" ? now : () => now;
  let asOf;
  let batch;
  for (let pass = 0; pass < 2; pass++) {
    asOf = todayIn(timeZone, getNow());
    const aspStart = addDays(asOf, -30);
    batch = await retryBusy(() => db.batch([
      {
        sql: `SELECT asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at, catalog_at
              FROM sp_products WHERE profile_id = ?`,
        args: [profileId],
      },
      {
        sql: `SELECT asin, sku, product_name FROM sp_inventory
              WHERE profile_id = ? AND date = (
                SELECT MAX(d) FROM (
                  SELECT MAX(date) AS d FROM sp_inventory WHERE profile_id = ?
                  UNION ALL
                  SELECT last_asin AS d FROM product_roi_refresh
                  WHERE profile_id = ? AND kind = 'inventory' AND status = 'done' AND last_asin <> ''
                )
              )
              ORDER BY total DESC, sku ASC`,
        args: [profileId, profileId, profileId],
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
      {
        sql: `${ADS_KNOWN_ASINS_SQL}
              UNION SELECT asin FROM sp_sales_traffic
              WHERE profile_id = ? AND asin <> '' AND period = 'DAY' AND start_date >= date(?, '-90 days')`,
        args: [...adsKnownAsinArgs(profileId), profileId, asOf],
      },
      { sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [profileId] },
      { sql: "SELECT asin, expected_fulfillment_fee, updated_at FROM product_roi_settings WHERE profile_id = ?", args: [profileId] },
      { sql: "SELECT COALESCE(SUM(rev), 0) AS rev FROM product_roi_refresh WHERE profile_id = ?", args: [profileId] },
      { sql: HIDDEN_ASINS_SQL, args: [profileId] },
    ], "read"));
    if (typeof now !== "function" || todayIn(timeZone, getNow()) === asOf) break;
  }
  const [catalog, inventory, parents, aspSales, adsProducts, productAds, knownExtra, costs, settings, revRow, hiddenRes] = batch;
  const hiddenAsins = toHiddenAsinSet(hiddenRes.rows);

  const byAsin = new Map();
  const ensure = asin => {
    const clean = String(asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(clean) || hiddenAsins.has(clean)) return null;
    let entry = byAsin.get(clean);
    if (!entry) {
      entry = {
        asin: clean,
        sku: "",
        parent: "",
        title: "",
        price: null,
        fee: null,
        checkedOffer: false,
        referral: null,
        feesPrice: null,
        hasFeePair: false,
        otherFees: null,
        imageUrl: "",
        updatedAt: "",
      };
      byAsin.set(clean, entry);
    }
    return entry;
  };

  for (const r of sortCatalogRowsNewestFirst(catalog.rows)) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    const sku = String(r.sku || "").trim();
    // Ordered chronologically newest first, so newest offer wins price/fees while first non-empty SKU provides the label.
    if (!entry.sku && sku) entry.sku = sku;
    // The newest offer's price and FBA fee stand even when unknown: an older offer's are out of date.
    // A failed price lookup leaves the stored offer as it was, so its last price still shows.
    if (!entry.checkedOffer) {
      entry.checkedOffer = true;
      if (r.price != null) entry.price = Number(r.price);
      if (r.fba_fee != null) entry.fee = Number(r.fba_fee);
    }
    // Keep referral_fee and its fees_price from the same catalog row so rates are never mixed across SKUs.
    if (!entry.hasFeePair && r.referral_fee != null && r.fees_price != null && Number(r.fees_price) > 0) {
      entry.referral = Number(r.referral_fee);
      entry.feesPrice = Number(r.fees_price);
      if (r.other_fees != null) entry.otherFees = Number(r.other_fees);
      entry.hasFeePair = true;
    }
  }
  // Catalog details (title, parent, image) follow `catalog_at` so a newer partial fetch updates them
  // without displacing an offer's `updated_at` order above.
  for (const r of sortCatalogRowsNewestFirst(catalog.rows, row => row.catalog_at || row.updated_at)) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.parent && r.parent_asin) entry.parent = String(r.parent_asin).trim();
    if (!entry.title && r.title) entry.title = String(r.title);
    if (!entry.imageUrl && imageSource(r.image_url)) entry.imageUrl = String(r.image_url);
    const detAt = r.catalog_at || r.updated_at;
    if (detAt && (!entry.updatedAt || isNewerTimestamp(detAt, entry.updatedAt))) entry.updatedAt = String(detAt);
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
    const entry = ensure(r.asin);
    if (entry && !entry.parent && r.parent_asin) entry.parent = String(r.parent_asin).trim();
  }
  for (const r of aspSales.rows) {
    const entry = ensure(r.asin);
    if (entry && entry.price == null && Number(r.units) > 0) entry.price = Number(r.sales) / Number(r.units);
  }
  for (const r of knownExtra.rows) {
    for (const part of String(r.asin || "").split(",")) ensure(part);
  }

  const costsByAsin = new Map();
  for (const r of costs.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!costsByAsin.has(entry.asin)) costsByAsin.set(entry.asin, []);
    costsByAsin.get(entry.asin).push(r);
  }
  const settingsByAsin = new Map();
  for (const r of settings.rows) {
    const clean = String(r.asin || "").trim().toUpperCase();
    if (!ASIN_RE.test(clean)) continue;
    if (r.expected_fulfillment_fee == null && !byAsin.has(clean)) continue;
    const entry = ensure(clean);
    if (!entry) continue;
    settingsByAsin.set(entry.asin, r);
  }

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

  return { products, asOf, updatedAt: updatedAt || null, rev: Number(revRow.rows[0]?.rev || 0) };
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
  now = Date.now,
} = {}) {
  await migrate(db);
  const asin = parseAsin(rawAsin);
  const parsedProd = hasProductionCost ? parseCostInput(productionCost, "Production cost") : undefined;
  const parsedFreight = hasFreightCost ? parseCostInput(freightCost, "Freight cost") : undefined;
  const parsedExpFee = hasExpectedFee ? parseCostInput(expectedFee, "Expected fulfillment fee") : undefined;
  const getNow = typeof now === "function" ? now : () => now;
  const editNow = getNow();
  const at = new Date(editNow).toISOString();
  const asOf = todayIn(timeZone, editNow);
  let committedRev = null;

  if (hasProductionCost || hasFreightCost || hasExpectedFee) {
    // Select effective cost row and mutate inside one write transaction so overlapping
    // single-field updates serialize and preserve each other's omitted fields.
    await withWriteTx(db, async tx => {
      if (hasProductionCost || hasFreightCost) {
        const { rows } = await tx.execute({
          sql: "SELECT start_date, end_date, production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = ?",
          args: [profileId, asin],
        });
        const target = costOn(rows, asOf);
        const startDate = target ? String(target.start_date || "") : "";
        const endDate = target ? String(target.end_date || "") : "";
        const nextProd = hasProductionCost ? parsedProd : optNum(target?.production_cost);
        const nextFreight = hasFreightCost ? parsedFreight : optNum(target?.freight_cost);

        const fallback = target && costOn(rows.filter(r => String(r.start_date || "") !== startDate), asOf);
        if (nextProd == null && nextFreight == null && !fallback) {
          if (target) {
            await tx.execute({
              sql: "DELETE FROM product_costs WHERE profile_id = ? AND asin = ? AND start_date = ?",
              args: [profileId, asin, startDate],
            });
          }
        } else {
          await tx.execute({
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

      await bumpRoiRevision(tx, profileId, at);
      committedRev = Number((await tx.execute({
        sql: "SELECT COALESCE(SUM(rev), 0) AS rev FROM product_roi_refresh WHERE profile_id = ?",
        args: [profileId],
      })).rows[0]?.rev || 0);
      if (hasExpectedFee) {
        await tx.execute({
          sql: `INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, manual_rev, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (profile_id, asin) DO UPDATE SET
                  expected_fulfillment_fee = excluded.expected_fulfillment_fee,
                  manual_rev = excluded.manual_rev,
                  updated_at = excluded.updated_at`,
          args: [profileId, asin, parsedExpFee, committedRev, at],
        });
      }
    });
  }
  const readNow = getNow();
  try {
    return await listRoiProducts(db, { profileId, timeZone, now: readNow });
  } catch (err) {
    if (committedRev == null) throw err;
    return {
      products: null,
      asOf: todayIn(timeZone, readNow),
      updatedAt: at,
      rev: committedRev,
      reloadRequired: true,
    };
  }
}

async function allKnownProductAsins(db, profileId) {
  const [fromSync, extra] = await Promise.all([
    knownAsins(db, profileId, profileId),
    db.execute({
      sql: `${ADS_KNOWN_ASINS_SQL}
            UNION SELECT asin FROM sp_products WHERE profile_id = ?
            UNION SELECT asin FROM ads_products WHERE profile_id = ?
            UNION SELECT asin FROM product_costs WHERE profile_id = ?
            UNION SELECT asin FROM product_roi_settings WHERE profile_id = ? AND expected_fulfillment_fee IS NOT NULL`,
      args: [...adsKnownAsinArgs(profileId), profileId, profileId, profileId, profileId],
    }),
  ]);
  return [...new Set([...fromSync, ...extra.rows.flatMap(r => String(r.asin || "").split(",")).map(s => s.trim().toUpperCase())])]
    .filter(a => ASIN_RE.test(a))
    .sort();
}

// `retry` holds the generation's targets whose catalog, offer or fee fetch failed: every resumed run
// tries them again, and the generation isn't complete while any is left.
function parseTargetState(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { all: parsed, todo: parsed, cutoffs: {}, retry: [] };
    if (parsed && Array.isArray(parsed.all) && Array.isArray(parsed.todo)) {
      const cutoffs = parsed.cutoffs && typeof parsed.cutoffs === "object" ? parsed.cutoffs : {};
      const retry = Array.isArray(parsed.retry) ? parsed.retry.filter(a => typeof a === "string") : [];
      return { all: parsed.all, todo: parsed.todo, cutoffs, retry };
    }
  } catch { /* Treat corrupt checkpoint metadata as forcing a fresh generation. */ }
  return null;
}

function pruneTargetState(state, hiddenSet) {
  if (!state) return { state: null, changed: false };
  const isVisible = a => !hiddenSet.has(a);
  const all = state.all.filter(isVisible);
  const todo = state.todo.filter(isVisible);
  const retry = state.retry.filter(isVisible);
  const cutoffs = {};
  let cutoffsChanged = false;
  for (const [a, rev] of Object.entries(state.cutoffs || {})) {
    if (isVisible(a)) cutoffs[a] = rev;
    else cutoffsChanged = true;
  }
  const changed = cutoffsChanged
    || all.length !== state.all.length
    || todo.length !== state.todo.length
    || retry.length !== state.retry.length;
  return { state: { all, todo, cutoffs, retry }, changed };
}

const serializeTargetState = ({ all, todo, cutoffs, retry }) => JSON.stringify({
  all,
  todo,
  ...(Object.keys(cutoffs || {}).length ? { cutoffs } : {}),
  ...(retry?.length ? { retry } : {}),
});

// A catalog 404 counts as covered for the day, as in the scheduled sync's catalogRemaining.
const needsRetry = (meta, writeResult) => (meta?.status === "failed" || meta?.status === "retry")
  && !/^catalog HTTP 404\b/.test(String(meta.error || ""))
  && !writeResult?.snapshotDone;

/**
 * Claims or resumes a catalog refresh generation atomically per `kind` (`'refresh'` or `'fee'`),
 * verifies freshness and ownership inside each catalog write transaction alongside optional
 * expected-fee writes and revision increments, and transitions the generation cleanly.
 */
async function refreshRoiCatalog(db, sp, profileId, today, at, {
  kind = "refresh",
  deadline = Infinity,
  now = Date.now,
  allowAdsState = false,
  adsPending = false,
  persistExpectedFee = false,
} = {}) {
  const timeUp = () => now() >= deadline;
  const asins = await allKnownProductAsins(db, profileId);

  const claim = await withWriteTx(db, async tx => {
    const existing = (await tx.execute({
      sql: "SELECT status, generation, last_asin, started_rev, target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = ?",
      args: [profileId, kind],
    })).rows[0];
    const totalRev = Number((await tx.execute({
      sql: "SELECT COALESCE(SUM(rev), 0) AS rev FROM product_roi_refresh WHERE profile_id = ?",
      args: [profileId],
    })).rows[0]?.rev || 0);

    if (allowAdsState && existing?.status === "ads") {
      return { mode: "ads", generation: Number(existing.generation || 1), startedRev: Number(existing.started_rev || 0), targetAsins: [] };
    }

    const hiddenSet = toHiddenAsinSet((await tx.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] })).rows);
    const visibleAsins = asins.filter(a => !hiddenSet.has(a));

    if (!visibleAsins.length) {
      await tx.execute({
        sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
              VALUES (?, ?, 'idle', 0, '', 0, '', 0, ?)
              ON CONFLICT (profile_id, kind) DO UPDATE SET status = 'idle', last_asin = '', target_asins = '', updated_at = excluded.updated_at`,
        args: [profileId, kind, at],
      });
      return { mode: "empty", generation: Number(existing?.generation || 0), startedRev: totalRev, targetAsins: [] };
    }

    const resuming = existing?.status === "partial";
    const lastAsin = resuming ? String(existing.last_asin || "") : "";
    const { state: prevState, changed: prevChanged } = resuming
      ? pruneTargetState(parseTargetState(existing?.target_asins), hiddenSet)
      : { state: null, changed: false };
    const prevAll = new Set(prevState?.all || []);
    const prevTodo = prevState?.todo || [];
    const remainingPrev = [...new Set([
      ...(lastAsin ? prevTodo.filter(a => a > lastAsin) : prevTodo),
      ...(prevState?.retry || []),
    ])].sort();
    const hasNewTargets = resuming && visibleAsins.some(a => !prevAll.has(a));
    if (resuming && prevState && !hasNewTargets && !remainingPrev.length) {
      const nextStatus = adsPending ? "ads" : "idle";
      const generation = Number(existing.generation || 1);
      await tx.execute({
        sql: "UPDATE product_roi_refresh SET status = ?, last_asin = '', target_asins = '', updated_at = ? WHERE profile_id = ? AND kind = ?",
        args: [nextStatus, at, profileId, kind],
      });
      return { mode: adsPending ? "ads" : "done", generation, startedRev: Number(existing.started_rev || 0), cutoffs: {}, targetAsins: [] };
    }
    const pendingSet = new Set(remainingPrev);
    const targetAsins = !resuming
      ? visibleAsins
      : hasNewTargets
        ? visibleAsins.filter(a => !prevAll.has(a) || pendingSet.has(a))
        : (remainingPrev.length ? remainingPrev : visibleAsins);
    const startFresh = !resuming || hasNewTargets || !remainingPrev.length;
    const existingStartedRev = Number(existing?.started_rev || 0);
    const prevCutoffs = prevState?.cutoffs || {};
    const cutoffs = {};
    if (resuming && hasNewTargets && prevState) {
      for (const a of targetAsins) {
        if (pendingSet.has(a)) cutoffs[a] = Number(prevCutoffs[a] ?? existingStartedRev);
      }
    }

    if (timeUp()) {
      return { mode: "deadline", generation: Number(existing?.generation || 0), startedRev: totalRev, cutoffs: {}, targetAsins: [] };
    }

    if (startFresh) {
      const generation = Number(existing?.generation || 0) + 1;
      const meta = Object.keys(cutoffs).length ? { all: visibleAsins, todo: targetAsins, cutoffs } : { all: visibleAsins, todo: targetAsins };
      await tx.execute({
        sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
              VALUES (?, ?, 'partial', ?, '', ?, ?, 0, ?)
              ON CONFLICT (profile_id, kind) DO UPDATE SET
                status = 'partial',
                generation = excluded.generation,
                last_asin = '',
                started_rev = excluded.started_rev,
                target_asins = excluded.target_asins,
                updated_at = excluded.updated_at`,
        args: [profileId, kind, generation, totalRev, JSON.stringify(meta), at],
      });
      return { mode: "catalog", generation, startedRev: totalRev, cutoffs, targetAsins };
    }

    if (prevChanged && prevState) {
      await tx.execute({
        sql: "UPDATE product_roi_refresh SET target_asins = ?, updated_at = ? WHERE profile_id = ? AND kind = ? AND generation = ? AND status = 'partial'",
        args: [serializeTargetState(prevState), at, profileId, kind, Number(existing.generation || 1)],
      });
    }

    return { mode: "catalog", generation: Number(existing.generation || 1), startedRev: existingStartedRev, cutoffs: prevCutoffs, targetAsins };
  });

  if (claim.mode !== "catalog") {
    return {
      mode: claim.mode,
      generation: claim.generation,
      errors: [],
      refreshed: 0,
      updatedCount: 0,
      complete: claim.mode !== "deadline",
    };
  }

  let refreshed = 0;
  let updatedCount = 0;
  const saveExpectedFeeIfAllowed = async (tx, asin, rawFee) => {
    const feeVal = round2(Number(rawFee));
    if (feeVal == null || !Number.isFinite(feeVal)) return false;
    const [settingRes, hidden] = await Promise.all([
      tx.execute({
        sql: "SELECT manual_rev FROM product_roi_settings WHERE profile_id = ? AND asin = ?",
        args: [profileId, asin],
      }),
      isAsinHidden(tx, profileId, asin),
    ]);
    if (hidden) return false;
    const existingSetting = settingRes.rows[0];
    const cutoffRev = claim.cutoffs && Object.hasOwn(claim.cutoffs, asin) ? claim.cutoffs[asin] : claim.startedRev;
    if (Number(existingSetting?.manual_rev || 0) > cutoffRev) return false;
    const feeAt = new Date(now()).toISOString();
    await tx.execute({
      sql: `INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, manual_rev, updated_at)
            VALUES (?, ?, ?, 0, ?)
            ON CONFLICT (profile_id, asin) DO UPDATE SET
              expected_fulfillment_fee = excluded.expected_fulfillment_fee,
              updated_at = excluded.updated_at`,
      args: [profileId, asin, feeVal, feeAt],
    });
    return true;
  };
  const resolveStoredFbaFee = async (tx, asin) => {
    const { rows: prodRows } = await tx.execute({
      sql: "SELECT sku, fba_fee, updated_at FROM sp_products WHERE profile_id = ? AND asin = ?",
      args: [profileId, asin],
    });
    // Select the single authoritative newest offer first; never fall back to an older SKU if its fee is null.
    const newest = sortCatalogRowsNewestFirst(prodRows)[0];
    return newest?.fba_fee ?? null;
  };
  // The retry list changes in the transaction that accepts each outcome, so an overlapping run's
  // result for the same ASIN can't be undone by a callback that arrives late.
  const recordRetry = async (tx, asin, retry) => {
    const row = (await tx.execute({
      sql: "SELECT target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = ? AND generation = ? AND status = 'partial'",
      args: [profileId, kind, claim.generation],
    })).rows[0];
    const state = row ? parseTargetState(String(row.target_asins || "")) : null;
    if (!state || state.retry.includes(asin) === retry) return;
    const retrySet = new Set(state.retry);
    if (retry) retrySet.add(asin);
    else retrySet.delete(asin);
    await tx.execute({
      sql: "UPDATE product_roi_refresh SET target_asins = ? WHERE profile_id = ? AND kind = ? AND generation = ? AND status = 'partial'",
      args: [serializeTargetState({ ...state, retry: [...retrySet].sort() }), profileId, kind, claim.generation],
    });
  };
  const acceptedOutcomes = new Set();
  const cat = await refreshCatalog(db, sp, profileId, today, claim.targetAsins, at, {
    timeUp,
    stepTimeUp: timeUp,
    shouldSkip: asin => isAsinHidden(db, profileId, asin),
    onSkip: asin => withWriteTx(db, tx => recordRetry(tx, asin, true)),
    async commitWrite(_db, _stmts, _meta, fetched) {
      // Verify generation ownership and scoped freshness inside one write transaction, commit
      // catalog rows (and confirmed expected fee when requested), and bump rev together.
      const saved = await withWriteTx(db, async tx => {
        const stateRow = (await tx.execute({
          sql: "SELECT status, generation FROM product_roi_refresh WHERE profile_id = ? AND kind = ?",
          args: [profileId, kind],
        })).rows[0];
        if (!stateRow || stateRow.status !== "partial" || Number(stateRow.generation) !== claim.generation) {
          return { status: "rejected", feeSaved: false };
        }
        if (await isAsinHidden(tx, profileId, fetched.meta.asin)) {
          await recordRetry(tx, fetched.meta.asin, true);
          return { status: "skipped", feeSaved: false };
        }
        const res = await applyCatalogWrite(tx, { profileId, date: today, at, fetched });
        if (res.status === "rejected") return { status: "rejected", feeSaved: false };
        await recordRetry(tx, fetched.meta.asin, needsRetry(fetched.meta, res));
        // A newer completed snapshot of the day stands in for this fetch: its stored fee is the one to copy.
        const coveredByNewer = res.status === "covered" || (res.status === "preserved" && res.snapshotDone);
        let feeSaved = false;
        if (persistExpectedFee && (coveredByNewer || (res.status === "committed" && fetched.kind === "done"))) {
          const fee = await resolveStoredFbaFee(tx, fetched.meta.asin);
          if (fee != null && Number.isFinite(Number(fee))) feeSaved = await saveExpectedFeeIfAllowed(tx, fetched.meta.asin, fee);
        }
        if (res.status === "committed" || res.productWritten || feeSaved) {
          await tx.execute({
            sql: "UPDATE product_roi_refresh SET rev = rev + 1, updated_at = ? WHERE profile_id = ? AND kind = ? AND generation = ?",
            args: [new Date(now()).toISOString(), profileId, kind, claim.generation],
          });
        }
        return { status: res.status, feeSaved };
      });
      if (saved.status !== "rejected" && saved.status !== "skipped") acceptedOutcomes.add(fetched.meta.asin);
      if (saved.feeSaved) updatedCount++;
      return { status: saved.status };
    },
    async onProgress(asin, outcome) {
      if (outcome === "done") refreshed++;
      await retryBusy(() => db.execute({
        sql: `UPDATE product_roi_refresh
              SET last_asin = CASE WHEN last_asin < ? THEN ? ELSE last_asin END,
                  updated_at = ?
              WHERE profile_id = ? AND kind = ? AND generation = ? AND status = 'partial'`,
        args: [asin, asin, new Date(now()).toISOString(), profileId, kind, claim.generation],
      }));
    },
  });

  let catalogDone = cat.complete;
  if (cat.complete) {
    const nextStatus = adsPending ? "ads" : "idle";
    catalogDone = await withWriteTx(db, async tx => {
      const row = (await tx.execute({
        sql: "SELECT status, last_asin, target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = ? AND generation = ?",
        args: [profileId, kind, claim.generation],
      })).rows[0];
      if (!row) return false;
      if (row.status !== "partial") return true;
      const hiddenSet = toHiddenAsinSet((await tx.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] })).rows);
      const { state, changed: stateChanged } = pruneTargetState(parseTargetState(row.target_asins), hiddenSet);
      const persisted = state?.todo;
      const coveredSet = acceptedOutcomes;
      const allSet = new Set(state?.all || []);
      const newlyVisible = state ? asins.filter(a => !hiddenSet.has(a) && !allSet.has(a) && !coveredSet.has(a)) : [];
      if (newlyVisible.length) {
        state.all = [...new Set([...state.all, ...newlyVisible])].sort();
        state.todo = [...new Set([...state.todo, ...newlyVisible])].sort();
        state.retry = [...new Set([...state.retry, ...newlyVisible])].sort();
      }
      const lastDone = String(row.last_asin || "");
      // Failed fetches or ASINs unhidden mid-run keep the generation open for the next run to try again.
      if (!persisted || newlyVisible.length || persisted.some(t => !coveredSet.has(t) && t > lastDone) || state.retry.length) {
        if (state && (stateChanged || newlyVisible.length)) {
          await tx.execute({
            sql: "UPDATE product_roi_refresh SET target_asins = ? WHERE profile_id = ? AND kind = ? AND generation = ? AND status = 'partial'",
            args: [serializeTargetState(state), profileId, kind, claim.generation],
          });
        }
        return false;
      }
      await tx.execute({
        sql: `UPDATE product_roi_refresh
              SET status = ?, last_asin = '', target_asins = '', updated_at = ?
              WHERE profile_id = ? AND kind = ? AND generation = ? AND status = 'partial'`,
        args: [nextStatus, new Date(now()).toISOString(), profileId, kind, claim.generation],
      });
      return true;
    });
  }

  return {
    mode: "catalog",
    generation: claim.generation,
    errors: cat.errors,
    refreshed,
    updatedCount,
    complete: catalogDone,
  };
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
  const skipped = [];
  let refreshed = 0;
  let catalogComplete = true;
  let catalogGen = null;
  let catalogMode = "none";

  if (sp) {
    const invDone = await retryBusy(() => inventorySyncedOn(db, profileId, today));
    if (!invDone) {
      if (timeUp()) {
        skipped.push("inventory");
      } else {
        try {
          await refreshInventory(db, sp, profileId, today, at, { timeUp });
        } catch (err) {
          // Today's stock isn't stored either way, so the refresh isn't complete.
          skipped.push("inventory");
          if (!(err instanceof DeadlineReached)) errors.push(`Inventory: ${err.message}`);
        }
      }
    }
    const cat = await refreshRoiCatalog(db, sp, profileId, today, at, {
      kind: "refresh",
      deadline,
      now,
      allowAdsState: Boolean(ads),
      adsPending: Boolean(ads),
      persistExpectedFee: false,
    });
    errors.push(...cat.errors);
    refreshed = cat.refreshed;
    catalogGen = cat.generation;
    catalogMode = cat.mode;
    if (cat.mode !== "ads") {
      catalogComplete = cat.complete;
      if (!cat.complete) skipped.push("catalog");
    }
  }

  if (ads) {
    const remainingMs = Number.isFinite(deadline) ? deadline - now() : 8000;
    let adsSkipped = remainingMs < 200;
    let passStart = "";
    if (!adsSkipped) {
      try {
        // The 'ads' row (its last_asin holds when the pass began) lets a pass cut off by the time
        // limit carry on with the metadata pages it hadn't stored, instead of starting over.
        passStart = await withWriteTx(db, async tx => {
          const row = (await tx.execute({
            sql: "SELECT status, last_asin FROM product_roi_refresh WHERE profile_id = ? AND kind = 'ads'",
            args: [profileId],
          })).rows[0];
          if (row?.status === "partial" && row.last_asin) return String(row.last_asin);
          const start = new Date(now()).toISOString();
          await tx.execute({
            sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
                  VALUES (?, 'ads', 'partial', 0, ?, 0, '', 0, ?)
                  ON CONFLICT (profile_id, kind) DO UPDATE SET status = 'partial', last_asin = excluded.last_asin, updated_at = excluded.updated_at`,
            args: [profileId, start, start],
          });
          return start;
        });
        const hiddenRes = await db.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] });
        const hiddenAsins = toHiddenAsinSet(hiddenRes.rows);
        const timeoutMs = Math.max(1, Math.min(8000, deadline - now()));
        await refreshProducts(db, ads, profileId, new Date(now()).toISOString(), {
          timeoutMs,
          staleBefore: passStart,
          excludeAsins: hiddenAsins,
        });
      } catch (err) {
        adsSkipped = true;
        if (err.name !== "AbortError" && err.name !== "TimeoutError" && !timeUp()) {
          errors.push(`Metadata: ${err.message}`);
        }
      }
    }
    if (adsSkipped) {
      skipped.push("ads");
    } else {
      await withWriteTx(db, async tx => {
        if (catalogGen != null && (catalogMode === "catalog" || catalogMode === "ads")) {
          await tx.execute({
            sql: "UPDATE product_roi_refresh SET status = 'idle', last_asin = '', updated_at = ? WHERE profile_id = ? AND kind = 'refresh' AND generation = ? AND status = 'ads'",
            args: [new Date(now()).toISOString(), profileId, catalogGen],
          });
        }
        await tx.execute({
          sql: "UPDATE product_roi_refresh SET status = 'idle', last_asin = '', updated_at = ? WHERE profile_id = ? AND kind = 'ads' AND last_asin = ?",
          args: [new Date(now()).toISOString(), profileId, passStart],
        });
        await bumpRoiRevision(tx, profileId, new Date(now()).toISOString(), "refresh");
      });
    }
  }

  const complete = skipped.length === 0 && catalogComplete;
  const data = await listRoiProducts(db, { profileId, timeZone, now: now() });
  return { ...data, refreshed, complete, skipped, errors };
}

/**
 * Updates `expected_fulfillment_fee` in Turso from current FBA fee estimates (refreshing from SP-API
 * first when available). When SP refresh is active, persists each confirmed FBA estimate atomically
 * with its checkpoint before advancing; without SP credentials, falls back to cached estimates.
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
  const skipped = [];
  let complete = true;
  let updatedCount;

  if (sp) {
    const today = todayIn(timeZone, now());
    const cat = await refreshRoiCatalog(db, sp, profileId, today, new Date(now()).toISOString(), {
      kind: "fee",
      deadline,
      now,
      allowAdsState: false,
      adsPending: false,
      persistExpectedFee: true,
    });
    errors.push(...cat.errors);
    complete = cat.complete;
    if (!complete) skipped.push("catalog");
    updatedCount = cat.updatedCount;
  } else {
    const at = new Date(now()).toISOString();
    updatedCount = await withWriteTx(db, async tx => {
      const [{ rows }, hiddenRes] = await Promise.all([
        tx.execute({
          sql: "SELECT asin, sku, fba_fee, updated_at FROM sp_products WHERE profile_id = ?",
          args: [profileId],
        }),
        tx.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] }),
      ]);
      const hiddenAsins = toHiddenAsinSet(hiddenRes.rows);
      const seen = new Set();
      const feeByAsin = new Map();
      for (const r of sortCatalogRowsNewestFirst(rows)) {
        const asin = String(r.asin || "").trim().toUpperCase();
        if (!ASIN_RE.test(asin) || hiddenAsins.has(asin) || seen.has(asin)) continue;
        seen.add(asin);
        if (r.fba_fee == null) continue;
        const val = round2(Number(r.fba_fee));
        if (val != null && Number.isFinite(val)) feeByAsin.set(asin, val);
      }
      for (const [asin, fee] of feeByAsin) {
        await tx.execute({
          sql: `INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, manual_rev, updated_at)
                VALUES (?, ?, ?, 0, ?)
                ON CONFLICT (profile_id, asin) DO UPDATE SET
                  expected_fulfillment_fee = excluded.expected_fulfillment_fee,
                  updated_at = excluded.updated_at`,
          args: [profileId, asin, fee, at],
        });
      }
      if (feeByAsin.size) await bumpRoiRevision(tx, profileId, at, "fee");
      return feeByAsin.size;
    });
  }

  const next = await listRoiProducts(db, { profileId, timeZone, now: now() });
  return { ...next, updatedCount, complete, skipped, errors };
}
