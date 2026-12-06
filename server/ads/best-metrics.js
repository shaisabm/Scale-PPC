import { migrate } from "../db.js";
import { adGroupKey } from "./ad-group-metadata.js";
import { buildTargetingCoverage, hiddenKeyword, targetingCoverageQueries } from "./keywords.js";
import { metrics, within } from "./zero-sales.js";

const CAMPAIGN_PRODUCT = { SP_TARGETING: "SP", SB_TARGETING: "SB", SD_TARGETING: "SD" };
const STATE_PRODUCT = { SP_TARGETING: "SP_SEARCH", SB_TARGETING: "SB_SEARCH", SD_TARGETING: "SD" };

export const ALL_BEST_METRICS = {
  name: "All best metrics",
  description: "",
  showTracked: true,
  hideProductTargets: false,
  hideKeywordTargets: false,
  hideAutoTargets: false,
  hideExact: false,
  hidePhrase: false,
  hideBroad: false,
  hidePausedKeywords: false,
  hidePausedTargets: false,
  sort: "keyword",
  dir: "asc",
  filters: {},
  track: [],
  order: [],
  pageSize: 7,
};

const diffDesc = (x, y) => (Math.abs(y - x) > 1e-9 ? y - x : 0);
const diffAsc = (x, y) => (Math.abs(x - y) > 1e-9 ? x - y : 0);
const descNullLast = (x, y) => (x == null || y == null ? Number(x == null) - Number(y == null) : diffDesc(x, y));
const ascNullLast = (x, y) => (x == null || y == null ? Number(x == null) - Number(y == null) : diffAsc(x, y));

const BEST_METRIC_RULES = [
  {
    label: "Conversion",
    valid: d => d.conversion != null,
    cmp: (a, b) => diffDesc(a.conversion, b.conversion) || (b.orders - a.orders) || ascNullLast(a.acos, b.acos) || descNullLast(a.ctr, b.ctr) || b.date.localeCompare(a.date),
  },
  {
    label: "CTR",
    valid: d => d.ctr != null,
    cmp: (a, b) => diffDesc(a.ctr, b.ctr) || (b.orders - a.orders) || descNullLast(a.conversion, b.conversion) || ascNullLast(a.acos, b.acos) || b.date.localeCompare(a.date),
  },
  {
    label: "Orders",
    valid: () => true,
    cmp: (a, b) => (b.orders - a.orders) || descNullLast(a.conversion, b.conversion) || ascNullLast(a.acos, b.acos) || descNullLast(a.ctr, b.ctr) || b.date.localeCompare(a.date),
  },
  {
    label: "ACOS",
    valid: d => d.acos != null,
    cmp: (a, b) => diffAsc(a.acos, b.acos) || (b.orders - a.orders) || descNullLast(a.conversion, b.conversion) || descNullLast(a.ctr, b.ctr) || b.date.localeCompare(a.date),
  },
];

function bestTypeLabel(adProduct, kind, campTargeting, sbFormat) {
  if (adProduct === "SP_TARGETING") {
    if (campTargeting === "auto" || (!campTargeting && kind === "auto")) return "SP Auto";
    return "SP Manual";
  }
  if (adProduct === "SB_TARGETING") return sbFormat === "video" ? "SB Video" : "SB";
  if (adProduct === "SD_TARGETING") return "SD";
  return adProduct;
}

function pickBestDays(days) {
  const winners = new Map();
  for (const rule of BEST_METRIC_RULES) {
    let best = null;
    for (const day of days) {
      if (!rule.valid(day)) continue;
      if (!best || rule.cmp(day, best) < 0) best = day;
    }
    if (!best) continue;
    let labels = winners.get(best.date);
    if (!labels) winners.set(best.date, labels = []);
    labels.push(rule.label);
  }
  return days.flatMap(day => {
    const labels = winners.get(day.date);
    return labels ? [{ ...day, bestMetrics: labels.join(", ") }] : [];
  });
}

/**
 * Daily keyword and target snapshots where each target achieved its best Conversion, CTR, Orders,
 * or ACOS over `[from, to]`, considering only days with 2 or more orders.
 */
export async function bestMetrics(db, { profileId, from, to, today, settings = ALL_BEST_METRICS, backfillMetadata, backfillSbFormats }) {
  await migrate(db);
  const batch = await db.batch([
    {
      sql: `SELECT ad_product, date, campaign_id, ad_group_id, target_id,
                   campaign_name, ad_group_name, target, match_type, kind,
                   impressions, clicks, cost, orders, units, sales
            FROM ads_targets_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ? AND orders >= 2`,
      args: [profileId, from, to],
    },
    {
      sql: "SELECT ad_product, campaign_id, ad_group_id, keyword_id, state FROM ads_keyword_states WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: "SELECT ad_product, campaign_id, name, state, targeting FROM ads_campaigns WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: "SELECT ad_product, campaign_id, ad_group_id, name, state FROM ads_ad_group_metadata WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: "SELECT campaign_id, ad_group_id, ad_format FROM ads_sb_ad_formats WHERE profile_id = ?",
      args: [profileId],
    },
    ...targetingCoverageQueries(profileId, from, to),
  ], "read");

  const [raw, entities, campaignMeta, groupMeta, formatRows, synced, pending, refused, retention] = batch;
  const key = (product, campaignId, adGroupId, id) => JSON.stringify([product, String(campaignId), String(adGroupId), String(id)]);
  const current = new Map(entities.rows.map(r => [key(r.ad_product, r.campaign_id, r.ad_group_id, r.keyword_id), r]));
  const campaigns = new Map(campaignMeta.rows.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
  let metadata = new Map(groupMeta.rows.map(row => [adGroupKey(row.ad_product, row.campaign_id, row.ad_group_id), row]));
  const formats = new Map(formatRows.rows.map(r => [`${r.campaign_id}|${r.ad_group_id}`, String(r.ad_format)]));

  const byTarget = new Map();
  for (const r of raw.rows) {
    const adProduct = String(r.ad_product);
    const campaignId = String(r.campaign_id);
    const adGroupId = String(r.ad_group_id);
    const keywordId = String(r.target_id);
    const kind = String(r.kind || "");
    const matchType = kind === "keyword" ? String(r.match_type || "").trim().toLowerCase() : "";
    const entity = current.get(key(STATE_PRODUCT[adProduct], campaignId, adGroupId, keywordId));
    const camp = campaigns.get(`${CAMPAIGN_PRODUCT[adProduct]}|${campaignId}`);
    const agMeta = metadata.get(adGroupKey(adProduct, campaignId, adGroupId));
    const sbFormat = adProduct === "SB_TARGETING" ? formats.get(`${campaignId}|${adGroupId}`) || "" : "";
    const reportedCampaign = String(r.campaign_name || "").trim();
    const reportedAdGroup = String(r.ad_group_name || "").trim();
    const storedAdGroup = String(agMeta?.name || "").trim() ? agMeta.name : "";
    const m = metrics({
      impressions: Number(r.impressions),
      clicks: Number(r.clicks),
      cost: Number(r.cost),
      orders: Number(r.orders),
      units: Number(r.units),
      sales: Number(r.sales),
    });

    const entry = {
      adProduct,
      type: bestTypeLabel(adProduct, kind, camp?.targeting, sbFormat),
      campaignId,
      campaign: reportedCampaign || camp?.name || campaignId,
      campaignState: camp?.state || "unknown",
      adGroupId,
      adGroup: reportedAdGroup || storedAdGroup || adGroupId,
      adGroupState: agMeta?.state || "unknown",
      _hasReportedAdGroup: Boolean(reportedAdGroup),
      keywordId,
      keyword: String(r.target || ""),
      kind,
      state: entity?.state || "unknown",
      matchType,
      date: String(r.date),
      impressions: m.impressions,
      clicks: m.clicks,
      orders: m.orders,
      sales: m.sales,
      conversion: m.conversion,
      spend: m.spend,
      cpc: m.cpc,
      ctr: m.ctr,
      acos: m.acos,
      roas: m.roas,
    };

    const groupKey = key(adProduct, campaignId, adGroupId, keywordId);
    let group = byTarget.get(groupKey);
    if (!group) byTarget.set(groupKey, group = []);
    group.push(entry);
  }

  const filters = settings.filters || {};
  const rows = [];
  for (const days of byTarget.values()) {
    for (const row of pickBestDays(days)) {
      if (hiddenKeyword(settings, row)) continue;
      if (!Object.entries(filters).every(([k, f]) => within(row[k], f))) continue;
      rows.push(row);
    }
  }

  const warnings = [];
  if (backfillSbFormats && rows.length) {
    const missingSb = new Map();
    for (const row of rows) {
      if (row.adProduct !== "SB_TARGETING") continue;
      const k = `${row.campaignId}|${row.adGroupId}`;
      if (!formats.has(k) && !missingSb.has(k)) missingSb.set(k, { campaignId: row.campaignId, adGroupId: row.adGroupId });
    }
    if (missingSb.size) {
      try {
        const errors = await backfillSbFormats([...missingSb.values()]);
        if (errors?.length) warnings.push("Sponsored Brands ad formats could not be refreshed. Showing stored data.");
        const refreshed = await db.execute({ sql: "SELECT campaign_id, ad_group_id, ad_format FROM ads_sb_ad_formats WHERE profile_id = ?", args: [profileId] });
        for (const r of refreshed.rows) formats.set(`${r.campaign_id}|${r.ad_group_id}`, String(r.ad_format));
        for (const row of rows) {
          if (row.adProduct !== "SB_TARGETING") continue;
          const sbFormat = formats.get(`${row.campaignId}|${row.adGroupId}`) || "";
          row.type = bestTypeLabel(row.adProduct, row.kind, null, sbFormat);
        }
      } catch {
        warnings.push("Sponsored Brands ad formats could not be refreshed. Showing stored data.");
      }
    }
  }

  if (backfillMetadata && rows.length) {
    const missingGroups = new Map();
    for (const row of rows) {
      if (row._hasReportedAdGroup) continue;
      const k = adGroupKey(row.adProduct, row.campaignId, row.adGroupId);
      if (!String(metadata.get(k)?.name || "").trim() && !missingGroups.has(k)) {
        missingGroups.set(k, { adProduct: row.adProduct, campaignId: row.campaignId, adGroupId: row.adGroupId });
      }
    }
    if (missingGroups.size) {
      try {
        const errors = await backfillMetadata([...missingGroups.values()]);
        if (errors?.length) warnings.push("Ad group details could not be refreshed. Showing stored data.");
        const refreshed = await db.execute({ sql: "SELECT ad_product, campaign_id, ad_group_id, name, state FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] });
        metadata = new Map(refreshed.rows.map(row => [adGroupKey(row.ad_product, row.campaign_id, row.ad_group_id), row]));
        for (const row of rows) {
          const agMeta = metadata.get(adGroupKey(row.adProduct, row.campaignId, row.adGroupId));
          if (!agMeta) continue;
          if (!row._hasReportedAdGroup && String(agMeta.name || "").trim()) row.adGroup = agMeta.name;
          row.adGroupState = agMeta.state || row.adGroupState;
        }
      } catch {
        warnings.push("Ad group details could not be refreshed. Showing stored data.");
      }
    }
  }

  for (const row of rows) delete row._hasReportedAdGroup;

  const sort = settings.sort || "keyword";
  const sign = settings.dir === "desc" ? -1 : 1;
  rows.sort((a, b) => {
    const x = a[sort], y = b[sort];
    const order = x == null || y == null ? Number(x == null) - Number(y == null)
      : typeof x === "number" && typeof y === "number" ? (x - y) * sign
      : String(x).localeCompare(String(y)) * sign;
    return order
      || (a.keyword || "").localeCompare(b.keyword || "")
      || b.date.localeCompare(a.date)
      || a.campaign.localeCompare(b.campaign)
      || a.adGroup.localeCompare(b.adGroup)
      || a.adProduct.localeCompare(b.adProduct)
      || a.campaignId.localeCompare(b.campaignId)
      || a.adGroupId.localeCompare(b.adGroupId)
      || a.keywordId.localeCompare(b.keywordId);
  });

  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention });
  return {
    from,
    to,
    total: rows.length,
    rows,
    coverage,
    settings,
    ...(warnings.length ? { metadataWarning: warnings[0] } : {}),
  };
}
