import { migrate } from "../db.js";
import { addDays, isoDate, todayIn } from "../http.js";
import { HIDDEN_ASINS_SQL, toHiddenAsinSet } from "../products/hidden.js";
import { roiRevisionStmt } from "../spapi/sync.js";
import { normalizeProductSet, productList } from "./zero-sales.js";

const METADATA_REQUEST = "application/vnd.productmetadatarequest.v1+json";
const METADATA_RESPONSE = "application/vnd.productmetadataresponse.v1+json";
const SP_PRODUCT_AD_MEDIA = "application/vnd.spProductAd.v3+json";
export const SB_AD_MEDIA = "application/vnd.sbadresource.v4+json";
const PAGE = 300;
const PRODUCT_AD_STATES = new Set(["enabled", "paused", "archived"]);

export function sbAdFormat(ad) {
  if (ad?.ad_format === "video" || ad?.ad_format === "other") return ad.ad_format;
  if (Array.isArray(ad?.creative?.videoAssetIds) && ad.creative.videoAssetIds.length > 0) return "video";
  const kind = [ad?.adType, ad?.adFormat, ad?.creativeType, ad?.creative?.type].filter(Boolean).join(" ").toLowerCase();
  return kind.includes("video") ? "video" : "other";
}
const normalizeAdState = value => {
  const s = String(value || "").toLowerCase();
  return PRODUCT_AD_STATES.has(s) ? s : "unknown";
};

export const ADS_KNOWN_ASINS_SQL = `SELECT DISTINCT asin FROM ads_daily WHERE profile_id = ? AND asin <> ''
  UNION SELECT asins FROM ads_search_product_history WHERE profile_id = ?
  UNION SELECT asin FROM ads_sd_product_ads WHERE profile_id = ?
  UNION SELECT asin FROM ads_product_ads WHERE profile_id = ? AND asin <> ''
  UNION SELECT asin FROM ads_product_ads_daily WHERE profile_id = ? AND asin <> ''
  UNION SELECT asins AS asin FROM ads_sb_ad_product_history WHERE profile_id = ? AND ad_format = 'video' AND asins <> '' AND instr(asins, ',') = 0`;

export const adsKnownAsinArgs = profileId => [profileId, profileId, profileId, profileId, profileId, profileId];

const beforeCutoff = (ts, cutoff, cutoffMs) => {
  if (!cutoff) return true;
  const s = String(ts || "");
  if (!/^\d{4}-/.test(s)) return true;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return true;
  return Number.isFinite(cutoffMs) ? ms < cutoffMs : s < cutoff;
};

/**
 * Titles and image URLs for every ASIN the stored ads data mentions, from the read-only product
 * metadata lookup. Products Amazon doesn't return keep whatever was stored before. A page that
 * stores any product also moves the /Products/ROI revision on, in the same batch. With
 * `staleBefore` (an ISO time), ASINs stored or tried since then are skipped, so a pass cut off by
 * its time limit carries on where it stopped.
 */
export async function refreshProducts(db, ads, profileId, at = new Date().toISOString(), { timeoutMs = 8000, signal, missingOnly = false, missingImageOnly = false, staleBefore = "", extraAsins = [], extraOnly = false, excludeAsins = null, onSkip = null, onPageDone = null, onStored } = {}) {
  await migrate(db);
  const deadline = signal ?? AbortSignal.timeout(timeoutMs);
  // History rows list an ad group's ASINs comma-separated; a group advertising several needs them all.
  const batches = [
    ...(extraOnly ? [] : [{ sql: ADS_KNOWN_ASINS_SQL, args: adsKnownAsinArgs(profileId) }]),
    { sql: "SELECT asin, image_url, updated_at FROM ads_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT asin, attempted_at FROM ads_product_metadata_attempts WHERE profile_id = ?", args: [profileId] },
  ];
  const results = await db.batch(batches, "read");
  const known = extraOnly ? { rows: [] } : results[0];
  const existingRows = results[extraOnly ? 0 : 1];
  const attemptRows = results[extraOnly ? 1 : 2];
  const updatedByAsin = new Map(existingRows.rows.map(r => [String(r.asin), String(r.updated_at || "")]));
  const hasImageByAsin = new Set(existingRows.rows.filter(r => String(r.image_url || "").trim() !== "").map(r => String(r.asin)));
  const attemptedByAsin = new Map(attemptRows.rows.map(r => [String(r.asin), String(r.attempted_at || "")]));
  const normAsinList = list => list.map(a => String(a || "").trim().toUpperCase()).filter(Boolean);
  const extra = normAsinList(extraAsins || []);
  const callerExcluded = new Set(normAsinList([...(excludeAsins || [])]));
  const knownAsins = extraOnly ? [] : normAsinList(known.rows.flatMap(r => String(r.asin || "").split(",")));
  const allAsins = [...new Set([...knownAsins, ...extra])]
    .filter(a => !callerExcluded.has(a));
  const isIso = ts => /^\d{4}-/.test(ts);
  const byOldestStamp = stampMap => (a, b) => {
    const ta = stampMap.get(a) || "", tb = stampMap.get(b) || "";
    if (isIso(ta) !== isIso(tb)) return isIso(ta) ? 1 : -1;
    return ta.localeCompare(tb) || a.localeCompare(b);
  };
  const needsLookup = missingImageOnly ? a => !hasImageByAsin.has(a) : a => !updatedByAsin.has(a);
  const unattemptedMissing = allAsins.filter(a => needsLookup(a) && !attemptedByAsin.has(a)).sort();
  const attemptedMissing = allAsins.filter(a => needsLookup(a) && attemptedByAsin.has(a)).sort(byOldestStamp(attemptedByAsin));
  const atMs = Date.parse(at);
  const retryCutoff = Number.isFinite(atMs) ? new Date(atMs - 15 * 60_000).toISOString() : "";
  const eligibleAttemptedMissing = (missingOnly || missingImageOnly) && retryCutoff
    ? attemptedMissing.filter(a => {
      const ts = attemptedByAsin.get(a) || "";
      return !isIso(ts) || ts <= retryCutoff;
    })
    : attemptedMissing;
  const existing = allAsins.filter(a => !needsLookup(a)).sort(byOldestStamp(updatedByAsin));
  const staleMs = staleBefore && /^\d{4}-/.test(staleBefore) ? Date.parse(staleBefore) : NaN;
  const notThisPass = stampMap => a => beforeCutoff(stampMap.get(a), staleBefore, staleMs);
  // Prioritize unattempted ASINs, then oldest omitted attempts, then oldest refreshed ASINs so retries always advance.
  const asins = (missingOnly || missingImageOnly)
    ? [...unattemptedMissing, ...eligibleAttemptedMissing]
    : [
      ...unattemptedMissing,
      ...attemptedMissing.filter(notThisPass(attemptedByAsin)),
      ...existing.filter(a => notThisPass(updatedByAsin)(a) && notThisPass(attemptedByAsin)(a)),
    ];
  let updated = 0;
  let liveHidden = new Set();
  for (let idx = 0; idx < asins.length;) {
    deadline.throwIfAborted();
    if (excludeAsins != null) {
      liveHidden = toHiddenAsinSet((await db.execute({ sql: HIDDEN_ASINS_SQL, args: [profileId] })).rows);
    }
    const pageAsins = [];
    while (idx < asins.length && pageAsins.length < PAGE) {
      const candidate = asins[idx++];
      if (callerExcluded.has(candidate) || liveHidden.has(candidate)) {
        if (liveHidden.has(candidate)) onSkip?.(candidate);
        continue;
      }
      pageAsins.push(candidate);
    }
    if (!pageAsins.length) break;
    const { status, data } = await ads.request("POST", "/product/metadata", {
      profileId,
      signal: deadline,
      body: { asins: pageAsins, checkItemDetails: true, pageIndex: 0, pageSize: PAGE },
      contentType: METADATA_REQUEST,
      accept: METADATA_RESPONSE,
    });
    if (status !== 200) throw new Error(`Product metadata failed: HTTP ${status}`);
    const returned = new Set();
    const pageStmts = [];
    for (const p of data?.ProductMetadataList || []) {
      const asin = String(p.asin);
      const imageUrl = String(p.imageUrl || "").trim();
      returned.add(asin);
      pageStmts.push({
        sql: `INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET
                title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE ads_products.title END,
                image_url = CASE WHEN excluded.image_url <> '' THEN excluded.image_url ELSE ads_products.image_url END,
                updated_at = excluded.updated_at
              WHERE ${isOlderSnapshot("ads_products.updated_at", "excluded.updated_at")}`,
        args: [profileId, asin, String(p.title || ""), imageUrl, at],
      });
      if (imageUrl !== "") {
        // Runs after the upsert above: an image that lost to a newer stored row must not clear that
        // newer lookup's cooldown.
        pageStmts.push({
          sql: `DELETE FROM ads_product_metadata_attempts
                WHERE profile_id = ? AND asin = ?
                  AND ${isOlderSnapshot("attempted_at", "?")}
                  AND EXISTS (SELECT 1 FROM ads_products p WHERE p.profile_id = ? AND p.asin = ? AND p.image_url <> '')`,
          args: [profileId, asin, at, profileId, asin],
        });
      } else if (missingImageOnly) {
        pageStmts.push({
          sql: `INSERT INTO ads_product_metadata_attempts (profile_id, asin, attempted_at) VALUES (?, ?, ?)
                ON CONFLICT (profile_id, asin) DO UPDATE SET attempted_at = excluded.attempted_at
                WHERE ${isOlderSnapshot("ads_product_metadata_attempts.attempted_at", "excluded.attempted_at")}`,
          args: [profileId, asin, at],
        });
      }
    }
    const returnedCount = returned.size;
    for (const asin of pageAsins) {
      if (returned.has(asin)) continue;
      pageStmts.push({
        sql: `INSERT INTO ads_product_metadata_attempts (profile_id, asin, attempted_at) VALUES (?, ?, ?)
              ON CONFLICT (profile_id, asin) DO UPDATE SET attempted_at = excluded.attempted_at
              WHERE ${isOlderSnapshot("ads_product_metadata_attempts.attempted_at", "excluded.attempted_at")}`,
        args: [profileId, asin, at],
      });
    }
    // A page where Amazon returned nothing only records attempts, which the ROI list doesn't read.
    if (returnedCount) pageStmts.push(roiRevisionStmt(profileId, at));
    if (pageStmts.length) await db.batch(pageStmts, "write");
    onPageDone?.(pageAsins);
    updated += returnedCount;
    // Reported per committed page, so a caller still learns about earlier pages when a later one fails.
    if (returnedCount) onStored?.(returnedCount);
  }
  return updated;
}

const SD_PAGE = 100;
const SP_PAGE = 100;
const SB_PAGE = 100;

const isOlderSnapshot = (col, bound) => `(${col} NOT GLOB '[0-9][0-9][0-9][0-9]-*' OR ${col} <= ${bound})`;
const noNewerConfirmedOp = (profileExpr, productExpr, idExpr, boundExpr) => `NOT EXISTS (
  SELECT 1 FROM ads_product_ad_state_seq q
  WHERE q.profile_id = ${profileExpr} AND q.ad_product = ${productExpr} AND q.ad_id = ${idExpr}
    AND q.synced_at GLOB '[0-9][0-9][0-9][0-9]-*'
    AND (q.synced_at > ${boundExpr} OR (q.synced_at = ${boundExpr} AND q.state_seq > 0))
)`;
const latestProductAdSnapshot = `(
  NOT EXISTS (
    SELECT 1 FROM ads_product_ad_sync s
    WHERE s.profile_id = ? AND s.ad_product = ?
      AND s.synced_at GLOB '[0-9][0-9][0-9][0-9]-*' AND s.synced_at > ?
  ) AND NOT EXISTS (
    SELECT 1 FROM ads_product_ad_sync_gen g
    WHERE g.profile_id = ? AND g.ad_product = ?
      AND g.active_gen > 0
      AND ((g.synced_at GLOB '[0-9][0-9][0-9][0-9]-*' AND g.synced_at > ?)
        OR (g.synced_at = ? AND g.active_gen > ?))
  )
)`;
const latestSnapshotArgs = (profileId, adProduct, startedAt, syncGen) =>
  [profileId, adProduct, startedAt, profileId, adProduct, startedAt, startedAt, syncGen];

const allocateSyncGen = async (db, profileId, adProduct) => {
  const res = await db.execute({
    sql: `INSERT INTO ads_product_ad_sync_gen (profile_id, ad_product, next_gen, active_gen, synced_at)
          VALUES (?, ?, 1, 0, '')
          ON CONFLICT (profile_id, ad_product) DO UPDATE SET next_gen = next_gen + 1
          RETURNING next_gen`,
    args: [profileId, adProduct],
  });
  return Number(res.rows[0].next_gen);
};

const productAdUpsert = (profileId, adProduct, ad, at, syncGen, extraGuard = "", extraArgs = []) => ({
  sql: `INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${latestProductAdSnapshot}${extraGuard ? ` AND ${extraGuard}` : ""}
        ON CONFLICT (profile_id, ad_product, ad_id) DO UPDATE SET
          campaign_id = excluded.campaign_id, ad_group_id = excluded.ad_group_id,
          asin = excluded.asin, sku = excluded.sku, state = excluded.state, synced_at = excluded.synced_at
        WHERE ${isOlderSnapshot("ads_product_ads.synced_at", "excluded.synced_at")}
          AND ${noNewerConfirmedOp("ads_product_ads.profile_id", "ads_product_ads.ad_product", "ads_product_ads.ad_id", "excluded.synced_at")}`,
  args: [
    profileId, adProduct, String(ad.adId), String(ad.campaignId), String(ad.adGroupId),
    String(ad.asin), String(ad.sku || ""), normalizeAdState(ad.state), at,
    ...latestSnapshotArgs(profileId, adProduct, at, syncGen), ...extraArgs,
  ],
});

const productAdSyncStamp = (profileId, adProduct, at, syncGen, extraGuard = "", extraArgs = []) => ({
  sql: `INSERT INTO ads_product_ad_sync (profile_id, ad_product, synced_at)
        SELECT ?, ?, ? WHERE ${latestProductAdSnapshot}${extraGuard ? ` AND ${extraGuard}` : ""}
        ON CONFLICT (profile_id, ad_product) DO UPDATE SET synced_at = excluded.synced_at
        WHERE ${isOlderSnapshot("ads_product_ad_sync.synced_at", "excluded.synced_at")}`,
  args: [profileId, adProduct, at, ...latestSnapshotArgs(profileId, adProduct, at, syncGen), ...extraArgs],
});

const productAdSyncGenCommit = (profileId, adProduct, at, syncGen, extraGuard = "", extraArgs = []) => ({
  sql: `INSERT INTO ads_product_ad_sync_gen (profile_id, ad_product, next_gen, active_gen, synced_at)
        SELECT ?, ?, ?, ?, ? WHERE ${latestProductAdSnapshot}${extraGuard ? ` AND ${extraGuard}` : ""}
        ON CONFLICT (profile_id, ad_product) DO UPDATE SET
          active_gen = excluded.active_gen, synced_at = excluded.synced_at
        WHERE (ads_product_ad_sync_gen.synced_at NOT GLOB '[0-9][0-9][0-9][0-9]-*'
          OR ads_product_ad_sync_gen.synced_at < excluded.synced_at
          OR (ads_product_ad_sync_gen.synced_at = excluded.synced_at AND ads_product_ad_sync_gen.active_gen <= excluded.active_gen))`,
  args: [profileId, adProduct, syncGen, syncGen, at, ...latestSnapshotArgs(profileId, adProduct, at, syncGen), ...extraArgs],
});

const replaceProductAdsStatements = (profileId, adProduct, valid, startedAt, syncGen, extraGuard = "", extraArgs = []) => [
  {
    sql: `DELETE FROM ads_product_ads WHERE profile_id = ? AND ad_product = ?
          AND ${isOlderSnapshot("synced_at", "?")}
          AND ${noNewerConfirmedOp("ads_product_ads.profile_id", "ads_product_ads.ad_product", "ads_product_ads.ad_id", "?")}
          AND ${latestProductAdSnapshot}${extraGuard ? ` AND ${extraGuard}` : ""}`,
    args: [profileId, adProduct, startedAt, startedAt, startedAt, ...latestSnapshotArgs(profileId, adProduct, startedAt, syncGen), ...extraArgs],
  },
  ...valid.map(ad => productAdUpsert(profileId, adProduct, { ...ad, asin: ad.asin || "" }, startedAt, syncGen, extraGuard, extraArgs)),
  productAdSyncStamp(profileId, adProduct, startedAt, syncGen, extraGuard, extraArgs),
  productAdSyncGenCommit(profileId, adProduct, startedAt, syncGen, extraGuard, extraArgs),
];

const recordListedIds = (listed, listedAdIds) => {
  if (!listedAdIds) return;
  for (const ad of listed) {
    if (ad?.adId != null) listedAdIds.add(String(ad.adId));
  }
};

async function commitProductAdSnapshot(db, stmts, listed, { listedAdIds, snapshot, syncGen } = {}) {
  const results = await db.batch(stmts, "write");
  const applied = Number(results?.[results.length - 1]?.rowsAffected ?? 0) > 0;
  if (snapshot) {
    snapshot.applied = applied;
    if (applied && syncGen != null) snapshot.syncGen = syncGen;
  }
  if (applied) recordListedIds(listed, listedAdIds);
  return applied;
}

/**
 * The product each Sponsored Display ad advertises, in every state, from the read-only product ads
 * list. A list that fails partway keeps the one stored before.
 */
export async function refreshSdProductAds(db, ads, profileId, { now = Date.now, timeoutMs = 10000, listedAdIds, snapshot } = {}) {
  const startedAt = new Date(now()).toISOString();
  const syncGen = await allocateSyncGen(db, profileId, "SD");
  const signal = AbortSignal.timeout(timeoutMs);
  const listed = [];
  for (let startIndex = 0; ; startIndex += SD_PAGE) {
    const { status, data } = await ads.request("GET", `/sd/productAds?startIndex=${startIndex}&count=${SD_PAGE}&stateFilter=enabled,paused,archived`, { profileId, signal });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    if (!Array.isArray(data)) throw new Error("Invalid list response");
    listed.push(...data);
    if (data.length < SD_PAGE) break;
  }
  // An ad for a landing page rather than a product has no ASIN.
  const valid = listed.filter(a => a.asin);
  for (const ad of valid) {
    if (ad.adId == null || ad.campaignId == null || ad.adGroupId == null) throw new Error("Missing ad identity");
  }
  const stmts = [
    {
      sql: `DELETE FROM ads_sd_product_ads WHERE profile_id = ?
            AND ${isOlderSnapshot("synced_at", "?")}
            AND ${noNewerConfirmedOp("ads_sd_product_ads.profile_id", "'SD'", "ads_sd_product_ads.ad_id", "?")}
            AND ${latestProductAdSnapshot}`,
      args: [profileId, startedAt, startedAt, startedAt, ...latestSnapshotArgs(profileId, "SD", startedAt, syncGen)],
    },
    ...valid.map(ad => ({
      sql: `INSERT INTO ads_sd_product_ads (profile_id, ad_id, campaign_id, ad_group_id, asin, state, synced_at)
            SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${latestProductAdSnapshot}
            ON CONFLICT (profile_id, ad_id) DO UPDATE SET
              campaign_id = excluded.campaign_id, ad_group_id = excluded.ad_group_id,
              asin = excluded.asin, state = excluded.state, synced_at = excluded.synced_at
            WHERE ${isOlderSnapshot("ads_sd_product_ads.synced_at", "excluded.synced_at")}
              AND ${noNewerConfirmedOp("ads_sd_product_ads.profile_id", "'SD'", "ads_sd_product_ads.ad_id", "excluded.synced_at")}`,
      args: [
        profileId, String(ad.adId), String(ad.campaignId), String(ad.adGroupId), String(ad.asin), normalizeAdState(ad.state), startedAt,
        ...latestSnapshotArgs(profileId, "SD", startedAt, syncGen),
      ],
    })),
    ...replaceProductAdsStatements(profileId, "SD", valid, startedAt, syncGen),
  ];
  await commitProductAdSnapshot(db, stmts, listed, { listedAdIds, snapshot, syncGen });
  return valid.length;
}

/**
 * Current Sponsored Products product ads in every state, from the read-only product ads list.
 * Keeps the previous snapshot if any page fails.
 */
export async function refreshSpProductAds(db, ads, profileId, { now = Date.now, timeoutMs = 10000, listedAdIds, snapshot } = {}) {
  const startedAt = new Date(now()).toISOString();
  const syncGen = await allocateSyncGen(db, profileId, "SP");
  const signal = AbortSignal.timeout(timeoutMs);
  const listed = [], seen = new Set();
  let nextToken;
  do {
    const { status, data } = await ads.request("POST", "/sp/productAds/list", {
      profileId,
      signal,
      accept: SP_PRODUCT_AD_MEDIA,
      contentType: SP_PRODUCT_AD_MEDIA,
      body: { maxResults: SP_PAGE, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] }, ...(nextToken ? { nextToken } : {}) },
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    const page = data?.productAds;
    if (!Array.isArray(page)) throw new Error("Invalid list response");
    listed.push(...page);
    nextToken = data.nextToken || null;
    if (nextToken && seen.has(nextToken)) throw new Error("Repeated pagination token");
    seen.add(nextToken);
  } while (nextToken);
  const valid = listed.filter(a => a.asin || a.sku);
  for (const ad of valid) {
    if (ad.adId == null || ad.campaignId == null || ad.adGroupId == null) throw new Error("Missing ad identity");
  }
  await commitProductAdSnapshot(db, replaceProductAdsStatements(profileId, "SP", valid, startedAt, syncGen), listed, { listedAdIds, snapshot, syncGen });
  return valid.length;
}

/**
 * Current single-ASIN Sponsored Brands Video ads in every state, from /sb/v4/ads/list.
 * Non-video and multi-ASIN SB ads are omitted because they cannot be attributed to one product.
 */
export async function refreshSbProductAds(db, ads, profileId, { now = Date.now, timeoutMs = 10000, timeZone = "America/Los_Angeles", listedAdIds, snapshot } = {}) {
  const startedAt = new Date(now()).toISOString();
  const syncGen = await allocateSyncGen(db, profileId, "SB");
  const signal = AbortSignal.timeout(timeoutMs);
  const listed = [], seen = new Set();
  let nextToken;
  do {
    const { status, data } = await ads.request("POST", "/sb/v4/ads/list", {
      profileId,
      signal,
      accept: SB_AD_MEDIA,
      contentType: SB_AD_MEDIA,
      body: { maxResults: SB_PAGE, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] }, ...(nextToken ? { nextToken } : {}) },
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    const page = data?.ads;
    if (!Array.isArray(page)) throw new Error("Invalid list response");
    listed.push(...page);
    nextToken = data.nextToken || null;
    if (nextToken && seen.has(nextToken)) throw new Error("Repeated pagination token");
    seen.add(nextToken);
  } while (nextToken);
  const valid = [];
  for (const ad of listed) {
    if (ad.adId == null || ad.campaignId == null || ad.adGroupId == null) throw new Error("Missing ad identity");
    if (sbAdFormat(ad) !== "video") continue;
    const asins = [...new Set((Array.isArray(ad.creative?.asins) ? ad.creative.asins : []).map(a => String(a).trim()).filter(Boolean))];
    if (asins.length !== 1) continue;
    valid.push({ ...ad, asin: asins[0], sku: "" });
  }
  const startedMs = Date.parse(startedAt), dayOf = ms => todayIn(timeZone, ms);
  const startedDay = dayOf(startedMs);
  const through = addDays(startedDay, -1);
  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const sbHistoryUnchanged = `(
    (SELECT COUNT(*) FROM ads_sb_ad_product_history WHERE profile_id = ?) = ?
    AND COALESCE((
      SELECT GROUP_CONCAT(val, char(10)) FROM (
        SELECT ad_id || '|' || ad_format || '|' || asins || '|' || valid_from || '|' || valid_to || '|' || observed_at AS val
        FROM ads_sb_ad_product_history
        WHERE profile_id = ?
        ORDER BY ad_id, valid_from
        LIMIT -1
      )
    ), '') = ?
  )`;
  // The history check runs once, in the batch's first statement, which makes this refresh's
  // generation the active one. Every later statement checks for that claim instead: the history
  // writes in the same batch change the history, so re-checking it there would fail.
  const claimed = `EXISTS (
    SELECT 1 FROM ads_product_ad_sync_gen
    WHERE profile_id = ? AND ad_product = 'SB' AND active_gen = ? AND synced_at = ?
  )`;
  const claimedArgs = [profileId, syncGen, startedAt];
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const [existingHistory, existingObservations] = await db.batch([
      {
        sql: "SELECT ad_id, ad_format, asins, valid_from, valid_to, observed_at FROM ads_sb_ad_product_history WHERE profile_id = ? ORDER BY valid_to",
        args: [profileId],
      },
      {
        sql: "SELECT ad_id, ad_format, asins, existed_from, existed_to, creative_since FROM ads_sb_ad_observation WHERE profile_id = ?",
        args: [profileId],
      },
    ], "read");
    const historyDigest = [...existingHistory.rows]
      .sort((a, b) => cmpStr(String(a.ad_id), String(b.ad_id)) || cmpStr(String(a.valid_from), String(b.valid_from)))
      .map(r => `${r.ad_id}|${r.ad_format}|${r.asins}|${r.valid_from}|${r.valid_to}|${r.observed_at}`)
      .join("\n");
    const historyGuardArgs = [profileId, existingHistory.rows.length, profileId, historyDigest];
    const latestHistory = new Map(existingHistory.rows.map(r => [String(r.ad_id), r]));
    const prevObservations = new Map(existingObservations.rows.map(r => [String(r.ad_id), r]));
    const historyStmts = [];
    for (const ad of listed) {
      const adId = String(ad.adId);
      const campaignId = String(ad.campaignId);
      const format = sbAdFormat(ad);
      const asins = [...new Set((Array.isArray(ad.creative?.asins) ? ad.creative.asins : []).map(a => String(a).trim()).filter(Boolean))].sort().join(",");
      const adState = String(ad.state || "").toLowerCase();
      const prev = latestHistory.get(adId);
      const prevObs = prevObservations.get(adId);
      const rawCreated = ad.extendedData?.creationDate, rawUpdated = ad.extendedData?.lastUpdateDate;
      const hasDates = rawCreated != null && rawUpdated != null && Number.isFinite(Number(rawCreated)) && Number.isFinite(Number(rawUpdated));
      const createdMs = hasDates ? Number(rawCreated) : startedMs;
      const updatedMs = hasDates ? Number(rawUpdated) : startedMs;
      const createdDay = dayOf(createdMs);
      const changedOn = dayOf(updatedMs);
      const obsFrom = hasDates ? createdDay : (prevObs ? String(prevObs.existed_from || startedDay) : startedDay);
      const rawObsTo = adState === "archived"
        ? (hasDates ? changedOn : String(prevObs?.existed_to || obsFrom))
        : startedDay;
      const obsTo = rawObsTo < obsFrom ? obsFrom : rawObsTo;
      const sameCreativeObs = Boolean(prevObs && String(prevObs.ad_format || "") === format && String(prevObs.asins || "") === asins);
      const undatedStart = sameCreativeObs && prevObs.creative_since ? String(prevObs.creative_since) : startedDay;
      let start = !hasDates ? undatedStart : changedOn === createdDay ? changedOn : addDays(changedOn, 1);
      historyStmts.push({
        sql: `INSERT INTO ads_sb_ad_observation (profile_id, ad_id, campaign_id, ad_format, asins, existed_from, existed_to, creative_since, synced_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${latestProductAdSnapshot} AND ${claimed}
              ON CONFLICT (profile_id, ad_id) DO UPDATE SET
                campaign_id = excluded.campaign_id,
                ad_format = excluded.ad_format,
                asins = excluded.asins,
                existed_from = MIN(ads_sb_ad_observation.existed_from, excluded.existed_from),
                existed_to = MAX(ads_sb_ad_observation.existed_to, excluded.existed_to),
                creative_since = CASE
                  WHEN ads_sb_ad_observation.ad_format = excluded.ad_format AND ads_sb_ad_observation.asins = excluded.asins
                  THEN MIN(ads_sb_ad_observation.creative_since, excluded.creative_since)
                  ELSE excluded.creative_since
                END,
                synced_at = excluded.synced_at
              WHERE ${isOlderSnapshot("ads_sb_ad_observation.synced_at", "excluded.synced_at")}`,
        args: [profileId, adId, campaignId, format, asins, obsFrom, obsTo, start, startedAt, ...latestSnapshotArgs(profileId, "SB", startedAt, syncGen), ...claimedArgs],
      });
      if (prev && prev.asins === asins && prev.ad_format === format && updatedMs < Date.parse(prev.observed_at)) {
        if (prev.valid_to <= through) {
          historyStmts.push({
            sql: `UPDATE ads_sb_ad_product_history SET valid_to = ?, observed_at = ?
                  WHERE profile_id = ? AND ad_id = ? AND valid_from = ? AND ${latestProductAdSnapshot} AND ${claimed}`,
            args: [through, startedAt, profileId, adId, prev.valid_from, ...latestSnapshotArgs(profileId, "SB", startedAt, syncGen), ...claimedArgs],
          });
        }
        continue;
      }
      if (prev && start <= prev.valid_to) start = addDays(prev.valid_to, 1);
      if (start > through) continue;
      historyStmts.push({
        sql: `INSERT OR REPLACE INTO ads_sb_ad_product_history (profile_id, ad_id, campaign_id, ad_group_id, ad_format, asins, valid_from, valid_to, observed_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${latestProductAdSnapshot} AND ${claimed}`,
        args: [profileId, adId, campaignId, String(ad.adGroupId), format, asins, start, through, startedAt, ...latestSnapshotArgs(profileId, "SB", startedAt, syncGen), ...claimedArgs],
      });
    }
    const applied = await commitProductAdSnapshot(
      db,
      [
        productAdSyncGenCommit(profileId, "SB", startedAt, syncGen, sbHistoryUnchanged, historyGuardArgs),
        ...historyStmts,
        ...replaceProductAdsStatements(profileId, "SB", valid, startedAt, syncGen, claimed, claimedArgs),
      ],
      listed,
      { listedAdIds, snapshot, syncGen },
    );
    if (applied) break;
    const stillLatest = await db.execute({
      sql: `SELECT 1 AS ok WHERE ${latestProductAdSnapshot}`,
      args: latestSnapshotArgs(profileId, "SB", startedAt, syncGen),
    });
    if (!stillLatest.rows.length) break;
  }
  return valid.length;
}

/** Refreshes product ad entity lists (SP, SB, and SD), returning any non-fatal errors. */
export async function refreshProductAds(db, ads, profileId, { now = Date.now, timeoutMs = 10000, deadline = null, products, timeZone = "America/Los_Angeles" } = {}) {
  const errors = [];
  const stepBudget = label => {
    if (deadline == null) return timeoutMs;
    const rem = deadline - now();
    if (rem <= 0) {
      errors.push(`${label}: Timed out`);
      return 0;
    }
    return Math.max(1, Math.min(timeoutMs, rem));
  };
  if (!products || products.includes("SP")) {
    const budget = stepBudget("SP product ads");
    if (budget > 0) {
      try { await refreshSpProductAds(db, ads, profileId, { now, timeoutMs: budget }); }
      catch (err) { errors.push(`SP product ads: ${err.message}`); }
    }
  }
  if (!products || products.some(p => ["SB", "SB_PRODUCT_ADS"].includes(p))) {
    const budget = stepBudget("SB product ads");
    if (budget > 0) {
      try { await refreshSbProductAds(db, ads, profileId, { now, timeoutMs: budget, timeZone }); }
      catch (err) { errors.push(`SB product ads: ${err.message}`); }
    }
  }
  if (!products || products.some(p => ["SD", "SD_TARGETING", "SD_PRODUCT_ADS"].includes(p))) {
    const budget = stepBudget("SD product ads");
    if (budget > 0) {
      try { await refreshSdProductAds(db, ads, profileId, { now, timeoutMs: budget }); }
      catch (err) { errors.push(`SD product ads: ${err.message}`); }
    }
  }
  return errors;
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
export async function listAdsProductCatalog(db, profileId, { from, to, individual = false, dailySp = false, singleSp = false, searchTerms = false } = {}) {
  const sets = new Set();
  const dated = from && to;
  const skus = new Map();
  const addSku = (rawAsin, rawSku = "") => {
    const sku = String(rawSku || "").trim();
    if (!sku) return;
    for (const part of String(rawAsin || "").split(",")) {
      const asin = normalizeProductSet(part);
      if (!asin) continue;
      if (!skus.has(asin)) skus.set(asin, new Set());
      skus.get(asin).add(sku);
    }
  };
  const skuQueries = [
    {
      sql: `SELECT DISTINCT asin, sku FROM ads_product_ads_daily
            WHERE profile_id = ? AND asin <> ''${dated ? " AND date BETWEEN ? AND ?" : ""}`,
      args: dated ? [profileId, from, to] : [profileId],
    },
    {
      sql: "SELECT DISTINCT asin, sku FROM ads_product_ads WHERE profile_id = ? AND asin <> '' AND state IN ('enabled', 'paused')",
      args: [profileId],
    },
  ];
  if (individual) {
    const [dailyAds, entityAds, sbHistAds, sdAds] = await db.batch([
      ...skuQueries,
      {
        sql: `SELECT DISTINCT asins AS asin FROM ads_sb_ad_product_history
              WHERE profile_id = ? AND ad_format = 'video' AND asins <> '' AND instr(asins, ',') = 0${dated ? " AND valid_to >= ? AND valid_from <= ?" : ""}`,
        args: dated ? [profileId, from, to] : [profileId],
      },
      {
        sql: "SELECT DISTINCT asin FROM ads_sd_product_ads WHERE profile_id = ? AND asin <> '' AND state IN ('enabled', 'paused')",
        args: [profileId],
      },
    ], "read");
    const addSingle = (rawAsin, rawSku = "") => {
      for (const part of String(rawAsin || "").split(",")) {
        const asin = normalizeProductSet(part);
        if (!asin) continue;
        sets.add(asin);
        addSku(asin, rawSku);
      }
    };
    for (const row of dailyAds.rows) addSingle(row.asin, row.sku);
    for (const row of entityAds.rows) addSingle(row.asin, row.sku);
    for (const row of sbHistAds.rows) addSingle(row.asin);
    for (const row of sdAds.rows) addSingle(row.asin);
  } else {
    const spGroupBy = dailySp
      ? "date, campaign_id, CASE WHEN ad_group_id = '' THEN 'asin:' || UPPER(TRIM(asin)) ELSE 'ag:' || ad_group_id END"
      : searchTerms
        ? "date, campaign_id, ad_group_id"
        : "campaign_id, ad_group_id";
    const spSql = singleSp
      ? `SELECT DISTINCT UPPER(TRIM(asin)) AS asins FROM ads_daily
         WHERE profile_id = ? AND ad_product = 'SP' AND TRIM(asin) <> ''${dated ? " AND date BETWEEN ? AND ?" : ""}`
      : `SELECT GROUP_CONCAT(DISTINCT asin) AS asins FROM ads_daily
         WHERE profile_id = ? AND ad_product = 'SP' AND asin <> ''${dated ? " AND date BETWEEN ? AND ?" : ""}
         GROUP BY ${spGroupBy}`;
    const historySql = singleSp || searchTerms
      ? `SELECT ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to FROM ads_search_product_history
         WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND asins <> ''${dated ? " AND valid_from <= ? AND valid_to >= ?" : ""}`
      : `SELECT ad_product, campaign_id, ad_group_id, asins FROM ads_search_product_history
         WHERE profile_id = ? AND asins <> ''${dated ? " AND valid_from <= ? AND valid_to >= ?" : ""}`;
    const results = await db.batch([
      { sql: historySql, args: dated ? [profileId, to, from] : [profileId] },
      { sql: spSql, args: dated ? [profileId, from, to] : [profileId] },
      ...(searchTerms ? [
        ...skuQueries,
        { sql: "SELECT asin, sku FROM sp_products WHERE profile_id = ? AND asin <> '' AND TRIM(sku) <> ''", args: [profileId] },
      ] : [sdProductsQuery(profileId)]),
    ], "read");
    const [history, sp] = results;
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
      addGroupedSets(results[2].rows, "asin", row => String(row.campaign_id));
    } else if (searchTerms) {
      for (const row of history.rows) sets.add(normalizeProductSet(row.asins));
      for (const row of results[2].rows) addSku(row.asin, row.sku);
      for (const row of results[3].rows) addSku(row.asin, row.sku);
      const adSkus = new Set(skus.keys());
      for (const row of results[4].rows) {
        const asin = normalizeProductSet(row.asin);
        if (asin && !adSkus.has(asin)) addSku(asin, row.sku);
      }
    } else {
      // Search terms use historical sets, while keyword rows use the union for the ad group.
      for (const row of history.rows) sets.add(normalizeProductSet(row.asins));
      const byAdGroup = row => JSON.stringify([row.campaign_id, row.ad_group_id]);
      addGroupedSets(history.rows.filter(row => row.ad_product === "SB_SEARCH"), "asins", byAdGroup);
      addGroupedSets(results[2].rows, "asin", byAdGroup);
    }
  }
  const { rows: productRows } = await db.execute({ sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] });
  const products = new Map(productRows.map(r => [String(r.asin), r]));
  const hue = asin => [...asin].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
  return [...sets].filter(Boolean).sort().map(asin => {
    const list = productList(products, asin);
    const title = list.map(p => p.title).filter(Boolean).join(" + ") || asin.replaceAll(",", " + ");
    const skuList = (individual || searchTerms) && skus.has(asin) ? [...skus.get(asin)].sort() : [];
    return {
      asin,
      sku: skuList.join(", "),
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

/**
 * Selects the first valid Amazon thumbnail URL across prioritized Ads candidates then SP candidates,
 * ensuring an invalid URL earlier in the list never discards a valid fallback.
 */
export function pickProductImage(adsUrls = [], spUrls = []) {
  for (const raw of [...adsUrls, ...spUrls]) {
    const valid = imageSource(raw);
    if (valid) return valid;
  }
  return null;
}
