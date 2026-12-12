export const STOCK_STAGE_MAP = [
  { key: "production", settingsCol: "stock_production", locCol: "production", invKey: "prod", label: "Production" },
  { key: "inbound", settingsCol: "stock_inbound", locCol: "freight", invKey: "freight", label: "Inbound" },
  { key: "inboundTo3pl", settingsCol: "stock_inbound_3pl", locCol: "to_3pl", invKey: "to3pl", label: "Inbound to 3PL" },
  { key: "inboundToAwd", settingsCol: "stock_inbound_awd", locCol: "to_awd", invKey: "toawd", label: "Inbound to AWD" },
  { key: "tpl", settingsCol: "stock_3pl", locCol: "tpl", invKey: "tpl", label: "3PL" },
  { key: "tplToFba", settingsCol: "stock_3pl_fba", locCol: "tpl_to_fba", invKey: "tplfba", label: "3PL to FBA" },
];

/** Compares ISO/string timestamps descending so newer timestamps sort first. */
export function cmpTsDesc(a, b) {
  const sa = String(a || ""), sb = String(b || "");
  if (sa === sb) return 0;
  const ta = Date.parse(sa), tb = Date.parse(sb);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
  return sb.localeCompare(sa);
}

/** True when a product_settings row carries any non-zero pipeline stock count. */
export const hasNonZeroSettingStocks = row => Boolean(
  row && STOCK_STAGE_MAP.some(s => Number(row[s.settingsCol] || 0) > 0),
);

/** Builds canonical modal stock counts from a product_settings row. */
export const stocksFromSettings = row => Object.fromEntries(
  STOCK_STAGE_MAP.map(s => [s.key, Number(row?.[s.settingsCol] ?? 0)]),
);

/** Builds canonical modal stock counts from a product_stock_locations row. */
export const stocksFromLocations = row => Object.fromEntries(
  STOCK_STAGE_MAP.map(s => [s.key, Number(row?.[s.locCol] ?? 0)]),
);

/**
 * Resolves canonical stock counts across product_settings and product_stock_locations.
 * product_stock_locations wins whenever present unless product_settings has non-zero stocks
 * with a strictly newer stock timestamp (legacy pre-sync or direct test writes).
 */
export function resolveSyncedStocks(settingRow, locRow) {
  if (!locRow) return stocksFromSettings(settingRow);
  const hasExplicitStocksTs = Boolean(settingRow?.stocks_updated_at);
  const settingStocksAt = settingRow?.stocks_updated_at || settingRow?.updated_at;
  if ((hasExplicitStocksTs || hasNonZeroSettingStocks(settingRow))
    && settingStocksAt
    && (!locRow.updated_at || cmpTsDesc(settingStocksAt, locRow.updated_at) < 0)) {
    return stocksFromSettings(settingRow);
  }
  return stocksFromLocations(locRow);
}

/**
 * Resolves next stock counts and stock-specific timestamp (`stocks_updated_at`) for writes so
 * non-stock updates (note, carton, cost, visibility) reconcile legacy stock rows without advancing
 * stock freshness ahead of `product_stock_locations.updated_at`.
 */
export function nextStockSyncState(settingRow, locRow, { stocks, at } = {}) {
  const currentStocks = resolveSyncedStocks(settingRow, locRow);
  if (stocks !== undefined) {
    const nextStocks = Object.fromEntries(
      STOCK_STAGE_MAP.map(s => [s.key, Object.prototype.hasOwnProperty.call(stocks, s.key) ? stocks[s.key] : currentStocks[s.key]]),
    );
    return { currentStocks, nextStocks, stocksUpdatedAt: at };
  }
  const settingAt = settingRow?.stocks_updated_at || (hasNonZeroSettingStocks(settingRow) ? String(settingRow?.updated_at || "") : "");
  const locAt = locRow?.updated_at ? String(locRow.updated_at) : "";
  const stocksUpdatedAt = locAt && (!settingAt || cmpTsDesc(settingAt, locAt) >= 0) ? locAt : settingAt;
  return { currentStocks, nextStocks: currentStocks, stocksUpdatedAt };
}

/** Mirrors canonical stock counts into product_stock_locations inside an open write transaction. */
export async function writeStockLocationsTx(tx, { profileId, asin, stocks, at }) {
  const counts = STOCK_STAGE_MAP.map(s => Number(stocks?.[s.key] || 0));
  if (counts.every(n => n === 0)) {
    await tx.execute({
      sql: "DELETE FROM product_stock_locations WHERE profile_id = ? AND asin = ?",
      args: [profileId, asin],
    });
    return;
  }
  await tx.execute({
    sql: `INSERT INTO product_stock_locations (profile_id, asin, production, freight, to_3pl, to_awd, tpl, tpl_to_fba, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (profile_id, asin) DO UPDATE SET
            production = excluded.production,
            freight = excluded.freight,
            to_3pl = excluded.to_3pl,
            to_awd = excluded.to_awd,
            tpl = excluded.tpl,
            tpl_to_fba = excluded.tpl_to_fba,
            updated_at = excluded.updated_at`,
    args: [profileId, asin, ...counts, at],
  });
}
