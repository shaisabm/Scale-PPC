import { addDays, isoDate } from "../http.js";
import { normalizeProductSet, productList } from "./zero-sales.js";

const METADATA_REQUEST = "application/vnd.productmetadatarequest.v1+json";
const METADATA_RESPONSE = "application/vnd.productmetadataresponse.v1+json";
const PAGE = 300;

/**
 * Titles and image URLs for every ASIN the stored ads data mentions, from the read-only product
 * metadata lookup. Products Amazon doesn't return keep whatever was stored before.
 */
export async function refreshProducts(db, ads, profileId, at = new Date().toISOString()) {
  // History rows list an ad group's ASINs comma-separated; a group advertising several needs them all.
  const known = await db.execute({
    sql: "SELECT DISTINCT asin FROM ads_daily WHERE profile_id = ? AND asin <> '' UNION SELECT asins FROM ads_search_product_history WHERE profile_id = ? UNION SELECT asin FROM ads_sd_product_ads WHERE profile_id = ?",
    args: [profileId, profileId, profileId],
  });
  const asins = [...new Set(known.rows.flatMap(r => String(r.asin).split(",")))].sort();
  const stmts = [];
  for (let i = 0; i < asins.length; i += PAGE) {
    const { status, data } = await ads.request("POST", "/product/metadata", {
      profileId,
      body: { asins: asins.slice(i, i + PAGE), checkItemDetails: true, pageIndex: 0, pageSize: PAGE },
      contentType: METADATA_REQUEST,
      accept: METADATA_RESPONSE,
    });
    if (status !== 200) throw new Error(`Product metadata failed: HTTP ${status}`);
    for (const p of data?.ProductMetadataList || []) {
      stmts.push({
        sql: "INSERT OR REPLACE INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, ?, ?, ?, ?)",
        args: [profileId, String(p.asin), String(p.title || ""), String(p.imageUrl || ""), at],
      });
    }
  }
  if (stmts.length) await db.batch(stmts, "write");
  return stmts.length;
}

const SD_PAGE = 100;

/**
 * The product each Sponsored Display ad advertises, in every state, from the read-only product ads
 * list. A list that fails partway keeps the one stored before.
 */
export async function refreshSdProductAds(db, ads, profileId, { now = Date.now, timeoutMs = 10000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const listed = [];
  for (let startIndex = 0; ; startIndex += SD_PAGE) {
    const { status, data } = await ads.request("GET", `/sd/productAds?startIndex=${startIndex}&count=${SD_PAGE}&stateFilter=enabled,paused,archived`, { profileId, signal });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    if (!Array.isArray(data)) throw new Error("Invalid list response");
    listed.push(...data);
    if (data.length < SD_PAGE) break;
  }
  const at = new Date(now()).toISOString();
  const stmts = [{ sql: "DELETE FROM ads_sd_product_ads WHERE profile_id = ?", args: [profileId] }];
  // An ad for a landing page rather than a product has no ASIN.
  for (const ad of listed.filter(a => a.asin)) {
    if (ad.adId == null || ad.campaignId == null || ad.adGroupId == null) throw new Error("Missing ad identity");
    stmts.push({
      sql: "INSERT OR REPLACE INTO ads_sd_product_ads (profile_id, ad_id, campaign_id, ad_group_id, asin, state, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [profileId, String(ad.adId), String(ad.campaignId), String(ad.adGroupId), String(ad.asin), String(ad.state || "").toLowerCase(), at],
    });
  }
  await db.batch(stmts, "write");
  return stmts.length - 1;
}

// Amazon's product image hosts. Anything else is refused, so the image route can't be pointed
// at other servers.
const IMAGE_HOSTS = new Set(["m.media-amazon.com", "images-na.ssl-images-amazon.com", "images-eu.ssl-images-amazon.com", "images-fe.ssl-images-amazon.com"]);

// Sponsored Display reports have no ASIN history. Prefer currently enabled ads per ad group.
export const sdProductsQuery = profileId => ({
  sql: `SELECT campaign_id, ad_group_id, asin FROM ads_sd_product_ads a WHERE profile_id = ? AND (state = 'enabled' OR NOT EXISTS (
          SELECT 1 FROM ads_sd_product_ads e WHERE e.profile_id = a.profile_id AND e.campaign_id = a.campaign_id AND e.ad_group_id = a.ad_group_id AND e.state = 'enabled'))`,
  args: [profileId],
});

function addSbCampaignIntervalSets(sets, historyRows, from, to) {
  const byCampaign = new Map();
  for (const row of historyRows) {
    const start = from && String(row.valid_from) < from ? from : String(row.valid_from);
    const end = to && String(row.valid_to) > to ? to : String(row.valid_to);
    if (!isoDate(start) || !isoDate(end) || start > end) continue;
    const id = String(row.campaign_id);
    if (!byCampaign.has(id)) byCampaign.set(id, []);
    byCampaign.get(id).push({ start, end, asins: String(row.asins) });
  }
  for (const intervals of byCampaign.values()) {
    const events = new Map();
    const pushEvent = (date, entry) => {
      if (!events.has(date)) events.set(date, []);
      events.get(date).push(entry);
    };
    intervals.forEach((interval, id) => {
      pushEvent(interval.start, { id, add: true, asins: interval.asins });
      pushEvent(addDays(interval.end, 1), { id, add: false });
    });
    const active = new Map();
    for (const date of [...events.keys()].sort()) {
      for (const ev of events.get(date)) {
        if (ev.add) active.set(ev.id, ev.asins);
        else active.delete(ev.id);
      }
      if (active.size) sets.add(normalizeProductSet([...active.values()].join(",")));
    }
  }
}

/** Advertised product sets (one or more ASINs) for pickers, optionally limited to a date range. */
export async function listAdsProductCatalog(db, profileId, { from, to, dailySp = false, singleSp = false } = {}) {
  const sets = new Set();
  const dated = from && to;
  const spSql = singleSp
    ? `SELECT DISTINCT UPPER(TRIM(asin)) AS asins FROM ads_daily
       WHERE profile_id = ? AND ad_product = 'SP' AND TRIM(asin) <> ''${dated ? " AND date BETWEEN ? AND ?" : ""}`
    : `SELECT GROUP_CONCAT(DISTINCT asin) AS asins FROM ads_daily
       WHERE profile_id = ? AND ad_product = 'SP' AND asin <> ''${dated ? " AND date BETWEEN ? AND ?" : ""}
       GROUP BY ${dailySp
         ? "date, campaign_id, CASE WHEN ad_group_id = '' THEN 'asin:' || UPPER(TRIM(asin)) ELSE 'ag:' || ad_group_id END"
         : "campaign_id, ad_group_id"}`;
  const historySql = singleSp
    ? `SELECT ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to FROM ads_search_product_history
       WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND asins <> ''${dated ? " AND valid_from <= ? AND valid_to >= ?" : ""}`
    : `SELECT ad_product, campaign_id, ad_group_id, asins FROM ads_search_product_history
       WHERE profile_id = ? AND asins <> ''${dated ? " AND valid_from <= ? AND valid_to >= ?" : ""}`;
  const [history, sp, sd] = await db.batch([
    { sql: historySql, args: dated ? [profileId, to, from] : [profileId] },
    { sql: spSql, args: dated ? [profileId, from, to] : [profileId] },
    sdProductsQuery(profileId),
  ], "read");
  const addGroupedSets = (rows, column, keyOf) => {
    const groups = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row[column]);
    }
    for (const asins of groups.values()) sets.add(normalizeProductSet(asins.join(",")));
  };
  for (const row of sp.rows) sets.add(normalizeProductSet(row.asins));
  if (singleSp) {
    // Products rows aggregate SP per individual ASIN, SB per campaign+date union, and SD per campaign union.
    addSbCampaignIntervalSets(sets, history.rows, from, to);
    addGroupedSets(sd.rows, "asin", row => String(row.campaign_id));
  } else {
    // Search terms use historical sets, while keyword rows use the union for the ad group.
    for (const row of history.rows) sets.add(normalizeProductSet(row.asins));
    const byAdGroup = row => JSON.stringify([row.campaign_id, row.ad_group_id]);
    addGroupedSets(history.rows.filter(row => row.ad_product === "SB_SEARCH"), "asins", byAdGroup);
    addGroupedSets(sd.rows, "asin", byAdGroup);
  }
  const { rows: productRows } = await db.execute({ sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] });
  const products = new Map(productRows.map(r => [String(r.asin), r]));
  const hue = asin => [...asin].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
  return [...sets].filter(Boolean).sort().map(asin => {
    const list = productList(products, asin);
    const title = list.map(p => p.title).filter(Boolean).join(" + ") || asin.replaceAll(",", " + ");
    return {
      asin,
      sku: "",
      title,
      short: asin.replaceAll(",", " + "),
      products: list,
      image: list[0]?.image || null,
      hue: hue(asin),
    };
  });
}

/** A thumbnail URL for an Amazon product image, or null when the URL isn't one. */
export function imageSource(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !IMAGE_HOSTS.has(u.hostname)) return null;
  // Amazon image URLs take size codes before the extension (the lookup returns "._SS60_", 60px).
  // "._SL160_" in their place caps the longer side at 160px instead.
  u.pathname = u.pathname.replace(/^(\/images\/I\/[^./]+)(?:\.[^/]*)?(\.[a-z]+)$/i, "$1._SL160_$2");
  return u.href;
}
