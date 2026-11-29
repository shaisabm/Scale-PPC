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

export async function refreshAdGroupMetadata(db, ads, profileId, { products, now = Date.now, timeoutMs = 5000 }) {
  const results = await Promise.all(sources.filter(source => products.includes(source.product)).map(async source => {
    try {
      const stamp = new Date(now()).toISOString(), signal = AbortSignal.timeout(timeoutMs);
      const rows = new Map(), tokens = new Set();
      let nextToken, startIndex = 0;
      do {
        const result = source.media
          ? await ads.request("POST", source.path, { profileId, signal, accept: source.media, contentType: source.media,
            body: { maxResults: 100, stateFilter: { include: states }, ...(nextToken ? { nextToken } : {}) } })
          : await ads.request("GET", `${source.path}?startIndex=${startIndex}&count=100&stateFilter=enabled,paused,archived`, { profileId, signal });
        if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
        const page = source.media ? result.data?.adGroups : result.data;
        if (!Array.isArray(page)) throw new Error("Invalid ad group list response");
        for (const row of page) {
          if (row.campaignId == null || row.adGroupId == null) throw new Error("Missing ad group identity");
          const key = adGroupKey(source.product, row.campaignId, row.adGroupId);
          const state = String(row.state || "").toUpperCase();
          const bid = row.defaultBid == null || row.defaultBid === "" ? NaN : Number(row.defaultBid);
          rows.set(key, [profileId, source.product, String(row.campaignId), String(row.adGroupId),
            states.includes(state) ? state.toLowerCase() : "unknown", Number.isFinite(bid) ? bid : null, stamp]);
        }
        startIndex += 100;
        nextToken = source.media ? result.data.nextToken : page.length === 100 ? String(startIndex) : undefined;
        if (nextToken && tokens.has(nextToken)) throw new Error("Repeated ad group pagination token");
        tokens.add(nextToken);
      } while (nextToken);
      const version = [profileId, source.product, stamp];
      await db.batch([
        { sql: `DELETE FROM ads_ad_group_metadata WHERE profile_id = ? AND ad_product = ? AND ${latestSnapshot}`,
          args: [profileId, source.product, ...version] },
        ...[...rows.values()].map(args => ({
          sql: `INSERT INTO ads_ad_group_metadata SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${latestSnapshot}`,
          args: [...args, ...version],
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
