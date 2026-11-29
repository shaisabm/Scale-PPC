import { migrate } from "../db.js";
import { buildAdvertisedMap, buildTargetingCoverage, targetingAdGroupQueries, targetingCoverageQueries } from "./keywords.js";
import { matchesProductSets, metrics, within } from "./zero-sales.js";

const DEFAULT_SETTINGS = { filters: {}, sort: "spend", dir: "desc" };
const SUMS = ["impressions", "clicks", "cost", "orders", "units", "sales"];
const AUTO_LABELS = {
  "close-match": "Auto Close Match",
  query_high_rel_matches: "Auto Close Match",
  "loose-match": "Auto Loose Match",
  query_broad_rel_matches: "Auto Loose Match",
  complements: "Auto Complements",
  asin_accessory_rel: "Auto Complements",
  substitutes: "Auto Substitutes",
  asin_substitute_rel: "Auto Substitutes",
};
const KEYWORD_MATCHES = { exact: "Exact", phrase: "Phrase", broad: "Broad" };

const titleCase = text => text.replace(/\b\w/g, ch => ch.toUpperCase());

function targetLabel(prefix, target) {
  const t = String(target || "").trim().toLowerCase();
  if (t.startsWith("asin-expanded") || t.startsWith("asinexpanded")) return `${prefix} Product Expanded`;
  if (t.startsWith("asin") || t.includes("exact-product")) return `${prefix} Product`;
  if (t.startsWith("category")) return `${prefix} Category`;
  if (t.includes("similar-product")) return `${prefix} Similar Product`;
  if (t.includes("views")) return `${prefix} Views`;
  if (t.includes("purchases")) return `${prefix} Purchases`;
  if (t.startsWith("similar")) return `${prefix} Similar`;
  if (t.startsWith("keyword-group")) return `${prefix} Keyword Group`;
  if (t.includes("audience")) return `${prefix} Audience`;
  return `${prefix} Target`;
}

/** Human-readable Match Type label for one targeting report row. */
export function matchTypeLabel({ adProduct, kind, matchType, target, sbFormat = "" }) {
  if (adProduct === "SD_TARGETING") return targetLabel("SD", target);
  if (adProduct === "SP_TARGETING" && kind === "auto") {
    const clean = String(target || "").trim().toLowerCase();
    return AUTO_LABELS[clean] || (clean ? `Auto ${titleCase(clean.replace(/[-_]+/g, " "))}` : "Auto");
  }
  const prefix = adProduct === "SB_TARGETING" ? (sbFormat === "video" ? "SB Video" : "SB") : "SP";
  if (kind === "keyword") {
    const clean = String(matchType || "").trim().toLowerCase();
    const label = KEYWORD_MATCHES[clean];
    return label ? `${prefix} ${label}` : clean ? `${prefix} ${titleCase(clean)}` : `${prefix} Keyword`;
  }
  if (kind === "auto") return `${prefix} Theme`;
  return targetLabel(prefix, target);
}

/**
 * Aggregated performance by Match Type across SP, SB, and SD targeting reports over [from, to].
 */
export async function matchTypePerformance(db, { profileId, from, to, today, settings = DEFAULT_SETTINGS, productSets = [], asins = productSets, backfillSbFormats }) {
  await migrate(db);
  const batch = await db.batch([
    {
      sql: `SELECT ad_product, campaign_id, ad_group_id, kind, match_type, target,
                   ${SUMS.map(k => `SUM(${k}) AS ${k}`).join(", ")}
            FROM ads_targets_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ?
            GROUP BY ad_product, campaign_id, ad_group_id, kind, match_type, target`,
      args: [profileId, from, to],
    },
    { sql: "SELECT campaign_id, ad_group_id, ad_format FROM ads_sb_ad_formats WHERE profile_id = ?", args: [profileId] },
    ...targetingCoverageQueries(profileId, from, to),
    ...targetingAdGroupQueries(profileId, from, to),
  ], "read");
  const [raw, formatRows, synced, pending, refused, retention, spProducts, sbProducts, sdProducts] = batch;
  const advertised = buildAdvertisedMap(spProducts, sbProducts, sdProducts);
  const formats = new Map(formatRows.rows.map(r => [`${r.campaign_id}|${r.ad_group_id}`, String(r.ad_format)]));

  const visible = raw.rows.filter(r => {
    if (!asins.length) return true;
    const asin = advertised.get(JSON.stringify([r.ad_product, String(r.campaign_id), String(r.ad_group_id)])) || "";
    return matchesProductSets(asin, asins);
  });

  let metadataWarning;
  if (backfillSbFormats) {
    const missing = new Map();
    for (const r of visible) {
      if (r.ad_product !== "SB_TARGETING") continue;
      const key = `${r.campaign_id}|${r.ad_group_id}`;
      if (!formats.has(key) && !missing.has(key)) {
        missing.set(key, { campaignId: String(r.campaign_id), adGroupId: String(r.ad_group_id) });
      }
    }
    if (missing.size) {
      const errors = await backfillSbFormats([...missing.values()]);
      if (errors?.length) metadataWarning = "Sponsored Brands ad formats could not be refreshed. Showing stored data.";
      const refreshed = await db.execute({ sql: "SELECT campaign_id, ad_group_id, ad_format FROM ads_sb_ad_formats WHERE profile_id = ?", args: [profileId] });
      for (const r of refreshed.rows) formats.set(`${r.campaign_id}|${r.ad_group_id}`, String(r.ad_format));
    }
  }

  const grouped = new Map();
  for (const r of visible) {
    const label = matchTypeLabel({
      adProduct: r.ad_product,
      kind: r.kind,
      matchType: r.match_type,
      target: r.target,
      sbFormat: r.ad_product === "SB_TARGETING" ? formats.get(`${r.campaign_id}|${r.ad_group_id}`) || "" : "",
    });
    const acc = grouped.get(label) || { matchType: label, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
    for (const k of SUMS) acc[k] += Number(r[k] || 0);
    grouped.set(label, acc);
  }

  const filters = settings.filters || {};
  const rows = [...grouped.values()]
    .map(acc => ({ matchType: acc.matchType, ...metrics(acc) }))
    .filter(row => Object.entries(filters).every(([k, f]) => within(row[k], f)));

  const sort = settings.sort || "spend";
  const sign = settings.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const x = a[sort], y = b[sort];
    const order = x == null || y == null ? Number(x == null) - Number(y == null) : (x - y) * sign;
    return order || a.matchType.localeCompare(b.matchType);
  });

  const sum = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
  for (const row of rows) {
    const acc = grouped.get(row.matchType);
    for (const k of SUMS) sum[k] += acc[k];
  }
  const totals = metrics(sum);
  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention });

  return {
    from, to, page: 0, pageSize: rows.length || 7, total: rows.length, totals, rows,
    coverage, settings,
    ...(metadataWarning ? { metadataWarning } : {}),
  };
}
