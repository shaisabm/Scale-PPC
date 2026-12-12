export const HIDDEN_ASINS_SQL = "SELECT asin FROM product_settings WHERE profile_id = ? AND hidden = 1";
export const ASIN_HIDDEN_SQL = "SELECT 1 AS hidden FROM product_settings WHERE profile_id = ? AND UPPER(TRIM(asin)) = ? AND hidden = 1 LIMIT 1";

/** Normalizes `HIDDEN_ASINS_SQL` query rows into an uppercase ASIN set. */
export const toHiddenAsinSet = rows => new Set(
  (rows || []).map(r => String(r?.asin || "").trim().toUpperCase()).filter(Boolean),
);

/** Returns true when `asin` is currently marked hidden for `profileId`. */
export async function isAsinHidden(runner, profileId, asin) {
  const clean = String(asin || "").trim().toUpperCase();
  if (!clean) return false;
  const { rows } = await runner.execute({ sql: ASIN_HIDDEN_SQL, args: [profileId, clean] });
  return rows.length > 0;
}
