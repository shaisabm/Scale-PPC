const sources = {
  SP: { path: "/sp/campaigns/list", media: "application/vnd.spCampaign.v3+json" },
  SB: { path: "/sb/campaigns", media: "application/vnd.sbcampaign.v3+json" },
  SD: { path: "/sd/campaigns", media: "application/json" },
};

async function refreshCampaigns(db, ads, profileId, product, signal, stamp) {
  const { path, media } = sources[product];
  const rows = [], seen = new Set();
  let nextToken, startIndex = 0;
  do {
    const opts = { profileId, signal, accept: media };
    const result = product === "SP"
      ? await ads.request("POST", path, { ...opts, contentType: media, body: { maxResults: 100,
        stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] }, ...(nextToken ? { nextToken } : {}) } })
      : await ads.request("GET", `${path}?startIndex=${startIndex}&count=100&stateFilter=enabled,paused,archived`, opts);
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const page = product === "SP" ? result.data?.campaigns : result.data;
    if (!Array.isArray(page)) throw new Error("Invalid list response");
    rows.push(...page);
    startIndex += page.length;
    nextToken = product === "SP" ? result.data.nextToken : page.length === 100 ? String(startIndex) : undefined;
    const ids = JSON.stringify(page.map(row => row.campaignId));
    if (nextToken && seen.has(ids)) throw new Error("Repeated campaign page");
    seen.add(ids);
  } while (nextToken);

  if (!rows.length) return;
  await db.batch(rows.map(row => {
    if (row.campaignId == null) throw new Error("Missing campaign identity");
    const budget = row.budget?.budget ?? row.budget;
    return {
      sql: `INSERT INTO ads_campaigns VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (profile_id, ad_product, campaign_id) DO UPDATE SET name = excluded.name,
            state = excluded.state, targeting = excluded.targeting, budget = excluded.budget, synced_at = excluded.synced_at
            WHERE excluded.synced_at >= ads_campaigns.synced_at`,
      args: [profileId, product, String(row.campaignId), String(row.name || ""), String(row.state || "").toLowerCase(),
        String(row.targetingType || (product === "SP" ? "" : "manual")).toLowerCase(),
        budget != null && budget !== "" && Number.isFinite(Number(budget)) ? Number(budget) : null, stamp],
    };
  }), "write");
}

export async function refreshCampaignMetadata(db, ads, profileId, products, stamp) {
  const signal = AbortSignal.timeout(8000);
  const selected = Object.keys(sources).filter(product => products.includes(product));
  const results = await Promise.allSettled(selected.map(product => refreshCampaigns(db, ads, profileId, product, signal, stamp)));
  return results.flatMap((result, i) => result.status === "rejected" ? [`${selected[i]} campaigns: ${result.reason.message}`] : []);
}
