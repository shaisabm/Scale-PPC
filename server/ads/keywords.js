import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { KEYWORD_ZERO_DEFAULTS } from "./insight-settings.js";
import { adGroupKey } from "./ad-group-metadata.js";
import { sdProductsQuery } from "./products.js";
import { TARGETING_PRODUCTS } from "./sync.js";
import { cents, dayCount, firstAvailable, matchesProductSets, metrics, productList, retentionQuery, within } from "./zero-sales.js";

const SPONSORED = { SP_TARGETING: "Products", SB_TARGETING: "Brands", SD_TARGETING: "Display" };
const CAMPAIGN_PRODUCT = { SP_TARGETING: "SP", SB_TARGETING: "SB", SD_TARGETING: "SD" };
const SEARCH_PRODUCT = { SP_TARGETING: "SP_SEARCH", SB_TARGETING: "SB_SEARCH" };
// ads_keyword_states keeps Sponsored Products and Brands entities under their search report's name.
const STATE_PRODUCT = { SP_TARGETING: "SP_SEARCH", SB_TARGETING: "SB_SEARCH", SD_TARGETING: "SD" };

/** SQL batch statements for report sync coverage over [from, to]. */
export function targetingCoverageQueries(profileId, from, to, products = TARGETING_PRODUCTS) {
  const placeholders = products.map(() => "?").join(", ");
  return [
    { sql: `SELECT ad_product, date FROM ads_synced_days WHERE profile_id = ? AND ad_product IN (${placeholders}) AND date BETWEEN ? AND ?`, args: [profileId, ...products, from, to] },
    { sql: `SELECT ad_product FROM ads_report_requests WHERE profile_id = ? AND ad_product IN (${placeholders}) AND time_unit <> 'SUMMARY' AND status IN ('PENDING', 'PROCESSING') GROUP BY ad_product`, args: [profileId, ...products] },
    { sql: `SELECT ad_product FROM ads_unsupported WHERE profile_id = ? AND ad_product IN (${placeholders})`, args: [profileId, ...products] },
    retentionQuery(profileId),
  ];
}

/** Per-report-product sync coverage over [from, to]. */
export function buildTargetingCoverage({ from, to, today, synced, pending, refused, retention }, products = TARGETING_PRODUCTS) {
  const waiting = new Set(pending.rows.map(r => r.ad_product)), unsupported = new Set(refused.rows.map(r => r.ad_product));
  const retained = new Map(retention.rows.map(r => [String(r.ad_product), String(r.start_date)]));
  const coverage = {};
  for (const k of products) {
    if (unsupported.has(k)) continue;
    const availableFrom = today ? firstAvailable(today, k, retained) : from;
    const reportedThrough = today ? addDays(today, -1) : to;
    const start = from > availableFrom ? from : availableFrom, end = to < reportedThrough ? to : reportedThrough;
    const days = synced.rows.filter(r => r.ad_product === k && r.date >= start && r.date <= end).length;
    coverage[k] = { days, expectedDays: dayCount(start, end), pending: waiting.has(k), availableFrom, reportedThrough };
  }
  return coverage;
}

/** SQL batch statements for the products each targeting ad group advertised over [from, to]. */
export function targetingAdGroupQueries(profileId, from, to) {
  return [
    { sql: "SELECT campaign_id, ad_group_id, asin FROM ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND asin <> '' AND date BETWEEN ? AND ? GROUP BY campaign_id, ad_group_id, asin", args: [profileId, from, to] },
    { sql: "SELECT campaign_id, ad_group_id, asins FROM ads_search_product_history WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND valid_from <= ? AND valid_to >= ?", args: [profileId, to, from] },
    sdProductsQuery(profileId),
  ];
}

/** Maps `[ad_product, campaign_id, ad_group_id]` JSON keys to sorted, comma-separated ASIN strings. */
export function buildAdvertisedMap(spProducts, sbProducts, sdProducts) {
  const advertised = new Map();
  const advertise = (product, r, asins) => {
    const k = JSON.stringify([product, String(r.campaign_id), String(r.ad_group_id)]);
    const set = advertised.get(k) || new Set();
    for (const asin of asins) if (asin) set.add(asin);
    advertised.set(k, set);
  };
  for (const r of spProducts.rows) advertise("SP_TARGETING", r, [String(r.asin)]);
  for (const r of sbProducts.rows) advertise("SB_TARGETING", r, String(r.asins).split(","));
  for (const r of sdProducts.rows) advertise("SD_TARGETING", r, [String(r.asin)]);
  return new Map([...advertised].map(([k, set]) => [k, [...set].sort().join(",")]));
}

/** Whether a keyword card's settings leave out a row (with its kind, match type and state). */
export function hiddenKeyword(settings, r) {
  const target = r.kind !== "keyword";
  return Boolean((settings.hideProductTargets && r.kind === "target") || (settings.hideKeywordTargets && r.kind === "keyword") || (settings.hideAutoTargets && r.kind === "auto")
    || (settings.hideExact && r.matchType === "exact") || (settings.hidePhrase && r.matchType === "phrase") || (settings.hideBroad && r.matchType === "broad")
    || (r.state === "paused" && (target ? settings.hidePausedTargets : settings.hidePausedKeywords)));
}

/** Every metric a keyword card can filter, sort or show, from summed counts. Null means unknown. */
function keywordMetrics(r) {
  const m = metrics(r);
  return {
    ...m,
    // Without product costs, P&L is only known when nothing sold: the spend, lost.
    pl: r.orders === 0 ? 0 - m.spend : null,
    // Amazon reports the share per day; over several days it's weighted by each day's impressions.
    topShare: r.shareImpressions ? r.shareSum / r.shareImpressions : null,
  };
}

function groupTargets(targets, settings, metadata) {
  const groups = new Map(), latest = new Map();
  for (const target of targets) {
    const key = adGroupKey(target.adProduct, target.campaignId, target.adGroupId);
    let group = groups.get(key);
    if (!group) {
      const { adProduct, sponsored, campaignId, adGroupId, asin } = target;
      const current = metadata.get(key);
      group = { adProduct, sponsored, campaignId, adGroupId, asin, counts: { ...target.counts }, kinds: new Set(),
        campaignState: target.campaignState || "unknown", state: current?.state || "unknown",
        adGroupState: current?.state || "unknown", defaultBid: current?.default_bid ?? null };
      groups.set(key, group);
    } else {
      for (const metric of Object.keys(group.counts)) group.counts[metric] += target.counts[metric];
    }
    group.kinds.add(target.kind);
    if (!latest.has(key) || target.lastDate > latest.get(key)) {
      latest.set(key, target.lastDate);
      group.campaign = target.campaign || target.campaignId;
      group.adGroup = target.adGroup || target.adGroupId;
    }
  }
  // Mixed groups remain visible as long as one of their targeting types is visible.
  return [...groups.values()].flatMap(({ kinds, ...group }) => [...kinds].some(kind => !hiddenKeyword(settings, { kind }))
    ? [{ ...group, ...metrics(group.counts) }] : []);
}

/**
 * One row per keyword or target (with its ad type, campaign and ad group) for a keyword insight
 * card. Counts are summed over the chosen dates before the card's filters, sort and pagination.
 * Keywords in ad groups advertising several products are listed like any other. `today` marks
 * Amazon's available dates.
 */
export async function keywordInsight(db, { profileId, from, to, today, page = 0, pageSize: asked, settings = KEYWORD_ZERO_DEFAULTS, productSets = [], asins = productSets, groupByAdGroup = false, campaignId = "", adGroupId = "", adProduct = "", backfillMetadata }) {
  // Rows per page: as asked, else the card's saved choice, else 7.
  const pageSize = asked ?? settings.pageSize ?? 7;
  await migrate(db);
  const batch = await db.batch([
    {
      // With exactly one MAX(), SQLite takes the other plain columns (names, text, kind, bid) from
      // the row it picks: the latest day in the range, so renamed campaigns show their new name.
      sql: `SELECT ad_product, campaign_id, ad_group_id, target_id, MAX(date) AS last_date, campaign_name, ad_group_name, target, match_type, kind, bid,
                   SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(cost) AS cost, SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales,
                   SUM(CASE WHEN top_share IS NULL THEN 0 ELSE impressions END) AS share_impressions, SUM(COALESCE(top_share, 0) * impressions) AS share_sum
            FROM ads_targets_daily WHERE profile_id = ? AND date BETWEEN ? AND ?
              ${campaignId ? "AND campaign_id = ?" : ""}
              ${adGroupId ? "AND ad_group_id = ?" : ""}
              ${adProduct ? "AND ad_product = ?" : ""}
            GROUP BY ad_product, campaign_id, ad_group_id, target_id`,
      args: [profileId, from, to, ...(campaignId ? [campaignId] : []), ...(adGroupId ? [adGroupId] : []), ...(adProduct ? [adProduct] : [])],
    },
    {
      sql: `SELECT s.ad_product, s.campaign_id, s.ad_group_id, s.keyword_id, s.state, b.bid FROM ads_keyword_states s
            LEFT JOIN ads_keyword_bids b ON b.profile_id = s.profile_id AND b.ad_product = s.ad_product AND b.kind = s.kind
              AND b.campaign_id = s.campaign_id AND b.ad_group_id = s.ad_group_id AND b.keyword_id = s.keyword_id
            WHERE s.profile_id = ?`,
      args: [profileId],
    },
    ...targetingCoverageQueries(profileId, from, to),
    // The products each ad group advertised in these dates: Sponsored Products through the ads that
    // reported, Sponsored Brands through the history of what its ads listed. Sponsored Display
    // reports name no product and its ads list has no history, so its ad groups take the product
    // ads they have enabled now, or, with none enabled, the ones they have.
    ...targetingAdGroupQueries(profileId, from, to),
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product, campaign_id, name, state, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product, campaign_id, ad_group_id, state, default_bid FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product FROM ads_target_share_windows WHERE profile_id = ? AND start_date = ? AND end_date = ?", args: [profileId, from, to] },
    { sql: "SELECT ad_product, campaign_id, ad_group_id, target_id, top_share FROM ads_target_share_summary WHERE profile_id = ? AND start_date = ? AND end_date = ?", args: [profileId, from, to] },
    ...(campaignId ? [{ sql: "SELECT name FROM ads_campaigns WHERE profile_id = ? AND campaign_id = ? AND name <> '' LIMIT 1", args: [profileId, campaignId] }] : []),
    ...(adGroupId ? [{
      sql: `SELECT ad_group_name AS name FROM ads_targets_daily WHERE profile_id = ? AND ad_group_id = ?
            ${adProduct ? "AND ad_product = ?" : ""} AND TRIM(ad_group_name) <> '' ORDER BY date DESC LIMIT 1`,
      args: [profileId, adGroupId, ...(adProduct ? [adProduct] : [])],
    }] : []),
  ], "read");
  const [raw, entities, synced, pending, refused, retention, spProducts, sbProducts, sdProducts, productRows, campaignMeta, groupMeta, shareWindows, shareSummary] = batch;
  const campaignRow = campaignId ? batch[14] : null;
  const adGroupRow = adGroupId ? batch[campaignId ? 15 : 14] : null;
  const shareWindowProducts = new Set(shareWindows.rows.map(r => String(r.ad_product)));
  const summaryShares = new Map(shareSummary.rows.map(r => [JSON.stringify([r.ad_product, String(r.campaign_id), String(r.ad_group_id), String(r.target_id)]), r]));
  const campaigns = new Map(campaignMeta.rows.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
  const loadMetadata = async () => {
    const { rows } = await db.execute({ sql: "SELECT ad_product, campaign_id, ad_group_id, state, default_bid FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] });
    return new Map(rows.map(row => [adGroupKey(row.ad_product, row.campaign_id, row.ad_group_id), row]));
  };
  let metadata = new Map(groupMeta.rows.map(row => [adGroupKey(row.ad_product, row.campaign_id, row.ad_group_id), row]));
  const advertised = buildAdvertisedMap(spProducts, sbProducts, sdProducts);
  const products = new Map(productRows.rows.map(r => [String(r.asin), r]));
  const key = (product, campaignId, adGroupId, id) => JSON.stringify([product, String(campaignId), String(adGroupId), String(id)]);
  const current = new Map(entities.rows.map(r => [key(r.ad_product, r.campaign_id, r.ad_group_id, r.keyword_id), r]));
  const targets = raw.rows.map(r => {
    const entity = current.get(key(STATE_PRODUCT[r.ad_product], r.campaign_id, r.ad_group_id, r.target_id));
    const camp = campaigns.get(`${CAMPAIGN_PRODUCT[r.ad_product]}|${r.campaign_id}`);
    let details = {};
    if (camp?.details) {
      try { details = JSON.parse(camp.details); } catch { details = {}; }
    }
    const counts = { impressions: Number(r.impressions), clicks: Number(r.clicks), cost: Number(r.cost), orders: Number(r.orders), units: Number(r.units), sales: Number(r.sales),
      shareImpressions: Number(r.share_impressions), shareSum: Number(r.share_sum) };
    const agMeta = metadata.get(adGroupKey(r.ad_product, r.campaign_id, r.ad_group_id));
    const asin = advertised.get(JSON.stringify([r.ad_product, String(r.campaign_id), String(r.ad_group_id)])) || "";
    const reportedCampaign = String(r.campaign_name || "").trim();
    const reportedAdGroup = String(r.ad_group_name || "").trim();
    const hasSummaryWindow = !groupByAdGroup && shareWindowProducts.has(r.ad_product);
    const summaryRow = hasSummaryWindow ? summaryShares.get(JSON.stringify([r.ad_product, String(r.campaign_id), String(r.ad_group_id), String(r.target_id)])) : null;
    const rowMetrics = keywordMetrics(counts);
    if (hasSummaryWindow) {
      const exactShare = summaryRow && summaryRow.top_share != null ? Number(summaryRow.top_share) : null;
      rowMetrics.topShare = exactShare;
      counts.shareImpressions = exactShare == null ? 0 : counts.impressions;
      counts.shareSum = exactShare == null ? 0 : exactShare * counts.shareImpressions;
    }
    const shareExact = hasSummaryWindow || from === to;
    return {
      adProduct: r.ad_product, sponsored: SPONSORED[r.ad_product], campaignId: String(r.campaign_id), adGroupId: String(r.ad_group_id), keywordId: String(r.target_id),
      campaign: reportedCampaign ? r.campaign_name : camp?.name || campaignRow?.rows[0]?.name || String(r.campaign_id),
      adGroup: reportedAdGroup ? r.ad_group_name : adGroupRow?.rows[0]?.name || String(r.ad_group_id),
      keyword: r.target, matchType: r.match_type, kind: r.kind, lastDate: r.last_date, state: entity?.state || "unknown",
      campaignState: camp?.state || "unknown", adGroupState: agMeta?.state || "unknown",
      portfolio: details.portfolio ?? null, biddingStrategy: details.biddingStrategy ?? null, counts, asin,
      ...rowMetrics,
      shareExact,
      // The bid the ads list gives now, else (for a target using its ad group's default bid, or one
      // not listed yet) the bid last reported in the range.
      currentBid: entity?.bid ?? (r.bid == null ? null : Number(r.bid)),
    };
  });
  const all = groupByAdGroup ? groupTargets(targets, settings, metadata) : targets;
  const matched = all.filter(r => matchesProductSets(r.asin, asins) && Object.entries(settings.filters).every(([k, f]) => within(r[k], f)) && (groupByAdGroup || !hiddenKeyword(settings, r)));
  // Unknown values sort last either way.
  const sign = settings.dir === "asc" ? 1 : -1;
  const byMetric = (a, b) => {
    const x = a[settings.sort], y = b[settings.sort];
    return x == null || y == null ? (x == null) - (y == null) : (x - y) * sign;
  };
  matched.sort((a, b) => byMetric(a, b) || (a.keyword || "").localeCompare(b.keyword || "") || a.campaign.localeCompare(b.campaign) || a.adGroup.localeCompare(b.adGroup)
    || a.adProduct.localeCompare(b.adProduct) || a.campaignId.localeCompare(b.campaignId) || a.adGroupId.localeCompare(b.adGroupId) || (a.keywordId || "").localeCompare(b.keywordId || ""));
  const total = matched.length;
  // A page past the end (the results shrank since it was asked for, after a sync say) gives the
  // last page instead, so the card keeps its rows and pager.
  const at = Math.min(page, Math.max(0, Math.ceil(total / pageSize) - 1));
  const shown = matched.slice(at * pageSize, (at + 1) * pageSize);
  let metadataWarning;
  if (backfillMetadata) {
    const missing = shown.filter(row => !metadata.has(adGroupKey(row.adProduct, row.campaignId, row.adGroupId)));
    if (missing.length) {
      try {
        const errors = await backfillMetadata(missing);
        if (errors?.length) metadataWarning = "Ad group details could not be refreshed. Showing stored data.";
        metadata = await loadMetadata();
        for (const row of missing) {
          const current = metadata.get(adGroupKey(row.adProduct, row.campaignId, row.adGroupId));
          if (current) {
            row.adGroupState = current.state;
            if (groupByAdGroup) { row.state = current.state; row.defaultBid = current.default_bid; }
          }
        }
      } catch {
        metadataWarning = "Ad group details could not be refreshed. Showing stored data.";
      }
    }
  }
  // The footer totals the current page; its ratios come from the page's sums. P&L adds up the rows
  // that have one, and a current bid doesn't add up.
  const sum = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0, shareImpressions: 0, shareSum: 0 };
  for (const r of shown) for (const k of Object.keys(sum)) sum[k] += r.counts[k];
  const known = shown.filter(r => r.pl != null);
  const totals = { ...keywordMetrics(sum), pl: known.length ? cents(known.reduce((n, r) => n + r.pl, 0)) : null, currentBid: null };
  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention });
  // As on the search term cards, title and image are the first product's and `products` lists every
  // product the row's ad group advertised. counts stays server-side; an undefined property is left
  // out of the JSON.
  const rows = shown.map(r => {
    const list = r.asin ? productList(products, r.asin) : [];
    return {
      ...r, counts: undefined, title: list[0]?.title || "", image: list[0]?.image || null, products: list,
      ...(groupByAdGroup ? {} : { shareImpressions: r.counts.shareImpressions, shareSum: r.counts.shareSum, shareExact: r.shareExact }),
    };
  });
  const campaign = campaignId ? String(rows[0]?.campaign || all[0]?.campaign || raw.rows[0]?.campaign_name || campaignRow?.rows[0]?.name || "") : undefined;
  const adGroup = adGroupId ? String(rows[0]?.adGroup || all[0]?.adGroup || raw.rows[0]?.ad_group_name || adGroupRow?.rows[0]?.name || "") : undefined;
  return { from, to, page: at, pageSize, total, totals, rows, coverage, settings,
    ...(metadataWarning ? { metadataWarning } : {}),
    ...(campaign !== undefined ? { campaign } : {}),
    ...(adGroup !== undefined ? { adGroup } : {}) };
}

/** Aggregated search terms triggered by one keyword or target over the chosen dates. */
export async function keywordSearchTerms(db, { profileId, adProduct, campaignId, adGroupId, keywordId, from, to, today }) {
  await migrate(db);
  if (adProduct === "SD_TARGETING") return { from, to, rows: [], detailComplete: true, unsupported: true };
  const searchProduct = SEARCH_PRODUCT[adProduct];
  if (!searchProduct) return { from, to, rows: [], detailComplete: true };
  const [terms, missing, synced, pending, refused, retention] = await db.batch([
    {
      sql: `SELECT search_term,
                   SUM(impressions) AS impressions, SUM(clicks) AS clicks,
                   SUM(cost) AS cost, SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales,
                   MAX(date) AS last_date
            FROM ads_search_term_details_daily t
            WHERE profile_id = ? AND ad_product = ? AND campaign_id = ? AND ad_group_id = ? AND keyword_id = ?
              AND date BETWEEN ? AND ?
              AND EXISTS (
                SELECT 1 FROM ads_search_detail_days d JOIN ads_synced_days s
                ON s.profile_id = d.profile_id AND s.ad_product = d.ad_product AND s.date = d.date AND s.synced_at = d.synced_at
                WHERE d.profile_id = t.profile_id AND d.ad_product = t.ad_product AND d.date = t.date
              )
            GROUP BY search_term`,
      args: [profileId, searchProduct, campaignId, adGroupId, keywordId, from, to],
    },
    {
      sql: `SELECT 1 FROM ads_synced_days s
            WHERE s.profile_id = ? AND s.ad_product = ? AND s.date BETWEEN ? AND ?
              AND NOT EXISTS (
                SELECT 1 FROM ads_search_detail_days d
                WHERE d.profile_id = s.profile_id AND d.ad_product = s.ad_product AND d.date = s.date AND d.synced_at = s.synced_at
              )
            LIMIT 1`,
      args: [profileId, searchProduct, from, to],
    },
    {
      sql: "SELECT date FROM ads_synced_days WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ?",
      args: [profileId, searchProduct, from, to],
    },
    {
      sql: "SELECT 1 FROM ads_report_requests WHERE profile_id = ? AND ad_product = ? AND status IN ('PENDING', 'PROCESSING') LIMIT 1",
      args: [profileId, searchProduct],
    },
    {
      sql: "SELECT 1 FROM ads_unsupported WHERE profile_id = ? AND ad_product = ? LIMIT 1",
      args: [profileId, searchProduct],
    },
    retentionQuery(profileId),
  ], "read");
  const retained = new Map(retention.rows.map(r => [String(r.ad_product), String(r.start_date)]));
  const availableFrom = today ? firstAvailable(today, searchProduct, retained) : from;
  const reportedThrough = today ? addDays(today, -1) : to;
  const start = from > availableFrom ? from : availableFrom, end = to < reportedThrough ? to : reportedThrough;
  const expectedDays = dayCount(start, end);
  const days = synced.rows.filter(r => r.date >= start && r.date <= end).length;
  const refusedProduct = refused.rows.length > 0;
  const coverage = {
    [searchProduct]: {
      days,
      expectedDays,
      pending: pending.rows.length > 0,
      availableFrom,
      reportedThrough,
      ...(refusedProduct ? { unsupported: true } : {}),
    },
  };
  const detailComplete = !refusedProduct && expectedDays > 0 && days >= expectedDays && missing.rows.length === 0;
  const rows = terms.rows.map(r => ({
    term: r.search_term,
    lastSeen: r.last_date,
    ...metrics({
      impressions: Number(r.impressions), clicks: Number(r.clicks), cost: Number(r.cost),
      orders: Number(r.orders), units: Number(r.units), sales: Number(r.sales), adProduct: searchProduct,
    }),
  })).sort((a, b) => b.orders - a.orders || b.clicks - a.clicks || b.spend - a.spend || a.term.localeCompare(b.term));
  return { from, to, rows, detailComplete, coverage };
}
