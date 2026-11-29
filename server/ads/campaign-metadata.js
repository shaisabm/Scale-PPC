const sources = {
  SP: { path: "/sp/campaigns/list", media: "application/vnd.spCampaign.v3+json" },
  SB: { path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json" },
  SD: { path: "/sd/campaigns", media: "application/json" },
};
const PAGE = 100;

async function storePage(db, profileId, product, page, stamp) {
  if (!page.length) return;
  await db.batch(page.map(row => {
    if (row.campaignId == null) throw new Error("Missing campaign identity");
    const budget = row.budget?.budget ?? row.budget;
    const bidding = row.bidding || {};
    const cohorts = bidding.shopperCohortBidAdjustments || row.dynamicBidding?.shopperCohortBidding || [];
    const segments = Array.isArray(cohorts) ? cohorts.map(c => c.shopperCohortType).filter(Boolean) : [];
    const adjustments = Array.isArray(cohorts) ? cohorts.map(c => c.percentage).filter(Number.isFinite) : [];
    const date = value => typeof value === "string" ? value.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : value;
    const details = JSON.stringify({
      budgetType: row.budget?.budgetType ?? row.budgetType,
      startDate: date(row.startDate), endDate: date(row.endDate),
      biddingStrategy: row.dynamicBidding?.strategy ?? bidding.strategy ?? bidding.bidOptimizationStrategy
        ?? (typeof bidding.bidOptimization === "boolean" ? (bidding.bidOptimization ? "Automated bidding" : "Manual bidding") : undefined),
      audienceSegment: row.audienceSegment?.name ?? (typeof row.audienceSegment === "string" ? row.audienceSegment : null) ?? (segments.join(", ") || null),
      audienceBidAdjustment: typeof row.audienceBidAdjustment === "number" ? row.audienceBidAdjustment : adjustments.length > 1 ? adjustments : adjustments[0] ?? null,
      portfolio: row.portfolioName || (row.portfolioId ? String(row.portfolioId) : null),
    });
    return {
      sql: `INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, budget, synced_at, details)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (profile_id, ad_product, campaign_id) DO UPDATE SET name = excluded.name,
            state = excluded.state, targeting = excluded.targeting, budget = excluded.budget, synced_at = excluded.synced_at, details = excluded.details
            WHERE excluded.synced_at >= ads_campaigns.synced_at`,
      args: [profileId, product, String(row.campaignId), String(row.name || ""), String(row.state || "").toLowerCase(),
        String(row.targetingType || (product === "SP" ? "" : "manual")).toLowerCase(),
        budget != null && budget !== "" && Number.isFinite(Number(budget)) ? Number(budget) : null, stamp, details],
    };
  }), "write");
}

async function refreshCampaigns(db, ads, profileId, product, signal, stamp, ids) {
  const { path, media } = sources[product];
  const seen = new Set();
  let nextToken, startIndex = 0;
  do {
    const opts = { profileId, signal, accept: media };
    const result = product !== "SD"
      ? await ads.request("POST", path, { ...opts, contentType: media, body: { maxResults: PAGE,
        campaignIdFilter: { include: ids }, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] },
        ...(nextToken ? { nextToken } : {}) } })
      : await ads.request("GET", `${path}?startIndex=${startIndex}&count=${PAGE}&stateFilter=enabled,paused,archived`, opts);
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const page = product !== "SD" ? result.data?.campaigns : result.data;
    if (!Array.isArray(page)) throw new Error("Invalid list response");
    startIndex += page.length;
    nextToken = product !== "SD" ? result.data.nextToken : page.length === PAGE ? String(startIndex) : undefined;
    const pageIds = JSON.stringify(page.map(row => row.campaignId));
    if (nextToken && seen.has(pageIds)) throw new Error("Repeated campaign page");
    seen.add(pageIds);
    // Keep each good page even if a later page times out or is throttled.
    await storePage(db, profileId, product, page, stamp);
  } while (nextToken);
}

async function refreshReportedCampaigns(db, ads, profileId, product, signal, stamp, { missingOnly = false, range } = {}) {
  // Only campaigns with stored performance can appear in the report. Fetch missing or oldest
  // metadata first so repeated short syncs can make progress through a large account.
  const { rows } = await db.execute({
    sql: `SELECT d.campaign_id FROM ads_daily d
          LEFT JOIN ads_campaigns c ON c.profile_id = d.profile_id AND c.ad_product = d.ad_product AND c.campaign_id = d.campaign_id
          WHERE d.profile_id = ? AND d.ad_product = ? AND d.campaign_id <> ''
            ${range ? "AND d.date BETWEEN ? AND ?" : ""}
            AND (? = 0 OR c.campaign_id IS NULL OR c.details IS NULL OR c.state = '')
          GROUP BY d.campaign_id
          ORDER BY c.synced_at ASC, SUM(d.cost) DESC, d.campaign_id`,
    args: [profileId, product, ...(range ? [range.from, range.to] : []), missingOnly ? 1 : 0],
  });
  // SB v4 allows 100 results per page but only 10 IDs per campaignIdFilter.
  const batchSize = product === "SB" ? 10 : PAGE;
  for (let i = 0; i < rows.length; i += batchSize) {
    signal.throwIfAborted();
    await refreshCampaigns(db, ads, profileId, product, signal, stamp, rows.slice(i, i + batchSize).map(row => row.campaign_id));
  }
}

export async function refreshCampaignMetadata(db, ads, profileId, products, stamp, { missingOnly = false, range } = {}) {
  const signal = AbortSignal.timeout(8000);
  const selected = (missingOnly ? ["SP", "SB"] : Object.keys(sources)).filter(product => products.includes(product));
  const results = await Promise.allSettled(selected.map(product => product !== "SD"
    ? refreshReportedCampaigns(db, ads, profileId, product, signal, stamp, { missingOnly, range })
    : refreshCampaigns(db, ads, profileId, product, signal, stamp)));
  return results.flatMap((result, i) => result.status === "rejected" ? [`${selected[i]} campaigns: ${result.reason.message}`] : []);
}
