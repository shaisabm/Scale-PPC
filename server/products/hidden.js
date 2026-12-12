export const HIDDEN_ASINS_SQL = "SELECT asin FROM product_settings WHERE profile_id = ? AND hidden = 1";

/** Normalizes `HIDDEN_ASINS_SQL` query rows into an uppercase ASIN set. */
export const toHiddenAsinSet = rows => new Set(
  (rows || []).map(r => String(r?.asin || "").trim().toUpperCase()).filter(Boolean),
);
