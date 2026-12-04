import { refreshCampaignMetadata } from "./campaign-metadata.js";
import { randomUUID } from "node:crypto";
import { migrate } from "../db.js";
import { addDays, todayIn } from "../http.js";
import { refreshProducts, refreshProductAds, sbAdFormat } from "./products.js";
import { refreshAdGroupMetadata } from "./ad-group-metadata.js";
import { refreshKeywordStates } from "./keyword-states.js";

// Sponsored Products per advertised ASIN (7-day attribution); Sponsored Brands and Sponsored
// Display per campaign (14-day). These match the Amazon Ads console's columns for each ad type.
// `historyDays` is how far back Amazon keeps each report type.
export const REPORTS = {
  SP: {
    historyDays: 90,
    adProduct: "SPONSORED_PRODUCTS",
    reportTypeId: "spAdvertisedProduct",
    groupBy: ["advertiser"],
    columns: ["date", "campaignId", "adGroupId", "adId", "advertisedAsin", "advertisedSku", "impressions", "clicks", "cost", "purchases7d", "unitsSoldClicks7d", "sales7d"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, adId: r.adId, asin: r.advertisedAsin, sku: r.advertisedSku, orders: r.purchases7d, units: r.unitsSoldClicks7d, sales: r.sales7d }),
  },
  SB: {
    historyDays: 60,
    adProduct: "SPONSORED_BRANDS",
    reportTypeId: "sbCampaigns",
    groupBy: ["campaign"],
    columns: ["date", "campaignId", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  SD: {
    historyDays: 60,
    adProduct: "SPONSORED_DISPLAY",
    reportTypeId: "sdCampaigns",
    groupBy: ["campaign"],
    columns: ["date", "campaignId", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  SP_SEARCH: {
    historyDays: 90,
    adProduct: "SPONSORED_PRODUCTS",
    reportTypeId: "spSearchTerm",
    groupBy: ["searchTerm"],
    columns: ["date", "campaignId", "adGroupId", "campaignName", "adGroupName", "keywordId", "keyword", "matchType", "searchTerm", "impressions", "clicks", "cost", "purchases7d", "unitsSoldClicks7d", "sales7d"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, term: r.searchTerm, orders: r.purchases7d, units: r.unitsSoldClicks7d, sales: r.sales7d }),
  },
  SB_SEARCH: {
    historyDays: 60,
    adProduct: "SPONSORED_BRANDS",
    reportTypeId: "sbSearchTerm",
    groupBy: ["searchTerm"],
    columns: ["date", "campaignId", "adGroupId", "campaignName", "adGroupName", "keywordId", "keywordText", "matchType", "searchTerm", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, term: r.searchTerm, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  // Keywords and targets, for the keyword insights. Sponsored Products and Brands also report each
  // one's bid that day and its top-of-search impression share; Sponsored Display reports neither.
  SP_TARGETING: {
    historyDays: 90,
    adProduct: "SPONSORED_PRODUCTS",
    reportTypeId: "spTargeting",
    groupBy: ["targeting"],
    columns: ["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "keywordId", "keyword", "matchType", "keywordType", "targeting", "keywordBid", "topOfSearchImpressionShare", "impressions", "clicks", "cost", "purchases7d", "unitsSoldClicks7d", "sales7d"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, targetId: r.keywordId, target: r.targeting ?? r.keyword, type: r.keywordType ?? r.matchType, bid: r.keywordBid, topShare: r.topOfSearchImpressionShare, orders: r.purchases7d, units: r.unitsSoldClicks7d, sales: r.sales7d }),
  },
  SB_TARGETING: {
    historyDays: 60,
    adProduct: "SPONSORED_BRANDS",
    reportTypeId: "sbTargeting",
    groupBy: ["targeting"],
    columns: ["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "keywordId", "keywordText", "keywordBid", "keywordType", "matchType", "targetingExpression", "targetingId", "targetingText", "targetingType", "topOfSearchImpressionShare", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, targetId: r.targetingId ?? r.keywordId, target: r.targetingText ?? r.keywordText, type: r.targetingType ?? r.keywordType, bid: r.keywordBid, topShare: r.topOfSearchImpressionShare, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  SD_TARGETING: {
    historyDays: 60,
    adProduct: "SPONSORED_DISPLAY",
    reportTypeId: "sdTargeting",
    groupBy: ["targeting"],
    columns: ["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "targetingId", "targetingExpression", "targetingText", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, targetId: r.targetingId, target: r.targetingText ?? r.targetingExpression, type: "TARGETING_EXPRESSION", bid: null, topShare: null, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  SB_PRODUCT_ADS: {
    historyDays: 60,
    adProduct: "SPONSORED_BRANDS",
    reportTypeId: "sbAds",
    groupBy: ["ads"],
    columns: ["date", "campaignId", "adGroupId", "adId", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, adId: r.adId, asin: "", sku: "", orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  SD_PRODUCT_ADS: {
    historyDays: 60,
    adProduct: "SPONSORED_DISPLAY",
    reportTypeId: "sdAdvertisedProduct",
    groupBy: ["advertiser"],
    columns: ["date", "campaignId", "adGroupId", "adId", "promotedAsin", "promotedSku", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, adGroupId: r.adGroupId, adId: r.adId, asin: r.promotedAsin, sku: r.promotedSku, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
  SP_PLACEMENT: {
    historyDays: 90,
    adProduct: "SPONSORED_PRODUCTS",
    reportTypeId: "spCampaigns",
    groupBy: ["campaign", "campaignPlacement"],
    columns: ["date", "campaignId", "campaignName", "campaignStatus", "placementClassification", "impressions", "clicks", "cost", "purchases7d", "unitsSoldClicks7d", "sales7d"],
    row: r => ({ campaignId: r.campaignId, placement: r.placementClassification, campaignName: r.campaignName, campaignStatus: r.campaignStatus, orders: r.purchases7d, units: r.unitsSoldClicks7d, sales: r.sales7d }),
  },
  SB_PLACEMENT: {
    historyDays: 60,
    adProduct: "SPONSORED_BRANDS",
    reportTypeId: "sbCampaignPlacement",
    groupBy: ["campaignPlacement"],
    columns: ["date", "campaignId", "campaignName", "campaignStatus", "placementClassification", "impressions", "clicks", "cost", "purchases", "unitsSold", "sales"],
    row: r => ({ campaignId: r.campaignId, placement: r.placementClassification, campaignName: r.campaignName, campaignStatus: r.campaignStatus, orders: r.purchases, units: r.unitsSold, sales: r.sales }),
  },
};

export const CAMPAIGN_PRODUCTS = ["SP", "SB", "SD"];
export const SEARCH_PRODUCTS = ["SP_SEARCH", "SB_SEARCH"];
export const TARGETING_PRODUCTS = ["SP_TARGETING", "SB_TARGETING", "SD_TARGETING"];
export const PLACEMENT_PRODUCTS = ["SP_PLACEMENT", "SB_PLACEMENT"];
export const PRODUCT_AD_PRODUCTS = ["SB_PRODUCT_ADS", "SD_PRODUCT_ADS"];
export const SHARE_PRODUCTS = ["SP_TARGETING", "SB_TARGETING"];
export const SHARE_PRESETS = [7, 14, 30];
const SHARE_HISTORY_DAYS = 14;

const SB_ADS = "application/vnd.sbadresource.v4+json";
const LEASE_MS = 2 * 60_000; // How long a sync may go without saving a page before another may take over.

export { sbAdFormat };

function groupSbAdFormat(ads) {
  const enabled = ads.filter(ad => String(ad.state || "").toUpperCase() === "ENABLED");
  const pool = enabled.length ? enabled : ads;
  if (pool.some(ad => sbAdFormat(ad) === "video")) return "video";
  if (pool.some(ad => ad?.ad_format === "")) return null;
  return "other";
}

/**
 * Fetches Sponsored Brands ad formats for any reported SB ad groups missing from `ads_sb_ad_formats`.
 * Returns any error messages without failing the caller's report.
 */
export async function backfillSbAdFormats(db, ads, profileId, groups, { now = Date.now, timeoutMs = 5000 } = {}) {
  if (!groups.length) return [];
  const signal = AbortSignal.timeout(timeoutMs);
  const stamp = new Date(now()).toISOString();
  const byId = new Map();
  for (const g of groups) {
    const id = String(g.adGroupId);
    if (!byId.has(id)) byId.set(id, { campaignId: String(g.campaignId), adGroupId: id });
  }
  const ids = [...byId.keys()];
  const errors = [];
  let processed = 0;
  for (let i = 0; i < ids.length; i += 10) {
    if (signal.aborted) {
      errors.push("SB ad formats: Timed out");
      break;
    }
    const batch = ids.slice(i, i + 10);
    const seen = new Set();
    const collected = new Map(batch.map(id => [id, []]));
    let nextToken;
    try {
      do {
        const res = await ads.request("POST", "/sb/v4/ads/list", {
          profileId,
          signal,
          contentType: SB_ADS,
          accept: SB_ADS,
          body: { maxResults: 100, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] }, adGroupIdFilter: { include: batch }, ...(nextToken ? { nextToken } : {}) },
        });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const page = res.data?.ads;
        if (!Array.isArray(page)) throw new Error("Invalid ad list response");
        for (const ad of page) {
          const id = String(ad.adGroupId ?? "");
          if (collected.has(id)) collected.get(id).push(ad);
        }
        nextToken = res.data.nextToken || null;
        if (nextToken && seen.has(nextToken)) throw new Error("Repeated pagination token");
        seen.add(nextToken);
      } while (nextToken);
      await db.batch(batch.map(id => {
        const g = byId.get(id);
        return {
          sql: "INSERT OR IGNORE INTO ads_sb_ad_formats (profile_id, campaign_id, ad_group_id, ad_format, synced_at) VALUES (?, ?, ?, ?, ?)",
          args: [profileId, g.campaignId, g.adGroupId, groupSbAdFormat(collected.get(id)), stamp],
        };
      }), "write");
      processed += batch.length;
    } catch (err) {
      errors.push(`SB ad formats: ${err.message}`);
      break;
    }
  }
  if (signal.aborted && !errors.length && processed < ids.length) {
    errors.push("SB ad formats: Timed out");
  }
  return errors;
}

/**
 * Lists Sponsored Brands ads, without changing any, to record which ASINs each ad group advertised
 * on which dates (ads_search_product_history). Each page is saved as it arrives, so a list still
 * going at `deadline` stops (returning false) and the next call carries on from there. Returns
 * true once the whole list has been read and the history updated, and false when it stopped
 * before that, or another sync is listing the profile's ads.
 */
export async function refreshSbProducts(db, ads, profileId, { timeZone = "America/Los_Angeles", now = Date.now, deadline = Infinity } = {}) {
  // One list per profile at a time. A call takes the lease, renews it with each write and gives it
  // up when it stops. Every write checks the lease in the same batch, so a call that lost it (it
  // stalled past lease_until, say, and another took over) changes nothing, and two syncs can't mix
  // their pages.
  const owner = randomUUID();
  const owns = "EXISTS (SELECT 1 FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?)";
  const renew = () => ({ sql: "UPDATE ads_product_map_status SET lease_until = ? WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?", args: [now() + LEASE_MS, profileId, owner] });
  const [, claim, status] = await db.batch([
    { sql: "INSERT INTO ads_product_map_status (profile_id, ad_product) VALUES (?, 'SB_SEARCH') ON CONFLICT (profile_id, ad_product) DO NOTHING", args: [profileId] },
    { sql: "UPDATE ads_product_map_status SET lease_owner = ?, lease_until = ? WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND (lease_owner IS NULL OR lease_until <= ?)", args: [owner, now() + LEASE_MS, profileId, now()] },
    { sql: "SELECT next_token, scan_started_at FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH'", args: [profileId] },
  ], "write");
  if (!claim.rowsAffected) return false;
  try {
    return await listAndRecord(status.rows[0]);
  } catch (err) {
    // Recorded before the lease is given up, and only while this call holds it, so a failure can't
    // overwrite what a sync that took over since has found. ready_at and the history stay as the
    // last refresh that worked left them.
    await db.execute({ sql: "UPDATE ads_product_map_status SET error = ? WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?", args: [err.message, profileId, owner] }).catch(() => {});
    throw err;
  } finally {
    // If giving the lease up fails, it runs out at lease_until instead.
    await db.execute({ sql: "UPDATE ads_product_map_status SET lease_owner = NULL, lease_until = NULL WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?", args: [profileId, owner] }).catch(() => {});
  }

  async function listAndRecord(saved) {
    // A list under way has scan_started_at. With a next_token it carries on from that page; without
    // one every page was read and saved, and only recording them is left.
    let nextToken = saved?.next_token || null;
    const startedAt = saved?.scan_started_at || new Date(now()).toISOString();
    if (!saved?.scan_started_at) await db.execute({ sql: `DELETE FROM ads_sb_ads_scan WHERE profile_id = ? AND ${owns}`, args: [profileId, profileId, owner] });
    if (!saved?.scan_started_at || nextToken) do {
      const left = deadline - now();
      if (left <= 0) return false;
      // A page still loading at the deadline is dropped; the next call asks for it again.
      const signal = Number.isFinite(left) ? AbortSignal.timeout(Math.ceil(left)) : undefined;
      let res;
      try {
        res = await ads.request("POST", "/sb/v4/ads/list", {
          profileId,
          // Archived ads too: archiving one changes what its ad group advertises.
          body: { maxResults: 100, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] }, ...(nextToken ? { nextToken } : {}) },
          contentType: SB_ADS,
          accept: SB_ADS,
          signal,
        });
      } catch (err) {
        if (signal?.aborted) return false;
        throw err;
      }
      const { status, data } = res;
      if (status !== 200) {
        // Only the token changes between pages, so HTTP 400 means Amazon refused it (it expired, say)
        // and the next call starts the list over. Other failures keep it, to carry on from.
        if (status === 400 && nextToken) await db.execute({ sql: "UPDATE ads_product_map_status SET next_token = NULL, scan_started_at = NULL WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?", args: [profileId, owner] });
        throw new Error(`Sponsored Brands ad list failed: HTTP ${status}`);
      }
      nextToken = data.nextToken || null;
      const [kept] = await db.batch([
        renew(),
        ...(data.ads || []).map(ad => ({
          sql: `INSERT OR REPLACE INTO ads_sb_ads_scan (profile_id, ad_id, campaign_id, ad_group_id, state, asins, ad_format, created_ms, updated_ms) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${owns}`,
          args: [profileId, String(ad.adId), String(ad.campaignId), String(ad.adGroupId), String(ad.state || ""), (ad.creative?.asins || []).map(String).join(","), sbAdFormat(ad), ad.extendedData?.creationDate ?? null, ad.extendedData?.lastUpdateDate ?? null, profileId, owner],
        })),
        { sql: "UPDATE ads_product_map_status SET next_token = ?, scan_started_at = ? WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?", args: [nextToken, startedAt, profileId, owner] },
      ], "write");
      if (!kept.rowsAffected) return false;
    } while (nextToken);

    const startedMs = Date.parse(startedAt), dayOf = ms => todayIn(timeZone, ms);
    // Ads can still change later on the day the list began, so it confirms them through the day before.
    const through = addDays(dayOf(startedMs), -1);
    const [listed, known] = await db.batch([
      { sql: "SELECT * FROM ads_sb_ads_scan WHERE profile_id = ?", args: [profileId] },
      { sql: "SELECT * FROM ads_search_product_history WHERE profile_id = ? AND ad_product = 'SB_SEARCH' ORDER BY valid_to", args: [profileId] },
    ], "read");
    const latest = new Map(known.rows.map(r => [`${r.campaign_id}|${r.ad_group_id}`, r]));
    const groups = new Map();
    for (const ad of listed.rows) {
      const key = `${ad.campaign_id}|${ad.ad_group_id}`;
      const g = groups.get(key) || { campaignId: ad.campaign_id, adGroupId: ad.ad_group_id, asins: new Set(), ads: [], changed: 0, created: Infinity };
      g.ads.push(ad);
      // Only enabled ads serve, but any ad's change can change what the group advertises. An ad
      // without dates counts as changed when the list began, and an enabled one listing no ASINs
      // leaves the group's products unknown.
      if (ad.state === "ENABLED") {
        const asins = String(ad.asins).split(",").filter(Boolean);
        if (!asins.length) g.unknown = true;
        for (const asin of asins) g.asins.add(asin);
      }
      g.changed = Math.max(g.changed, Number(ad.updated_ms) || startedMs);
      g.created = Math.min(g.created, Number(ad.created_ms) || startedMs);
      groups.set(key, g);
    }
    const stmts = [], stamp = new Date(now()).toISOString();
    for (const [key, g] of groups) {
      const format = groupSbAdFormat(g.ads);
      if (format) {
        stmts.push({
          sql: `INSERT OR REPLACE INTO ads_sb_ad_formats (profile_id, campaign_id, ad_group_id, ad_format, synced_at) SELECT ?, ?, ?, ?, ? WHERE ${owns}`,
          args: [profileId, g.campaignId, g.adGroupId, format, stamp, profileId, owner],
        });
      }
      if (g.unknown || !g.asins.size) continue;
      const asins = [...g.asins].sort().join(","), prev = latest.get(key);
      if (prev && prev.asins === asins && g.changed < Date.parse(prev.observed_at)) {
        // Unchanged since the list that last confirmed it.
        stmts.push({ sql: `UPDATE ads_search_product_history SET valid_to = ?, observed_at = ? WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND campaign_id = ? AND ad_group_id = ? AND valid_from = ? AND ${owns}`, args: [through, startedAt, profileId, g.campaignId, g.adGroupId, prev.valid_from, profileId, owner] });
        continue;
      }
      // The day of a change may mix products, unless it's the day the group's ads were all made.
      const changedOn = dayOf(g.changed);
      let start = changedOn === dayOf(g.created) ? changedOn : addDays(changedOn, 1);
      if (prev && start <= prev.valid_to) start = addDays(prev.valid_to, 1);
      if (start > through) continue;
      stmts.push({ sql: `INSERT OR REPLACE INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) SELECT ?, 'SB_SEARCH', ?, ?, ?, ?, ?, ? WHERE ${owns}`, args: [profileId, g.campaignId, g.adGroupId, asins, start, through, startedAt, profileId, owner] });
    }
    // The status update comes last: it gives up the lease, which the statements before it check.
    const [kept] = await db.batch([
      renew(),
      ...stmts,
      { sql: `DELETE FROM ads_sb_ads_scan WHERE profile_id = ? AND ${owns}`, args: [profileId, profileId, owner] },
      { sql: "UPDATE ads_product_map_status SET ready_at = ?, ready_through = ?, error = NULL, next_token = NULL, scan_started_at = NULL, lease_owner = NULL, lease_until = NULL WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND lease_owner = ?", args: [new Date(now()).toISOString(), through, profileId, owner] },
    ], "write");
    return kept.rowsAffected > 0;
  }
}

const FRESH_DAYS = 14; // Attribution can still change numbers this recent, so refresh them daily.
const STALE_MS = 20 * 3600 * 1000;
const MAX_WINDOW = 31; // Longest date range a daily report may cover.
const GIVE_UP_MS = 24 * 3600 * 1000;
const POLL_MS = 10_000;

export function reportSpec(product, { start, end }, timeUnit = "DAILY") {
  const r = REPORTS[product];
  return {
    name: `scale-ppc ${product}${timeUnit === "SUMMARY" ? " SUMMARY" : ""} ${start}..${end}`,
    startDate: start,
    endDate: end,
    configuration: {
      adProduct: r.adProduct,
      groupBy: r.groupBy,
      columns: timeUnit === "SUMMARY" ? r.columns.filter(c => c !== "date") : r.columns,
      reportTypeId: r.reportTypeId,
      timeUnit,
      format: "GZIP_JSON",
    },
  };
}

/**
 * Preset windows (Last 7, 14, 30 Days ending on `lastDate`) that need a fresh SUMMARY share
 * report: never synced for that exact window, or last synced more than STALE_MS ago.
 */
export function planShareWindows({ lastDate, synced, now, presets = SHARE_PRESETS, retentionStart = "" }) {
  return presets
    .map(days => ({ start: addDays(lastDate, 1 - days), end: lastDate }))
    .filter(({ start }) => !retentionStart || start >= retentionStart)
    .filter(({ start, end }) => {
      const at = synced.get(`${start}|${end}`);
      return !at || now - Date.parse(at) > STALE_MS;
    });
}

/**
 * Date windows to request, oldest first: days never stored, plus recent days last stored more
 * than STALE_MS ago. The day that just left the fresh window stays eligible for that check,
 * so a run that stored it too recently can still pick up a restatement next time. Consecutive
 * days share a window of up to `maxWindow` days.
 * `synced` maps "YYYY-MM-DD" to the ISO time that day was stored.
 */
export function planWindows({ lastDate, synced, now, historyDays, freshDays = FRESH_DAYS, maxWindow = MAX_WINDOW }) {
  const windows = [];
  let current = null;
  for (let i = historyDays - 1; i >= 0; i--) {
    const date = addDays(lastDate, -i);
    const at = synced.get(date);
    // i === freshDays just left the window. The previous daily run can store that day and
    // return before STALE_MS, so this run still applies the stale check.
    const due = !at || (i <= freshDays && now - Date.parse(at) > STALE_MS);
    if (!due) current = null;
    else if (current && current.days < maxWindow) Object.assign(current, { end: date, days: current.days + 1 });
    else windows.push((current = { start: date, end: date, days: 1 }));
  }
  return windows.map(({ start, end }) => ({ start, end }));
}

const num = v => Number(v) || 0;

/** Preserve each keyword/match contribution before summing the summary report. */
export function normalizeSearchDetails(product, rows) {
  const grouped = new Map();
  for (const raw of rows || []) {
    const [counts] = normalizeRows(product, [raw]);
    const row = { ...counts, campaignName: String(raw.campaignName || ""), adGroupName: String(raw.adGroupName || ""),
      keywordId: String(raw.keywordId ?? ""), keyword: String(raw.keyword || raw.keywordText || raw.targeting || ""), matchType: String(raw.matchType || "") };
    const key = JSON.stringify([row.date, row.campaignId, row.adGroupId, row.term, row.keywordId, row.keyword, row.matchType]);
    const prev = grouped.get(key);
    if (prev) for (const k of ["impressions", "clicks", "cost", "orders", "units", "sales"]) prev[k] += row[k];
    else grouped.set(key, row);
  }
  return [...grouped.values()];
}

// Keywords match exactly, by phrase or broadly; Sponsored Products' automatic targets (close match,
// substitutes and the like) and Sponsored Brands' themes are auto; the rest (products, categories,
// audiences) are targets.
const KEYWORD_TYPES = ["EXACT", "PHRASE", "BROAD"], AUTO_TYPES = ["TARGETING_EXPRESSION_PREDEFINED", "THEME"];
const optional = v => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** SUMMARY targeting report rows -> exact multi-day top-of-search impression share per target. */
export function normalizeShareSummary(product, rows) {
  const pick = REPORTS[product].row;
  const out = new Map();
  for (const raw of rows || []) {
    const r = pick(raw);
    const campaignId = String(r.campaignId ?? ""), adGroupId = String(r.adGroupId ?? "");
    const target = String(r.target ?? "");
    const targetId = String(r.targetId ?? target);
    const topShare = optional(r.topShare);
    const impressions = num(raw.impressions);
    const key = JSON.stringify([campaignId, adGroupId, targetId]);
    const prev = out.get(key);
    if (!prev) {
      out.set(key, {
        campaignId, adGroupId, targetId, topShare,
        shareImpressions: topShare == null ? 0 : impressions,
        shareSum: topShare == null ? 0 : topShare * impressions,
      });
    } else if (topShare != null) {
      prev.shareImpressions += impressions;
      prev.shareSum += topShare * impressions;
      prev.topShare = prev.shareImpressions ? prev.shareSum / prev.shareImpressions : topShare;
    }
  }
  return [...out.values()].map(({ campaignId, adGroupId, targetId, topShare }) => ({ campaignId, adGroupId, targetId, topShare }));
}

/** Replaces one preset window's exact top-of-search impression share snapshot in one transaction. */
export async function storeShareSummary(db, { profileId, product, start, end, rows, syncedAt, pruneBefore = "" }) {
  const stmts = [
    { sql: "DELETE FROM ads_target_share_summary WHERE profile_id = ? AND ad_product = ? AND start_date = ? AND end_date = ?", args: [profileId, product, start, end] },
    ...(pruneBefore ? [
      { sql: "DELETE FROM ads_target_share_summary WHERE profile_id = ? AND ad_product = ? AND end_date < ?", args: [profileId, product, pruneBefore] },
      { sql: "DELETE FROM ads_target_share_windows WHERE profile_id = ? AND ad_product = ? AND end_date < ?", args: [profileId, product, pruneBefore] },
    ] : []),
  ];
  for (const r of rows || []) {
    stmts.push({
      sql: "INSERT INTO ads_target_share_summary (profile_id, ad_product, start_date, end_date, campaign_id, ad_group_id, target_id, top_share, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [profileId, product, start, end, r.campaignId, r.adGroupId, r.targetId, r.topShare, syncedAt],
    });
  }
  stmts.push({
    sql: "INSERT OR REPLACE INTO ads_target_share_windows (profile_id, ad_product, start_date, end_date, synced_at) VALUES (?, ?, ?, ?, ?)",
    args: [profileId, product, start, end, syncedAt],
  });
  await db.batch(stmts, "write");
}

/** Targeting report rows -> one row per date/campaign/ad group/keyword or target. */
export function normalizeTargets(product, rows) {
  const pick = REPORTS[product].row;
  const out = new Map();
  for (const raw of rows || []) {
    const r = pick(raw);
    const type = String(r.type || "").toUpperCase(), target = String(r.target ?? "");
    const kind = KEYWORD_TYPES.includes(type) ? "keyword" : AUTO_TYPES.includes(type) ? "auto" : "target";
    const row = { date: raw.date, campaignId: String(r.campaignId ?? ""), adGroupId: String(r.adGroupId ?? ""), targetId: String(r.targetId ?? target),
      campaignName: String(raw.campaignName || ""), adGroupName: String(raw.adGroupName || ""), target, kind, matchType: kind === "keyword" ? type.toLowerCase() : "",
      bid: optional(r.bid), topShare: optional(r.topShare) };
    const key = [row.date, row.campaignId, row.adGroupId, row.targetId].join("|");
    const acc = out.get(key) || { ...row, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
    acc.impressions += num(raw.impressions);
    acc.clicks += num(raw.clicks);
    acc.cost += num(raw.cost);
    acc.orders += num(r.orders);
    acc.units += num(r.units);
    acc.sales += num(r.sales);
    out.set(key, acc);
  }
  return [...out.values()];
}

/** Placement report rows -> one row per date/campaign/placement with summed metrics. */
export function normalizePlacements(product, rows) {
  const pick = REPORTS[product].row;
  const out = new Map();
  for (const raw of rows || []) {
    const r = pick(raw);
    const row = {
      date: raw.date,
      campaignId: String(r.campaignId ?? ""),
      placement: String(r.placement ?? "").trim(),
      campaignName: String(r.campaignName || ""),
      campaignStatus: String(r.campaignStatus || "").toLowerCase(),
    };
    const key = [row.date, row.campaignId, row.placement].join("|");
    const acc = out.get(key) || { ...row, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
    acc.impressions += num(raw.impressions);
    acc.clicks += num(raw.clicks);
    acc.cost += num(raw.cost);
    acc.orders += num(r.orders);
    acc.units += num(r.units);
    acc.sales += num(r.sales);
    out.set(key, acc);
  }
  return [...out.values()];
}

/** Report rows -> one row per date/campaign/ad group/ASIN with summed metrics. */
export function normalizeRows(product, rows) {
  const pick = REPORTS[product].row;
  const out = new Map();
  for (const raw of rows || []) {
    const r = pick(raw);
    const search = SEARCH_PRODUCTS.includes(product);
    const row = { date: raw.date, campaignId: String(r.campaignId ?? ""), adGroupId: String(r.adGroupId ?? ""), ...(search ? { term: String(r.term ?? "") } : { asin: String(r.asin ?? "") }) };
    const key = [row.date, row.campaignId, row.adGroupId, search ? row.term : row.asin].join("|");
    const acc = out.get(key) || { ...row, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
    acc.impressions += num(raw.impressions);
    acc.clicks += num(raw.clicks);
    acc.cost += num(raw.cost);
    acc.orders += num(r.orders);
    acc.units += num(r.units);
    acc.sales += num(r.sales);
    out.set(key, acc);
  }
  return [...out.values()];
}

/** Product-ad report rows -> one row per date/campaign/ad group/adId/ASIN/SKU with summed metrics. */
export function normalizeProductAds(product, rows) {
  const pick = REPORTS[product].row;
  const out = new Map();
  for (const raw of rows || []) {
    const r = pick(raw);
    const row = {
      date: raw.date,
      campaignId: String(r.campaignId ?? ""),
      adGroupId: String(r.adGroupId ?? ""),
      adId: String(r.adId ?? raw.adId ?? ""),
      asin: String(r.asin ?? ""),
      sku: String(r.sku ?? raw.advertisedSku ?? ""),
    };
    const key = JSON.stringify([row.date, row.campaignId, row.adGroupId, row.adId, row.asin, row.sku]);
    const acc = out.get(key) || { ...row, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
    acc.impressions += num(raw.impressions);
    acc.clicks += num(raw.clicks);
    acc.cost += num(raw.cost);
    acc.orders += num(r.orders);
    acc.units += num(r.units);
    acc.sales += num(r.sales);
    out.set(key, acc);
  }
  return [...out.values()];
}

/**
 * Requests one window's report. When Amazon answers that the report type doesn't go back that
 * far, the window starts at the earliest date Amazon gives instead, or is skipped (null), and
 * `remember` is told that date.
 */
async function requestReport(ads, profileId, product, w, remember) {
  try {
    return { ...w, reportId: await ads.createReport(profileId, reportSpec(product, w)) };
  } catch (err) {
    const retention = /retention start date \((\d{4}-\d{2}-\d{2})\)/.exec(err.message);
    if (!retention) throw err;
    await remember(retention[1]);
    if (retention[1] > w.end) return null;
    const clamped = { start: retention[1], end: w.end };
    return { ...clamped, reportId: await ads.createReport(profileId, reportSpec(product, clamped)) };
  }
}

/** Replaces one window's rows and marks its days as stored, in one transaction. */
export async function storeWindow(db, { profileId, product, start, end, rows, syncedAt, detailRows, productAdRows, omittedDays, deferProductAdDays = false }) {
  const productAd = PRODUCT_AD_PRODUCTS.includes(product);
  const search = SEARCH_PRODUCTS.includes(product), targeting = TARGETING_PRODUCTS.includes(product), placement = PLACEMENT_PRODUCTS.includes(product);
  const dailyAdProduct = product === "SD_PRODUCT_ADS" ? "SD" : product === "SB_PRODUCT_ADS" ? "SB" : product;
  const table = productAd ? "ads_product_ads_daily" : search ? "ads_search_terms_daily" : targeting ? "ads_targets_daily" : placement ? "ads_placements_daily" : "ads_daily";
  const sbReport = product === "SB_PRODUCT_ADS";
  const sbNotStale = dateExpr => `NOT EXISTS (
    SELECT 1 FROM ads_synced_days s
    WHERE s.profile_id = ? AND s.ad_product = 'SB_PRODUCT_ADS' AND s.date = ${dateExpr}
      AND s.synced_at GLOB '[0-9][0-9][0-9][0-9]-*' AND s.synced_at > ?
  )`;
  const stmts = [sbReport ? {
    sql: `DELETE FROM ads_product_ads_daily
          WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ?
            AND ${sbNotStale("ads_product_ads_daily.date")}`,
    args: [profileId, start, end, profileId, syncedAt],
  } : { sql: `DELETE FROM ${table} WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ?`, args: [profileId, dailyAdProduct, start, end] }];
  const pushProductAd = (adProduct, r) => stmts.push(adProduct === "SB" ? {
    sql: `INSERT INTO ads_product_ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, ad_id, asin, sku, impressions, clicks, cost, orders, units, sales)
          SELECT ?, 'SB', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ${sbNotStale("?")}`,
    args: [profileId, r.date, r.campaignId, r.adGroupId, r.adId ?? "", r.asin ?? "", r.sku ?? "", r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales, profileId, r.date, syncedAt],
  } : {
    sql: `INSERT INTO ads_product_ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, ad_id, asin, sku, impressions, clicks, cost, orders, units, sales)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [profileId, adProduct, r.date, r.campaignId, r.adGroupId, r.adId ?? "", r.asin ?? "", r.sku ?? "", r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales],
  });
  for (const r of rows) {
    if (r.date < start || r.date > end) continue;
    if (productAd) pushProductAd(dailyAdProduct, r);
    else stmts.push(targeting ? {
      sql: `INSERT INTO ads_targets_daily (profile_id, ad_product, date, campaign_id, ad_group_id, target_id, campaign_name, ad_group_name, target, match_type, kind, bid, top_share, impressions, clicks, cost, orders, units, sales)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, product, r.date, r.campaignId, r.adGroupId, r.targetId, r.campaignName, r.adGroupName, r.target, r.matchType, r.kind, r.bid, r.topShare, r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales],
    } : placement ? {
      sql: `INSERT INTO ads_placements_daily (profile_id, ad_product, date, campaign_id, placement, campaign_name, campaign_status, impressions, clicks, cost, orders, units, sales)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, product, r.date, r.campaignId, r.placement, r.campaignName, r.campaignStatus || "", r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales],
    } : search ? {
      sql: "INSERT INTO ads_search_terms_daily (profile_id, ad_product, date, campaign_id, ad_group_id, search_term, impressions, clicks, cost, orders, units, sales) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [profileId, product, r.date, r.campaignId, r.adGroupId, r.term, r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales],
    } : {
      sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [profileId, product, r.date, r.campaignId, r.adGroupId, r.asin, r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales],
    });
  }
  if (product === "SP" && productAdRows) {
    stmts.push({ sql: "DELETE FROM ads_product_ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND date BETWEEN ? AND ?", args: [profileId, start, end] });
    for (const r of productAdRows) {
      if (r.date < start || r.date > end) continue;
      pushProductAd("SP", r);
    }
  }
  if (search) {
    stmts.push({ sql: "DELETE FROM ads_search_term_details_daily WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ?", args: [profileId, product, start, end] });
    stmts.push({ sql: "DELETE FROM ads_search_detail_days WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ?", args: [profileId, product, start, end] });
    for (const r of detailRows || []) {
      if (r.date < start || r.date > end) continue;
      stmts.push({ sql: `INSERT INTO ads_search_term_details_daily
        (profile_id, ad_product, date, campaign_id, ad_group_id, search_term, keyword_id, keyword, match_type, campaign_name, ad_group_name, impressions, clicks, cost, orders, units, sales)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profileId, product, r.date, r.campaignId, r.adGroupId, r.term, r.keywordId, r.keyword, r.matchType, r.campaignName, r.adGroupName, r.impressions, r.clicks, r.cost, r.orders, r.units, r.sales] });
    }
  }
  const reportedByDate = new Map();
  if (product === "SB_PRODUCT_ADS") {
    for (const r of rows || []) {
      if (!r.date || !r.campaignId) continue;
      if (!reportedByDate.has(r.date)) reportedByDate.set(r.date, new Set());
      reportedByDate.get(r.date).add(String(r.campaignId));
    }
  }
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const skipMarkers = omittedDays?.has(d);
    if (search && detailRows) stmts.push({ sql: "INSERT OR REPLACE INTO ads_search_detail_days VALUES (?, ?, ?, ?)", args: [profileId, product, d, syncedAt] });
    if (product === "SP" && productAdRows) stmts.push({ sql: "INSERT OR REPLACE INTO ads_product_ad_days VALUES (?, 'SP', ?, ?)", args: [profileId, d, syncedAt] });
    if (product === "SB_PRODUCT_ADS" && deferProductAdDays) {
      const cids = [...(reportedByDate.get(d) || [])].sort();
      stmts.push({
        sql: `DELETE FROM ads_product_ad_days
              WHERE profile_id = ? AND ad_product = 'SB' AND date = ? AND synced_at <= ?
                AND ${sbNotStale("?")}`,
        args: [profileId, d, syncedAt, profileId, d, syncedAt],
      });
      stmts.push({
        sql: `INSERT INTO ads_sb_coverage_pending (profile_id, date, synced_at, campaigns_json)
              SELECT ?, ?, ?, ? WHERE ${sbNotStale("?")}
              ON CONFLICT (profile_id, date) DO UPDATE SET
                synced_at = excluded.synced_at, campaigns_json = excluded.campaigns_json
              WHERE excluded.synced_at >= ads_sb_coverage_pending.synced_at`,
        args: [profileId, d, syncedAt, JSON.stringify(cids), profileId, d, syncedAt],
      });
    } else if (productAd) {
      if (sbReport) {
        if (skipMarkers) {
          stmts.push({
            sql: `DELETE FROM ads_product_ad_days
                  WHERE profile_id = ? AND ad_product = 'SB' AND date = ? AND synced_at <= ?
                    AND ${sbNotStale("?")}`,
            args: [profileId, d, syncedAt, profileId, d, syncedAt],
          });
        } else {
          stmts.push({
            sql: `INSERT INTO ads_product_ad_days (profile_id, ad_product, date, synced_at)
                  SELECT ?, 'SB', ?, ? WHERE ${sbNotStale("?")}
                  ON CONFLICT (profile_id, ad_product, date) DO UPDATE SET synced_at = excluded.synced_at
                  WHERE ads_product_ad_days.synced_at NOT GLOB '[0-9][0-9][0-9][0-9]-*'
                    OR ads_product_ad_days.synced_at <= excluded.synced_at`,
            args: [profileId, d, syncedAt, profileId, d, syncedAt],
          });
        }
        stmts.push({
          sql: `DELETE FROM ads_sb_coverage_pending
                WHERE profile_id = ? AND date = ? AND synced_at <= ? AND ${sbNotStale("?")}`,
          args: [profileId, d, syncedAt, profileId, d, syncedAt],
        });
      } else {
        if (skipMarkers) stmts.push({ sql: "DELETE FROM ads_product_ad_days WHERE profile_id = ? AND ad_product = ? AND date = ?", args: [profileId, dailyAdProduct, d] });
        else stmts.push({ sql: "INSERT OR REPLACE INTO ads_product_ad_days VALUES (?, ?, ?, ?)", args: [profileId, dailyAdProduct, d, syncedAt] });
      }
    }
    stmts.push(sbReport ? {
      sql: `INSERT INTO ads_synced_days (profile_id, ad_product, date, synced_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (profile_id, ad_product, date) DO UPDATE SET synced_at = excluded.synced_at
            WHERE ads_synced_days.synced_at NOT GLOB '[0-9][0-9][0-9][0-9]-*' OR ads_synced_days.synced_at <= excluded.synced_at`,
      args: [profileId, product, d, syncedAt],
    } : {
      sql: "INSERT OR REPLACE INTO ads_synced_days (profile_id, ad_product, date, synced_at) VALUES (?, ?, ?, ?)",
      args: [profileId, product, d, syncedAt],
    });
  }
  await db.batch(stmts, "write");
}

async function analyzeSbCoverage(db, { profileId, start, end, rows, reportedByDay: givenReported }) {
  const [sbSyncRow, sbCamps, sbAds, sbDaily, sbProdAdsDaily, sbHistory] = await db.batch([
    { sql: "SELECT synced_at FROM ads_product_ad_sync WHERE profile_id = ? AND ad_product = 'SB'", args: [profileId] },
    { sql: "SELECT campaign_id, state, details FROM ads_campaigns WHERE profile_id = ? AND ad_product = 'SB'", args: [profileId] },
    { sql: "SELECT ad_id, campaign_id FROM ads_product_ads WHERE profile_id = ? AND ad_product = 'SB'", args: [profileId] },
    { sql: "SELECT date, campaign_id FROM ads_daily WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ? AND campaign_id <> ''", args: [profileId, start, end] },
    { sql: "SELECT date, campaign_id FROM ads_product_ads_daily WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ? AND campaign_id <> ''", args: [profileId, start, end] },
    { sql: "SELECT ad_id, campaign_id, valid_from, valid_to FROM ads_sb_ad_product_history WHERE profile_id = ?", args: [profileId] },
  ], "read");
  const sbSyncedAt = String(sbSyncRow.rows[0]?.synced_at || "");
  const campById = new Map();
  const legacyCampaigns = new Map();
  const validFlagCampaigns = new Set();
  for (const c of sbCamps.rows) {
    const cid = String(c.campaign_id);
    const state = String(c.state || "").toLowerCase();
    campById.set(cid, c);
    let parsed = null;
    try { parsed = JSON.parse(c.details || "{}"); } catch { /* ignore malformed details */ }
    if (state && parsed && typeof parsed.isMultiAdGroupsEnabled === "boolean") {
      validFlagCampaigns.add(cid);
      if (parsed.isMultiAdGroupsEnabled === false) legacyCampaigns.set(cid, state);
    }
  }
  const historyByAdId = new Map();
  const historyByCampaign = new Map();
  const historyAllByCampaign = new Map();
  for (const h of sbHistory.rows) {
    const adId = String(h.ad_id);
    const cid = String(h.campaign_id);
    const interval = { validFrom: String(h.valid_from || ""), validTo: String(h.valid_to || "") };
    if (!historyByAdId.has(adId)) historyByAdId.set(adId, []);
    historyByAdId.get(adId).push(interval);
    if (!historyAllByCampaign.has(cid)) historyAllByCampaign.set(cid, []);
    historyAllByCampaign.get(cid).push(interval);
    if (legacyCampaigns.has(cid)) {
      if (!historyByCampaign.has(cid)) historyByCampaign.set(cid, []);
      historyByCampaign.get(cid).push(interval);
    }
  }
  const affectedAdCampaigns = new Set();
  let adsHaveMissingMeta = false;
  for (const ad of sbAds.rows) {
    const cid = String(ad.campaign_id);
    if (cid && !validFlagCampaigns.has(cid)) adsHaveMissingMeta = true;
    if (legacyCampaigns.has(cid) && !historyByAdId.has(String(ad.ad_id))) affectedAdCampaigns.add(cid);
  }
  const reportedByDay = givenReported ? new Map(givenReported) : new Map();
  if (!givenReported) {
    for (const r of rows || []) {
      if (!reportedByDay.has(r.date)) reportedByDay.set(r.date, new Set());
      reportedByDay.get(r.date).add(String(r.campaignId));
    }
  }
  const dailyByDay = new Map();
  for (const d of sbDaily.rows) {
    if (!dailyByDay.has(d.date)) dailyByDay.set(d.date, new Set());
    dailyByDay.get(d.date).add(String(d.campaign_id));
  }
  const prodAdsDailyByDay = new Map();
  for (const p of sbProdAdsDaily.rows) {
    if (!prodAdsDailyByDay.has(p.date)) prodAdsDailyByDay.set(p.date, new Set());
    prodAdsDailyByDay.get(p.date).add(String(p.campaign_id));
  }
  const omitted = new Set();
  const missingMetaDays = new Set();
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const activeDaily = dailyByDay.get(d);
    const activeProdAds = prodAdsDailyByDay.get(d);
    let dayMissingMeta = adsHaveMissingMeta;
    if (!dayMissingMeta && activeDaily) {
      for (const cid of activeDaily) {
        if (!validFlagCampaigns.has(cid)) { dayMissingMeta = true; break; }
      }
    }
    if (!dayMissingMeta && activeProdAds) {
      for (const cid of activeProdAds) {
        if (!validFlagCampaigns.has(cid)) { dayMissingMeta = true; break; }
      }
    }
    if (!dayMissingMeta) {
      for (const [cid, intervals] of historyAllByCampaign) {
        if (!validFlagCampaigns.has(cid) && intervals.some(h => h.validFrom <= d && d <= h.validTo)) {
          dayMissingMeta = true;
          break;
        }
      }
    }
    if (dayMissingMeta) missingMetaDays.add(d);
    const reported = reportedByDay.get(d);
    for (const [cid, state] of legacyCampaigns) {
      if (reported?.has(cid)) continue;
      const inVerifiedHistory = historyByCampaign.get(cid)?.some(h => h.validFrom <= d && d <= h.validTo);
      if (activeDaily?.has(cid) || inVerifiedHistory || (state !== "archived" && affectedAdCampaigns.has(cid))) {
        omitted.add(d);
        break;
      }
    }
  }
  return { sbSyncedAt, omitted, missingMetaDays };
}

async function sbOmittedMultiAdGroupDays(db, opts) {
  return (await analyzeSbCoverage(db, opts)).omitted;
}

/**
 * One sync run: store reports requested earlier, request missing or stale windows, then wait
 * for them while `budgetMs` allows. Unfinished reports are picked up by the next run.
 */
export async function syncAds({ db, ads, profileId, timeZone = "America/Los_Angeles", products = ["SP", "SB", "SD"], budgetMs = 45_000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  await migrate(db);
  const started = now();
  const iso = () => new Date(now()).toISOString();
  const summary = { requested: 0, stored: 0, failed: 0, pending: 0, rows: 0, errors: [] };

  const pendingRequests = async () =>
    (await db.execute({ sql: "SELECT * FROM ads_report_requests WHERE profile_id = ? AND status IN ('PENDING', 'PROCESSING') ORDER BY requested_at", args: [profileId] })).rows;
  const setStatus = (id, status, error = null) =>
    db.execute({ sql: "UPDATE ads_report_requests SET status = ?, updated_at = ?, error = ? WHERE report_id = ?", args: [status, iso(), error, id] });

  const listSpProductAds = products.some(p => PRODUCT_AD_PRODUCTS.includes(p));
  const listSbProductAds = products.includes("SB_PRODUCT_ADS");
  const listSdProductAds = products.some(p => ["SD_TARGETING", "SD_PRODUCT_ADS"].includes(p));
  const deferSbCoverage = listSbProductAds && typeof ads.request === "function";

  const finalizeSbCoverage = async () => {
    const pendingRows = (await db.execute({
      sql: "SELECT date, synced_at, campaigns_json FROM ads_sb_coverage_pending WHERE profile_id = ? ORDER BY date",
      args: [profileId],
    })).rows;
    if (!pendingRows.length) return;
    const minDate = String(pendingRows[0].date);
    const maxDate = String(pendingRows[pendingRows.length - 1].date);
    const reportedByDay = new Map();
    for (const p of pendingRows) {
      let cids = [];
      try { cids = JSON.parse(String(p.campaigns_json || "[]")); } catch { /* ignore */ }
      reportedByDay.set(String(p.date), new Set(cids.map(String)));
    }
    // Evaluate listing freshness, campaign flags, and omitted legacy days from one read snapshot.
    const { sbSyncedAt, omitted: omittedDays, missingMetaDays } = await analyzeSbCoverage(db, {
      profileId,
      start: minDate,
      end: maxDate,
      reportedByDay,
    });
    if (!sbSyncedAt) return;
    const stmts = [];
    for (const p of pendingRows) {
      const d = String(p.date);
      const syncedAt = String(p.synced_at);
      const campaignsJson = String(p.campaigns_json || "[]");
      if (syncedAt > sbSyncedAt || missingMetaDays.has(d)) continue;
      const exactPendingMatch = `EXISTS (
        SELECT 1 FROM ads_sb_coverage_pending p
        WHERE p.profile_id = ? AND p.date = ? AND p.synced_at = ? AND p.campaigns_json = ?
      )`;
      if (omittedDays.has(d)) {
        stmts.push({
          sql: `DELETE FROM ads_product_ad_days
                WHERE profile_id = ? AND ad_product = 'SB' AND date = ?
                  AND synced_at <= ?
                  AND EXISTS (
                    SELECT 1 FROM ads_sb_coverage_pending p
                    WHERE p.profile_id = ads_product_ad_days.profile_id AND p.date = ads_product_ad_days.date
                      AND p.synced_at = ? AND p.campaigns_json = ?
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM ads_synced_days s
                    WHERE s.profile_id = ads_product_ad_days.profile_id AND s.ad_product = 'SB_PRODUCT_ADS'
                      AND s.date = ads_product_ad_days.date AND s.synced_at > ?
                  )`,
          args: [profileId, d, syncedAt, syncedAt, campaignsJson, syncedAt],
        });
      } else {
        stmts.push({
          sql: `INSERT INTO ads_product_ad_days (profile_id, ad_product, date, synced_at)
                SELECT ?, 'SB', ?, ?
                WHERE ${exactPendingMatch}
                  AND NOT EXISTS (
                    SELECT 1 FROM ads_synced_days s
                    WHERE s.profile_id = ? AND s.ad_product = 'SB_PRODUCT_ADS' AND s.date = ? AND s.synced_at > ?
                  )
                ON CONFLICT (profile_id, ad_product, date) DO UPDATE SET synced_at = excluded.synced_at
                WHERE ads_product_ad_days.synced_at <= excluded.synced_at
                  AND EXISTS (
                    SELECT 1 FROM ads_sb_coverage_pending p
                    WHERE p.profile_id = ads_product_ad_days.profile_id AND p.date = ads_product_ad_days.date
                      AND p.synced_at = excluded.synced_at AND p.campaigns_json = ?
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM ads_synced_days s
                    WHERE s.profile_id = ads_product_ad_days.profile_id AND s.ad_product = 'SB_PRODUCT_ADS'
                      AND s.date = ads_product_ad_days.date AND s.synced_at > excluded.synced_at
                  )`,
          args: [profileId, d, syncedAt, profileId, d, syncedAt, campaignsJson, profileId, d, syncedAt, campaignsJson],
        });
      }
      stmts.push({
        sql: "DELETE FROM ads_sb_coverage_pending WHERE profile_id = ? AND date = ? AND synced_at = ? AND campaigns_json = ?",
        args: [profileId, d, syncedAt, campaignsJson],
      });
    }
    if (stmts.length) await db.batch(stmts, "write");
  };

  async function collect() {
    for (const req of await pendingRequests()) {
      const expired = now() - Date.parse(req.requested_at) > GIVE_UP_MS;
      try {
        const report = await ads.getReport(profileId, req.report_id);
        if (report.status === "COMPLETED" && report.url) {
          const rawRows = await ads.downloadReport(report.url);
          if (req.time_unit === "SUMMARY") {
            const rows = normalizeShareSummary(req.ad_product, rawRows);
            await storeShareSummary(db, {
              profileId, product: req.ad_product, start: req.start_date, end: req.end_date,
              rows, syncedAt: iso(), pruneBefore: addDays(req.end_date, -SHARE_HISTORY_DAYS),
            });
            await setStatus(req.report_id, "STORED");
            summary.stored++;
            summary.rows += rows.length;
          } else {
            const rows = TARGETING_PRODUCTS.includes(req.ad_product) ? normalizeTargets(req.ad_product, rawRows)
              : PRODUCT_AD_PRODUCTS.includes(req.ad_product) ? normalizeProductAds(req.ad_product, rawRows)
              : PLACEMENT_PRODUCTS.includes(req.ad_product) ? normalizePlacements(req.ad_product, rawRows)
              : normalizeRows(req.ad_product, rawRows);
            const detailRows = req.search_details ? normalizeSearchDetails(req.ad_product, rawRows) : undefined;
            const productAdRows = req.ad_product === "SP" && Number(req.product_ad_details) === 1
              ? normalizeProductAds("SP", rawRows)
              : undefined;
            const syncedAt = iso();
            if (req.ad_product === "SB_PRODUCT_ADS" && !deferSbCoverage && typeof ads.request === "function") {
              await refreshCampaignMetadata(db, ads, profileId, ["SB"], syncedAt, { missingOnly: true });
            }
            const omittedDays = req.ad_product === "SB_PRODUCT_ADS" && !deferSbCoverage
              ? await sbOmittedMultiAdGroupDays(db, { profileId, start: req.start_date, end: req.end_date, rows })
              : undefined;
            await storeWindow(db, {
              profileId, product: req.ad_product, start: req.start_date, end: req.end_date,
              rows, syncedAt, detailRows, productAdRows, omittedDays,
              deferProductAdDays: req.ad_product === "SB_PRODUCT_ADS" && deferSbCoverage,
            });
            await setStatus(req.report_id, "STORED");
            summary.stored++;
            summary.rows += rows.length;
          }
        } else if (report.status === "FAILED" || expired) {
          await setStatus(req.report_id, "FAILED", report.failureReason || "Not ready after 24 hours");
          summary.failed++;
        } else {
          await setStatus(req.report_id, report.status || req.status);
        }
      } catch (err) {
        // A failed status check or download doesn't stop the other reports. The request stays
        // pending for the next run, unless it's too old to finish.
        const message = `${req.ad_product}: ${err.message}`;
        if (!summary.errors.includes(message)) summary.errors.push(message);
        if (expired) {
          await setStatus(req.report_id, "FAILED", err.message);
          summary.failed++;
        }
      }
    }
  }

  await collect();
  const metadata = typeof ads.request === "function"
    ? refreshCampaignMetadata(db, ads, profileId, products, iso()) : Promise.resolve([]);
  // Search term details and keyword insights both show keyword states.
  if (products.some(p => SEARCH_PRODUCTS.includes(p) || TARGETING_PRODUCTS.includes(p)) && typeof ads.request === "function") {
    summary.errors.push(...await refreshKeywordStates(db, ads, profileId, { now, products }));
  }
  // Product ad states (SP, SB + SD) for Product Ads and Sponsored Display targeting insights.
  let sbRefreshFailed = false;
  if ((listSpProductAds || listSbProductAds || listSdProductAds) && typeof ads.request === "function") {
    const adProductsToList = [...(listSpProductAds ? ["SP"] : []), ...(listSbProductAds ? ["SB"] : []), ...(listSdProductAds ? ["SD_TARGETING"] : [])];
    const adErrors = await refreshProductAds(db, ads, profileId, { now, products: adProductsToList, timeZone });
    sbRefreshFailed = adErrors.some(e => e.startsWith("SB product ads:"));
    summary.errors.push(...adErrors);
  }
  const ensureSbCampaignMeta = async () => {
    if (typeof ads.request !== "function") return false;
    const pendingCount = Number((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM ads_sb_coverage_pending WHERE profile_id = ?",
      args: [profileId],
    })).rows[0]?.n || 0);
    if (!pendingCount) return false;
    const sbMetaErrors = await refreshCampaignMetadata(db, ads, profileId, ["SB"], iso(), { missingOnly: true });
    summary.errors.push(...sbMetaErrors);
    return sbMetaErrors.length > 0;
  };
  const metaErrors = await metadata;
  const sbMetaFailed = await ensureSbCampaignMeta();
  if (!sbRefreshFailed && !sbMetaFailed) {
    await finalizeSbCoverage();
  }

  const lastDate = addDays(todayIn(timeZone, now()), -1);
  const pending = await pendingRequests();
  const trackSpProductAdDays = products.some(p => PRODUCT_AD_PRODUCTS.includes(p));
  for (const product of products) {
    const stored = await db.execute({ sql: SEARCH_PRODUCTS.includes(product)
      ? `SELECT s.date, s.synced_at FROM ads_synced_days s JOIN ads_search_detail_days d ON d.profile_id = s.profile_id AND d.ad_product = s.ad_product AND d.date = s.date AND d.synced_at = s.synced_at WHERE s.profile_id = ? AND s.ad_product = ?`
      : product === "SP" && trackSpProductAdDays
        ? `SELECT s.date, s.synced_at FROM ads_synced_days s JOIN ads_product_ad_days d ON d.profile_id = s.profile_id AND d.ad_product = s.ad_product AND d.date = s.date AND d.synced_at = s.synced_at WHERE s.profile_id = ? AND s.ad_product = ?`
        : "SELECT date, synced_at FROM ads_synced_days WHERE profile_id = ? AND ad_product = ?", args: [profileId, product] });
    const synced = new Map(stored.rows.map(r => [r.date, r.synced_at]));
    try {
      let accepted = false;
      for (const w of planWindows({ lastDate, synced, now: now(), historyDays: REPORTS[product].historyDays })) {
        if (pending.some(p => p.time_unit !== "SUMMARY" && p.ad_product === product && p.start_date <= w.end && p.end_date >= w.start)) continue;
        const req = await requestReport(ads, profileId, product, w, start => db.execute({
          sql: `INSERT INTO ads_report_retention (profile_id, ad_product, start_date, checked_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (profile_id, ad_product) DO UPDATE SET start_date = MAX(start_date, excluded.start_date), checked_at = excluded.checked_at`,
          args: [profileId, product, start, iso()],
        }));
        if (!req) continue;
        if (!accepted) {
          accepted = true;
          await db.execute({ sql: "DELETE FROM ads_unsupported WHERE profile_id = ? AND ad_product = ?", args: [profileId, product] });
        }
        const hasProductAdDetails = product === "SP" && REPORTS.SP.columns.includes("adId") && REPORTS.SP.columns.includes("advertisedSku") ? 1 : 0;
        await db.execute({
          sql: "INSERT OR REPLACE INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, search_details, product_ad_details, time_unit) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, 'DAILY')",
          args: [req.reportId, profileId, product, req.start, req.end, iso(), iso(), SEARCH_PRODUCTS.includes(product) ? 1 : 0, hasProductAdDetails],
        });
        summary.requested++;
      }
      if (SHARE_PRODUCTS.includes(product)) {
        const [shareStored, retentionRow, unsupportedRow] = await db.batch([
          { sql: "SELECT start_date, end_date, synced_at FROM ads_target_share_windows WHERE profile_id = ? AND ad_product = ?", args: [profileId, product] },
          { sql: "SELECT start_date FROM ads_report_retention WHERE profile_id = ? AND ad_product = ?", args: [profileId, product] },
          { sql: "SELECT 1 FROM ads_unsupported WHERE profile_id = ? AND ad_product = ?", args: [profileId, product] },
        ], "read");
        if (!unsupportedRow.rows.length) {
          const shareSynced = new Map(shareStored.rows.map(r => [`${r.start_date}|${r.end_date}`, r.synced_at]));
          const retentionStart = retentionRow.rows[0]?.start_date || "";
          for (const w of planShareWindows({ lastDate, synced: shareSynced, now: now(), retentionStart })) {
            if (pending.some(p => p.time_unit === "SUMMARY" && p.ad_product === product && p.start_date === w.start && p.end_date === w.end)) continue;
            try {
              const reportId = await ads.createReport(profileId, reportSpec(product, w, "SUMMARY"));
              await db.execute({
                sql: "INSERT OR REPLACE INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, search_details, time_unit) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, 0, 'SUMMARY')",
                args: [reportId, profileId, product, w.start, w.end, iso(), iso()],
              });
              summary.requested++;
            } catch (shareErr) {
              const retention = /retention start date \((\d{4}-\d{2}-\d{2})\)/.exec(shareErr.message);
              if (retention) {
                await db.execute({
                  sql: `INSERT INTO ads_report_retention (profile_id, ad_product, start_date, checked_at) VALUES (?, ?, ?, ?)
                        ON CONFLICT (profile_id, ad_product) DO UPDATE SET start_date = MAX(start_date, excluded.start_date), checked_at = excluded.checked_at`,
                  args: [profileId, product, retention[1], iso()],
                });
                continue;
              }
              throw shareErr;
            }
          }
        }
      }
    } catch (err) {
      // One ad product failing (say, an account with no Sponsored Brands) shouldn't stop the others.
      // Amazon refusing access (401/403) means the account doesn't have this ad type: remember it,
      // so combined totals leave it out rather than wait for it.
      if (/^Report request failed: HTTP 40[13]\b/.test(err.message)) {
        await db.execute({
          sql: "INSERT OR REPLACE INTO ads_unsupported (profile_id, ad_product, reason, checked_at) VALUES (?, ?, ?, ?)",
          args: [profileId, product, err.message, iso()],
        });
      }
      summary.errors.push(`${product}: ${err.message}`);
    }
  }

  // Once reports are collected and requested, listing Sponsored Brands ads may use up to half the
  // budget; a longer list carries on in the next run.
  if (products.includes("SB_SEARCH") && typeof ads.request === "function") {
    // refreshSbProducts records its own failure in the status row, while it holds the lease.
    try { await refreshSbProducts(db, ads, profileId, { timeZone, now, deadline: started + budgetMs / 2 }); }
    catch (err) { summary.errors.push(`SB product map: ${err.message}`); }
  }

  while ((await pendingRequests()).length && now() - started + POLL_MS < budgetMs) {
    await sleep(POLL_MS);
    await collect();
  }
  summary.errors.push(...metaErrors);
  // The refresh above starts before this run stores its reports, so a campaign seen for the
  // first time here has no name or budget yet. List those once the reports are in.
  if (typeof ads.request === "function") summary.errors.push(...await refreshCampaignMetadata(db, ads, profileId, products, iso(), { missingOnly: true }));
  const lateSbMetaFailed = await ensureSbCampaignMeta();
  if (!sbRefreshFailed && !lateSbMetaFailed) {
    await finalizeSbCoverage();
  }
  summary.pending = (await pendingRequests()).length;

  if ((products.some(p => TARGETING_PRODUCTS.includes(p)) || products.some(p => PRODUCT_AD_PRODUCTS.includes(p))) && typeof ads.request === "function") {
    const groupProducts = [...new Set([
      ...products.filter(p => TARGETING_PRODUCTS.includes(p)),
      ...(products.includes("SD_PRODUCT_ADS") ? ["SP_TARGETING", "SD_TARGETING"] : []),
      ...(products.includes("SB_PRODUCT_ADS") ? ["SP_TARGETING", "SB_TARGETING"] : []),
    ])];
    summary.errors.push(...await refreshAdGroupMetadata(db, ads, profileId, { now, products: groupProducts }));
  }

  // The search term, keyword and product ads insights show each product's title and image.
  if (products.some(p => SEARCH_PRODUCTS.includes(p) || PRODUCT_AD_PRODUCTS.includes(p) || p === "SD_TARGETING") && typeof ads.request === "function") {
    try { await refreshProducts(db, ads, profileId, iso()); }
    catch (err) { summary.errors.push(`Product details: ${err.message}`); }
  }
  return summary;
}
