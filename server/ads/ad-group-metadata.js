// Current ad-group metadata from read-only list endpoints. Keep the previous snapshot if any
// page fails. The targeting reports contain historical metrics but no group-level state or bid.
const sources = [
  { product: "SP_TARGETING", path: "/sp/adGroups/list", media: "application/vnd.spAdGroup.v3+json" },
  { product: "SB_TARGETING", path: "/sb/v4/adGroups/list", media: "application/vnd.sbadgroupresource.v4+json" },
  { product: "SD_TARGETING", path: "/sd/adGroups" },
];
const states = ["ENABLED", "PAUSED", "ARCHIVED"];
const latestSnapshot = `NOT EXISTS (
  SELECT 1 FROM ads_ad_group_metadata_sync WHERE profile_id = ? AND ad_product = ? AND synced_at > ?
)`;

export const adGroupKey = (product, campaign, group) => JSON.stringify([product, String(campaign), String(group)]);

async function listAdGroups(ads, source, profileId, signal, ids) {
  const rows = new Map(), tokens = new Set();
  let nextToken, startIndex = 0;
  do {
    const result = source.media
      ? await ads.request("POST", source.path, { profileId, signal, accept: source.media, contentType: source.media,
        body: { maxResults: 100, stateFilter: { include: states }, ...(ids ? { adGroupIdFilter: { include: ids } } : {}), ...(nextToken ? { nextToken } : {}) } })
      : await ads.request("GET", `${source.path}?${new URLSearchParams({ startIndex, count: 100, stateFilter: "enabled,paused,archived",
        ...(ids ? { adGroupIdFilter: ids.join(",") } : {}) })}`, { profileId, signal });
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const page = source.media ? result.data?.adGroups : result.data;
    if (!Array.isArray(page)) throw new Error("Invalid ad group list response");
    for (const row of page) {
      if (row.campaignId == null || row.adGroupId == null) throw new Error("Missing ad group identity");
      const state = String(row.state || "").toUpperCase();
      const bid = row.defaultBid == null || row.defaultBid === "" ? NaN : Number(row.defaultBid);
      rows.set(adGroupKey(source.product, row.campaignId, row.adGroupId), {
        name: String(row.name || ""),
        state: states.includes(state) ? state.toLowerCase() : "unknown",
        default_bid: Number.isFinite(bid) ? bid : null,
      });
    }
    startIndex += 100;
    nextToken = source.media ? result.data.nextToken : page.length === 100 ? String(startIndex) : undefined;
    if (nextToken && tokens.has(nextToken)) throw new Error("Repeated ad group pagination token");
    tokens.add(nextToken);
  } while (nextToken);
  return rows;
}

const metadataCols = "profile_id, ad_product, campaign_id, ad_group_id, name, state, default_bid, synced_at";
const metadataArgs = (profileId, key, row, stamp) => [profileId, ...JSON.parse(key), row.name, row.state, row.default_bid, stamp];

export async function refreshAdGroupMetadata(db, ads, profileId, { products, now = Date.now, timeoutMs = 5000 }) {
  const results = await Promise.all(sources.filter(source => products.includes(source.product)).map(async source => {
    try {
      const stamp = new Date(now()).toISOString();
      const rows = await listAdGroups(ads, source, profileId, AbortSignal.timeout(timeoutMs));
      const version = [profileId, source.product, stamp];
      await db.batch([
        { sql: `DELETE FROM ads_ad_group_metadata WHERE profile_id = ? AND ad_product = ? AND ${latestSnapshot} AND synced_at <= ?`,
          args: [profileId, source.product, ...version, stamp] },
        ...[...rows].map(([key, row]) => ({
          sql: `INSERT OR IGNORE INTO ads_ad_group_metadata (${metadataCols}) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${latestSnapshot}`,
          args: [...metadataArgs(profileId, key, row, stamp), ...version],
        })),
        { sql: `INSERT INTO ads_ad_group_metadata_sync VALUES (?, ?, ?) ON CONFLICT (profile_id, ad_product)
                DO UPDATE SET synced_at = MAX(synced_at, excluded.synced_at)`, args: version },
      ], "write");
      return null;
    } catch (err) {
      return `${source.product} ad groups: ${err.message}`;
    }
  }));
  return results.filter(Boolean);
}

// Backfill groups used by the report without waiting for the next scheduled sync or requesting
// the whole account. Keep each lookup bounded and retain report metrics if Amazon is unavailable.
export async function backfillAdGroupMetadata(db, ads, profileId, groups, { now = Date.now, timeoutMs = 5000 } = {}) {
  const stamp = new Date(now()).toISOString(), signal = AbortSignal.timeout(timeoutMs);
  const results = await Promise.all(sources.map(async source => {
    const keys = new Map(groups.filter(group => group.adProduct === source.product)
      .map(group => [adGroupKey(group.adProduct, group.campaignId, group.adGroupId), group.adGroupId]));
    const ids = [...new Set(keys.values())];
    for (let i = 0; i < ids.length; i += 100) {
      try {
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Ad group lookup cancelled");
        const rows = await listAdGroups(ads, source, profileId, signal, ids.slice(i, i + 100));
        const statements = [...rows].filter(([key]) => keys.has(key)).map(([key, row]) => ({
          sql: `INSERT INTO ads_ad_group_metadata (${metadataCols}) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${latestSnapshot}
                ON CONFLICT (profile_id, ad_product, campaign_id, ad_group_id)
                DO UPDATE SET name = excluded.name, state = excluded.state, default_bid = excluded.default_bid, synced_at = excluded.synced_at
                WHERE synced_at <= excluded.synced_at`,
          args: [...metadataArgs(profileId, key, row, stamp), profileId, source.product, stamp],
        }));
        if (statements.length) await db.batch(statements, "write");
      } catch (err) {
        // A failing list must not break the report or block lookup for the other ad products.
        return `${source.product} ad groups: ${err.message}`;
      }
    }
    return null;
  }));
  return results.filter(Boolean);
}
