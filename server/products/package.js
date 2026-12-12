import { refreshProducts, imageSource } from "../ads/products.js";
import { migrate } from "../db.js";
import { todayIn } from "../http.js";
import { HIDDEN_ASINS_SQL, isAsinHidden, toHiddenAsinSet } from "./hidden.js";
import { round } from "../mcp/lib/metrics.js";
import { knownAsins, refreshCatalog } from "../spapi/sync.js";

const ASIN_RE = /^[A-Z0-9]{10}$/;
const REFRESH_DEADLINE_MS = 45_000;
const REFRESH_RESERVE_MS = 3_000;
const REFRESH_CYCLE_TTL_MS = 24 * 3600_000;

const LENGTH_TO_INCHES = {
  in: 1,
  inch: 1,
  inches: 1,
  cm: 1 / 2.54,
  centimeter: 1 / 2.54,
  centimeters: 1 / 2.54,
  mm: 1 / 25.4,
  millimeter: 1 / 25.4,
  millimeters: 1 / 25.4,
  m: 1 / 0.0254,
  meter: 1 / 0.0254,
  meters: 1 / 0.0254,
  ft: 12,
  foot: 12,
  feet: 12,
};

const WEIGHT_TO_POUNDS = {
  lb: 1,
  lbs: 1,
  pound: 1,
  pounds: 1,
  kg: 2.20462,
  kilogram: 2.20462,
  kilograms: 2.20462,
  g: 0.00220462,
  gram: 0.00220462,
  grams: 0.00220462,
  oz: 1 / 16,
  ounce: 1 / 16,
  ounces: 1 / 16,
};

function convertMeasure(measure, factors, decimals) {
  if (!measure || measure.value == null || measure.value === "") return null;
  // Malformed stored JSON (a value or unit that isn't a plain number or string) counts as missing
  // instead of throwing and failing the whole list.
  if (typeof measure.value !== "number" && typeof measure.value !== "string") return null;
  const value = Number(measure.value);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = typeof measure.unit === "string" ? measure.unit.trim().toLowerCase() : "";
  const factor = Object.hasOwn(factors, unit) ? factors[unit] : null;
  if (!factor) return null;
  return round(value * factor, decimals);
}

/**
 * Parses `sp_products.package` JSON into normalized Package measurements (`length`, `width`,
 * `height` in inches; `weight` in pounds), returning `null` for missing or unrecognized units.
 */
export function parsePackageDimensions(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return { length: null, width: null, height: null, weight: null };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { length: null, width: null, height: null, weight: null };
    }
  }
  const dims = parsed?.dimensions || null;
  return {
    length: convertMeasure(dims?.length, LENGTH_TO_INCHES, 3),
    width: convertMeasure(dims?.width, LENGTH_TO_INCHES, 3),
    height: convertMeasure(dims?.height, LENGTH_TO_INCHES, 3),
    weight: convertMeasure(parsed?.weight, WEIGHT_TO_POUNDS, 4),
  };
}

const cleanAsin = value => String(value || "").trim().toUpperCase();

function mergeProductPackageRow(byAsin, rawAsin) {
  const asin = cleanAsin(rawAsin);
  if (!ASIN_RE.test(asin)) return null;
  let item = byAsin.get(asin);
  if (!item) {
    item = {
      asin,
      parent: null,
      _hasCatalog: false,
      _parentStamp: "",
      _seenSalesParent: false,
      title: "",
      _titleStamp: "",
      sku: "",
      _skus: new Set(),
      imageUrl: "",
      package: { length: null, width: null, height: null, weight: null },
      _hasPackage: false,
      carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
      updatedAt: "",
    };
    byAsin.set(asin, item);
  }
  return item;
}

const laterStamp = (a, b) => (!a ? b || "" : !b ? a : a >= b ? a : b);
const hasAnyPackageValue = pkg => pkg.length != null || pkg.width != null || pkg.height != null || pkg.weight != null;

/**
 * Lists all known catalog/seller products for `profileId` with normalized Amazon Package
 * dimensions and stored master Carton dimensions.
 */
export async function listProductPackages(db, { profileId }) {
  await migrate(db);
  const [spRows, salesParents, invRows, adsProdRows, adsDailyRows, cartonRows, hiddenRows] = await db.batch([
    {
      sql: `SELECT asin, sku, parent_asin, title, package, image_url, updated_at
            FROM sp_products
            WHERE profile_id = ?
            ORDER BY CASE WHEN package IS NOT NULL THEN 0 ELSE 1 END,
                     updated_at DESC,
                     CASE WHEN sku <> '' THEN 0 ELSE 1 END`,
      args: [profileId],
    },
    // Only the newest row per ASIN, whatever its parent (an empty or self parent wins too).
    {
      sql: `SELECT asin, parent_asin FROM (
              SELECT asin, parent_asin, ROW_NUMBER() OVER (
                       PARTITION BY UPPER(TRIM(asin))
                       ORDER BY end_date DESC,
                                CASE period WHEN 'DAY' THEN 0 WHEN 'WEEK' THEN 1 ELSE 2 END,
                                start_date DESC,
                                sku ASC
                     ) AS pick
              FROM sp_sales_traffic
              WHERE profile_id = ? AND asin <> ''
            ) WHERE pick = 1`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, sku, product_name
            FROM sp_inventory
            WHERE profile_id = ? AND asin <> ''
            ORDER BY date DESC, total DESC, sku ASC`,
      args: [profileId],
    },
    {
      sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: `SELECT DISTINCT UPPER(TRIM(asin)) AS asin
            FROM ads_daily
            WHERE profile_id = ? AND ad_product = 'SP' AND TRIM(asin) <> ''`,
      args: [profileId],
    },
    {
      sql: `SELECT asin, length_in, width_in, height_in, weight_lb, units_per_carton, updated_at
            FROM product_cartons
            WHERE profile_id = ?`,
      args: [profileId],
    },
    {
      sql: HIDDEN_ASINS_SQL,
      args: [profileId],
    },
  ], "read");
  const hiddenAsins = toHiddenAsinSet(hiddenRows.rows);

  const byAsin = new Map();

  for (const row of spRows.rows) {
    const item = mergeProductPackageRow(byAsin, row.asin);
    if (!item) continue;
    const parent = cleanAsin(row.parent_asin);
    const nextParent = parent && parent !== item.asin ? parent : null;
    const stamp = String(row.updated_at || "");
    if (!item._hasCatalog || stamp > item._parentStamp) {
      item._hasCatalog = true;
      item._parentStamp = stamp;
      item.parent = nextParent;
    } else if (stamp === item._parentStamp && nextParent && !item.parent) {
      item.parent = nextParent;
    }
    const sku = String(row.sku || "").trim();
    if (sku) item._skus.add(sku);
    // The title comes from the newest catalog row that has one, whichever row gives the package.
    if (String(row.title || "").trim() && (!item.title || stamp > item._titleStamp)) {
      item.title = String(row.title);
      item._titleStamp = stamp;
    }
    if (!item.imageUrl && row.image_url && imageSource(row.image_url)) item.imageUrl = String(row.image_url);
    if (!item._hasPackage && row.package) {
      const parsed = parsePackageDimensions(row.package);
      if (hasAnyPackageValue(parsed)) {
        item.package = parsed;
        item._hasPackage = true;
      }
    }
    item.updatedAt = laterStamp(item.updatedAt, stamp);
  }

  for (const row of salesParents.rows) {
    const item = mergeProductPackageRow(byAsin, row.asin);
    if (!item || item._hasCatalog || item._seenSalesParent) continue;
    item._seenSalesParent = true;
    const parent = cleanAsin(row.parent_asin);
    if (parent && parent !== item.asin) item.parent = parent;
  }

  for (const row of invRows.rows) {
    const item = mergeProductPackageRow(byAsin, row.asin);
    if (!item) continue;
    const sku = String(row.sku || "").trim();
    if (sku) item._skus.add(sku);
    if (!item.title && row.product_name) item.title = String(row.product_name);
  }

  for (const row of adsDailyRows.rows) {
    mergeProductPackageRow(byAsin, row.asin);
  }

  for (const row of adsProdRows.rows) {
    const item = byAsin.get(cleanAsin(row.asin));
    if (!item) continue;
    if (row.title && !item.title) item.title = String(row.title);
    if (row.image_url && imageSource(row.image_url)) item.imageUrl = String(row.image_url);
  }

  for (const row of cartonRows.rows) {
    const item = mergeProductPackageRow(byAsin, row.asin);
    if (!item) continue;
    item.carton = {
      length: row.length_in == null ? null : Number(row.length_in),
      width: row.width_in == null ? null : Number(row.width_in),
      height: row.height_in == null ? null : Number(row.height_in),
      weight: row.weight_lb == null ? null : Number(row.weight_lb),
      unitsPerCarton: row.units_per_carton == null ? null : Number(row.units_per_carton),
    };
    item.updatedAt = laterStamp(item.updatedAt, String(row.updated_at || ""));
  }

  let updatedAt = "";
  const products = [...byAsin.values()]
    .filter(item => !hiddenAsins.has(item.asin))
    .sort((a, b) => a.asin.localeCompare(b.asin))
    .map(item => {
      updatedAt = laterStamp(updatedAt, item.updatedAt);
      return {
        asin: item.asin,
        parent: item.parent,
        title: item.title,
        sku: [...item._skus].sort().join(", "),
        image: item.imageUrl ? `/api/ads/product-image?asin=${encodeURIComponent(item.asin)}` : null,
        package: item.package,
        carton: item.carton,
        updatedAt: item.updatedAt || null,
      };
    });

  return { products, updatedAt: updatedAt || null };
}

function parsePositiveMeasure(raw, label) {
  if (raw == null || raw === "") return null;
  // Number() would read [12] as 12 and true as 1.
  if (typeof raw !== "number" && typeof raw !== "string") throw new Error(`${label} must be greater than 0.`);
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) throw new Error(`${label} must be greater than 0.`);
  const rounded = round(num, 4);
  // Stored to 4 decimals: a value that rounds to 0 or overflows can't be saved as entered.
  if (!Number.isFinite(rounded)) throw new Error(`${label} is too large.`);
  if (rounded <= 0) throw new Error(`${label} must be at least 0.0001.`);
  return rounded;
}

function parseUnitsPerCarton(raw) {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "number" && typeof raw !== "string") throw new Error("Units per carton must be a whole number of 1 or more.");
  // Text must be digits: Number() would round "1.00000000000000001" to a whole 1.
  if (typeof raw === "string" && !/^\+?\d+$/.test(raw.trim())) throw new Error("Units per carton must be a whole number of 1 or more.");
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1) throw new Error("Units per carton must be a whole number of 1 or more.");
  return num;
}

const CARTON_FIELDS = new Set(["length", "width", "height", "weight", "unitsPerCarton"]);
const BODY_ENVELOPE_FIELDS = new Set(["asin", "action"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates only the carton fields `carton` names, on the same terms as saveProductCarton, for an
 * edit that changes some fields and keeps the rest (Products > Hide/show). Blank clears a field.
 */
export function parseCartonFields(carton) {
  if (!isPlainObject(carton)) throw new Error("Carton details must be an object.");
  const badKey = Object.keys(carton).find(key => !CARTON_FIELDS.has(key));
  if (badKey !== undefined) throw new Error(`Unknown carton field: ${badKey}.`);
  const labels = { length: "Carton length (inch)", width: "Carton width (inch)", height: "Carton height (inch)", weight: "Carton weight (lb)" };
  const out = {};
  for (const key of Object.keys(labels)) if (Object.hasOwn(carton, key)) out[key] = parsePositiveMeasure(carton[key], labels[key]);
  if (Object.hasOwn(carton, "unitsPerCarton")) out.unitsPerCarton = parseUnitsPerCarton(carton.unitsPerCarton);
  return out;
}

/**
 * Validates and saves (or clears when an empty object or all-blank fields are given) master
 * carton dimensions for one ASIN.
 */
export async function saveProductCarton(db, { profileId, asin, carton, now = () => new Date().toISOString() }) {
  await migrate(db);
  const targetAsin = cleanAsin(asin);
  if (!ASIN_RE.test(targetAsin)) throw new Error("Choose a valid ASIN.");
  if (!isPlainObject(carton)) throw new Error("Carton details must be an object.");
  const keys = Object.keys(carton);
  const badKey = keys.find(key => !CARTON_FIELDS.has(key) && !BODY_ENVELOPE_FIELDS.has(key));
  if (badKey !== undefined) throw new Error(`Unknown carton field: ${badKey}.`);
  const hasCartonField = keys.some(key => CARTON_FIELDS.has(key));
  if (keys.length > 0 && !hasCartonField) {
    throw new Error("Carton details must include at least one carton field or be an empty object.");
  }
  const input = carton;
  const length = parsePositiveMeasure(input.length, "Carton length (inch)");
  const width = parsePositiveMeasure(input.width, "Carton width (inch)");
  const height = parsePositiveMeasure(input.height, "Carton height (inch)");
  const weight = parsePositiveMeasure(input.weight, "Carton weight (lb)");
  const unitsPerCarton = parseUnitsPerCarton(input.unitsPerCarton);
  const at = typeof now === "function" ? now() : String(now);

  const tx = await db.transaction("write");
  try {
    if (length == null && width == null && height == null && weight == null && unitsPerCarton == null) {
      await tx.execute({ sql: "DELETE FROM product_cartons WHERE profile_id = ? AND asin = ?", args: [profileId, targetAsin] });
    } else {
      await tx.execute({
        sql: `INSERT INTO product_cartons (profile_id, asin, length_in, width_in, height_in, weight_lb, units_per_carton, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                length_in = excluded.length_in,
                width_in = excluded.width_in,
                height_in = excluded.height_in,
                weight_lb = excluded.weight_lb,
                units_per_carton = excluded.units_per_carton,
                updated_at = excluded.updated_at`,
        args: [profileId, targetAsin, length, width, height, weight, unitsPerCarton, at],
      });
    }
    await tx.execute({
      sql: `INSERT INTO product_settings (profile_id, asin, settings_version, updated_at) VALUES (?, ?, 1, ?)
            ON CONFLICT (profile_id, asin) DO UPDATE SET settings_version = product_settings.settings_version + 1, updated_at = excluded.updated_at`,
      args: [profileId, targetAsin, at],
    });
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }

  return {
    asin: targetAsin,
    carton: { length, width, height, weight, unitsPerCarton },
    updatedAt: at,
  };
}

/**
 * Re-fetches SP-API catalog data (dimensions, weight, parent ASIN, images) and missing Ads
 * product metadata for all known ASINs, then returns the refreshed `/Products/Package` payload.
 */
export async function refreshProductPackages(db, { profileId, sp, ads = null, timeZone = "America/Los_Angeles", deadline = Date.now() + REFRESH_DEADLINE_MS, now = Date.now }) {
  await migrate(db);
  const [known, stored, stateRows, hiddenRows] = await Promise.all([
    knownAsins(db, profileId),
    db.batch([
      { sql: "SELECT DISTINCT asin FROM sp_products WHERE profile_id = ? AND asin <> ''", args: [profileId] },
      { sql: "SELECT DISTINCT asin FROM sp_sales_traffic WHERE profile_id = ? AND asin <> ''", args: [profileId] },
      { sql: "SELECT DISTINCT asin FROM product_cartons WHERE profile_id = ? AND asin <> ''", args: [profileId] },
    ], "read"),
    db.execute({ sql: "SELECT next_asin, updated_at FROM sp_catalog_refresh_state WHERE profile_id = ?", args: [profileId] }),
    db.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] }),
  ]);
  const hiddenAsins = toHiddenAsinSet(hiddenRows.rows);
  const allAsins = [...new Set([
    ...known,
    ...stored.flatMap(r => r.rows.map(x => cleanAsin(x.asin))),
  ])].filter(a => ASIN_RE.test(a) && !hiddenAsins.has(a)).sort();

  const nowMs = now();
  const at = new Date(nowMs).toISOString();
  const today = todayIn(timeZone, nowMs);
  const timeUp = () => now() + REFRESH_RESERVE_MS >= deadline;
  const resumeRow = stateRows.rows[0];
  const resumeTs = resumeRow ? Date.parse(String(resumeRow.updated_at || "")) : NaN;
  const resumeAsin = resumeRow && cleanAsin(resumeRow.next_asin);
  const activeResume = resumeAsin && ASIN_RE.test(resumeAsin) && Number.isFinite(resumeTs) && (nowMs - resumeTs) <= REFRESH_CYCLE_TTL_MS
    ? resumeAsin
    : "";
  const resumedQueue = activeResume ? allAsins.filter(asin => asin >= activeResume) : [];
  const catalogQueue = resumedQueue.length ? resumedQueue : allAsins;

  let errors = [];
  let complete = true;
  let nextAsin = null;

  if (catalogQueue.length) {
    let stoppedAt = null;
    const result = await refreshCatalog(db, sp, profileId, today, catalogQueue, at, {
      timeUp,
      shouldSkip: asin => isAsinHidden(db, profileId, asin),
      onIncomplete: asin => { stoppedAt = asin; },
    });
    errors = result.errors;
    complete = result.complete;
    if (!complete) nextAsin = stoppedAt || catalogQueue[0];
    // Where the next refresh starts: the ASIN this one stopped at, or '' (a full cycle) once a cycle
    // finishes. A finished cycle is recorded rather than deleted, so a refresh that started before
    // the stored state (another tab, say) and ends after it can't leave a stale resume point.
    await db.execute({
      sql: `INSERT INTO sp_catalog_refresh_state (profile_id, next_asin, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT (profile_id) DO UPDATE SET
              next_asin = excluded.next_asin,
              updated_at = excluded.updated_at
            WHERE excluded.updated_at >= sp_catalog_refresh_state.updated_at`,
      args: [profileId, nextAsin || "", at],
    });
  } else if (resumeRow) {
    await db.execute({ sql: "DELETE FROM sp_catalog_refresh_state WHERE profile_id = ?", args: [profileId] });
  }

  if (ads && !timeUp()) {
    const remaining = Math.max(1000, Math.min(5000, deadline - now() - REFRESH_RESERVE_MS));
    try {
      await refreshProducts(db, ads, profileId, at, { timeoutMs: remaining, missingOnly: true, excludeAsins: hiddenAsins });
    } catch (err) {
      errors.push(`Ads metadata: ${err.message}`);
    }
  }

  const warning = !complete
    ? "Catalog refresh paused before finishing all products. Click Refresh products again to resume."
    : errors.length
      ? "Some product details could not be refreshed from Amazon. Showing stored data."
      : undefined;

  return {
    ...await listProductPackages(db, { profileId }),
    refreshed: true,
    complete,
    ...(nextAsin ? { nextAsin } : {}),
    errors,
    ...(warning ? { warning } : {}),
  };
}
