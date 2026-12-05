const sources = {
  SP: { path: "/sp/campaigns/list", media: "application/vnd.spCampaign.v3+json" },
  SB: { path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json" },
  SD: { path: "/sd/campaigns", media: "application/json" },
};
const PAGE = 100;
const PORTFOLIO_MEDIA = "application/vnd.spPortfolio.v3+json";
// Bumping this re-reads stored campaign details once, so earlier rows pick up new fields.
const DETAILS_VERSION = 4;
// The v4 Sponsored Brands payload marks every audience cohort AUDIENCE_SEGMENT and names no
// audience, so the console shows "Choose an audience" until one is picked.
const GENERIC_COHORTS = new Set(["AUDIENCE_SEGMENT"]);
const PLACEMENT_ADJUSTMENT_KEYS = {
  PLACEMENT_TOP: "top",
  TOP_OF_SEARCH: "top",
  PLACEMENT_PRODUCT_PAGE: "productPage",
  DETAIL_PAGE: "productPage",
  PLACEMENT_REST_OF_SEARCH: "restOfSearch",
  OTHER: "restOfSearch",
  HOME: "home",
};

const isoDate = value => typeof value === "string" ? value.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : value;

function placementBiddingMap(row, bidding) {
  const list = row.dynamicBidding?.placementBidding ?? bidding.bidAdjustmentsByPlacement;
  if (!Array.isArray(list)) return null;
  const out = {};
  for (const entry of list) {
    const key = PLACEMENT_ADJUSTMENT_KEYS[String(entry?.placement || "").toUpperCase()];
    const pct = Number(entry?.percentage);
    if (key && Number.isFinite(pct) && pct !== 0) out[key] = pct;
  }
  return Object.keys(out).length ? out : null;
}

function campaignDetails(row, portfolios) {
  const bidding = row.bidding || {};
  const cohorts = bidding.shopperCohortBidAdjustments || row.dynamicBidding?.shopperCohortBidding;
  const list = Array.isArray(cohorts) ? cohorts : [];
  const named = row.audienceSegment?.name ?? (typeof row.audienceSegment === "string" ? row.audienceSegment : "");
  const segments = list.map(cohort => cohort.shopperCohortType).filter(type => type && !GENERIC_COHORTS.has(type));
  // A zero percentage is Amazon's "no adjustment", which the console shows as "Set".
  const adjustments = list.map(cohort => cohort.percentage).filter(percent => Number.isFinite(percent) && percent !== 0);
  const portfolioId = row.portfolioId != null && row.portfolioId !== "" ? String(row.portfolioId) : null;
  const portfolioName = portfolioId ? portfolios.get(portfolioId) : undefined;
  const placementBidding = placementBiddingMap(row, bidding);
  return {
    v: DETAILS_VERSION,
    budgetType: row.budget?.budgetType ?? row.budgetType,
    startDate: isoDate(row.startDate), endDate: isoDate(row.endDate),
    biddingStrategy: row.dynamicBidding?.strategy ?? bidding.strategy ?? bidding.bidOptimizationStrategy
      ?? (typeof bidding.bidOptimization === "boolean" ? (bidding.bidOptimization ? "Automated bidding" : "Manual bidding") : null),
    audienceSegment: named || (segments.join(", ") || null),
    audienceBidAdjustment: typeof row.audienceBidAdjustment === "number" ? row.audienceBidAdjustment
      : adjustments.length > 1 ? adjustments : adjustments[0] ?? null,
    ...(placementBidding ? { placementBidding } : {}),
    portfolioId,
    portfolio: portfolioName || row.portfolioName || portfolioId,
  };
}

async function storePortfolios(db, profileId, rows, stamp) {
  const syncStamp = stamp || new Date().toISOString();
  await db.batch([
    { sql: "DELETE FROM ads_portfolios WHERE profile_id = ? AND synced_at <= ?", args: [profileId, syncStamp] },
    ...rows.map(row => {
      const policy = String(row.budget?.policy || "NO_CAP").toUpperCase();
      const rawAmount = row.budget?.amount;
      const amount = policy !== "NO_CAP" && rawAmount != null && rawAmount !== "" && Number.isFinite(Number(rawAmount))
        ? Number(rawAmount) : null;
      return {
        sql: `INSERT OR REPLACE INTO ads_portfolios
              (profile_id, portfolio_id, name, state, in_budget, budget_amount, budget_policy, start_date, end_date, serving_status, synced_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          profileId,
          String(row.portfolioId),
          String(row.name || ""),
          String(row.state || "").toLowerCase(),
          row.inBudget === false ? 0 : 1,
          amount,
          policy,
          isoDate(row.budget?.startDate) || null,
          isoDate(row.budget?.endDate) || null,
          String(row.extendedData?.servingStatus || ""),
          syncStamp,
        ],
      };
    }),
  ], "write");
}

async function loadPortfolios(ads, profileId, signal, { db, stamp } = {}) {
  const names = new Map();
  const rows = new Map();
  let nextToken;
  do {
    const result = await ads.request("POST", "/portfolios/list", { profileId, signal, accept: PORTFOLIO_MEDIA, contentType: PORTFOLIO_MEDIA,
      body: { maxResults: PAGE, includeExtendedDataFields: true, ...(nextToken ? { nextToken } : {}) } });
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const page = result.data?.portfolios;
    if (!Array.isArray(page)) throw new Error("Invalid portfolio list response");
    for (const row of page) {
      if (row.portfolioId == null) continue;
      const id = String(row.portfolioId);
      names.set(id, String(row.name || ""));
      rows.set(id, row);
    }
    nextToken = result.data.nextToken;
  } while (nextToken);
  if (db) await storePortfolios(db, profileId, [...rows.values()], stamp);
  return names;
}

// Portfolio names are read once per refresh, and only when there is a campaign to store.
const portfolioNames = (ads, profileId, signal, { db, stamp } = {}) => {
  let pending;
  return () => (pending ??= loadPortfolios(ads, profileId, signal, { db, stamp })).catch(() => new Map());
};

/** Refreshes `ads_portfolios` from `/portfolios/list` unless a snapshot newer than `maxAgeMs` exists. */
export async function refreshPortfolios(db, ads, profileId, stamp = new Date().toISOString(), { maxAgeMs = 0 } = {}) {
  if (maxAgeMs > 0) {
    const { rows } = await db.execute({ sql: "SELECT MAX(synced_at) AS synced_at FROM ads_portfolios WHERE profile_id = ?", args: [profileId] });
    const latest = rows[0]?.synced_at ? Date.parse(String(rows[0].synced_at)) : NaN;
    const nowMs = Date.parse(stamp);
    if (Number.isFinite(latest) && Number.isFinite(nowMs) && nowMs - latest < maxAgeMs) return [];
  }
  try {
    await loadPortfolios(ads, profileId, AbortSignal.timeout(8000), { db, stamp });
    return [];
  } catch (err) {
    return [`Portfolios: ${err.message}`];
  }
}

async function storePage(db, profileId, product, page, stamp, portfolios) {
  if (!page.length) return;
  const names = await portfolios();
  await db.batch(page.map(row => {
    if (row.campaignId == null) throw new Error("Missing campaign identity");
    const budget = row.budget?.budget ?? row.budget;
    return {
      sql: `INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, budget, synced_at, details)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (profile_id, ad_product, campaign_id) DO UPDATE SET name = excluded.name,
            state = excluded.state, targeting = excluded.targeting, budget = excluded.budget, synced_at = excluded.synced_at, details = excluded.details
            WHERE excluded.synced_at >= ads_campaigns.synced_at`,
      args: [profileId, product, String(row.campaignId), String(row.name || ""), String(row.state || "").toLowerCase(),
        String(row.targetingType || (product === "SP" ? "" : "manual")).toLowerCase(),
        budget != null && budget !== "" && Number.isFinite(Number(budget)) ? Number(budget) : null, stamp,
        JSON.stringify(campaignDetails(row, names))],
    };
  }), "write");
}

async function readSdCursor(db, profileId) {
  const { rows } = await db.execute({
    sql: "SELECT start_index FROM ads_campaign_metadata_cursor WHERE profile_id = ? AND ad_product = 'SD'",
    args: [profileId],
  });
  return Number(rows[0]?.start_index) || 0;
}

async function saveSdCursor(db, profileId, startIndex, stamp) {
  await db.execute({
    sql: `INSERT INTO ads_campaign_metadata_cursor (profile_id, ad_product, start_index, updated_at) VALUES (?, 'SD', ?, ?)
          ON CONFLICT (profile_id, ad_product) DO UPDATE SET start_index = excluded.start_index, updated_at = excluded.updated_at`,
    args: [profileId, startIndex, stamp],
  });
}

async function refreshCampaigns(db, ads, profileId, product, signal, stamp, ids, portfolios) {
  const { path, media } = sources[product];
  // The Sponsored Display list has no campaign ID filter, so its pages are narrowed here.
  const wanted = product === "SD" && ids ? new Set(ids.map(String)) : null;
  const seen = new Set();
  let nextToken, startIndex = product === "SD" ? await readSdCursor(db, profileId) : 0;
  const startedFrom = startIndex;
  let wrapped = false;
  do {
    const opts = { profileId, signal, accept: media };
    const result = product !== "SD"
      ? await ads.request("POST", path, { ...opts, contentType: media, body: { maxResults: PAGE,
        campaignIdFilter: { include: ids }, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] },
        ...(nextToken ? { nextToken } : {}) } })
      : await ads.request("GET", `${path}?startIndex=${startIndex}&count=${PAGE}&stateFilter=enabled,paused,archived`, opts);
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const fetched = product !== "SD" ? result.data?.campaigns : result.data;
    if (!Array.isArray(fetched)) throw new Error("Invalid list response");
    startIndex += fetched.length;
    nextToken = product !== "SD" ? result.data.nextToken : fetched.length === PAGE ? String(startIndex) : undefined;
    if (product === "SD" && wrapped && startIndex >= startedFrom) nextToken = undefined;
    const pageIds = JSON.stringify(fetched.map(row => row.campaignId));
    if (nextToken && seen.has(pageIds)) throw new Error("Repeated campaign page");
    seen.add(pageIds);
    // Keep each good page even if a later page times out or is throttled.
    const page = wanted ? fetched.filter(row => wanted.has(String(row.campaignId))) : fetched;
    if (wanted) page.forEach(row => wanted.delete(String(row.campaignId)));
    await storePage(db, profileId, product, page, stamp, portfolios);
    if (product === "SD") {
      if (!nextToken && !wrapped && startedFrom > 0 && wanted?.size) {
        wrapped = true;
        startIndex = 0;
        nextToken = "0";
        await saveSdCursor(db, profileId, 0, stamp);
      } else {
        await saveSdCursor(db, profileId, nextToken ? startIndex : 0, stamp);
      }
    }
    // The Display list is unfiltered, so stop reading pages once every reported campaign is found.
    if (wanted && !wanted.size) return;
  } while (nextToken);
}

async function refreshReportedCampaigns(db, ads, profileId, product, signal, stamp, { missingOnly = false, range, portfolios } = {}) {
  // Only campaigns with stored performance can appear in the report. Fetch missing or oldest
  // metadata first so repeated short syncs can make progress through a large account.
  const version = `"v":${DETAILS_VERSION}`;
  const rangeArgs = range ? [range.from, range.to] : [];
  const { rows } = await db.execute({
    sql: `WITH reported AS (
            SELECT profile_id, ad_product, date, campaign_id, cost FROM ads_daily
            WHERE profile_id = ? AND ad_product = ? AND campaign_id <> '' ${range ? "AND date BETWEEN ? AND ?" : ""}
            UNION ALL
            SELECT profile_id, REPLACE(ad_product, '_PLACEMENT', '') AS ad_product, date, campaign_id, cost FROM ads_placements_daily
            WHERE profile_id = ? AND ad_product = ? AND campaign_id <> '' ${range ? "AND date BETWEEN ? AND ?" : ""}
          )
          SELECT d.campaign_id FROM reported d
          LEFT JOIN ads_campaigns c ON c.profile_id = d.profile_id AND c.ad_product = d.ad_product AND c.campaign_id = d.campaign_id
          WHERE (? = 0 OR c.campaign_id IS NULL OR c.details IS NULL OR c.state = '' OR instr(c.details, ?) = 0)
          GROUP BY d.campaign_id
          ORDER BY (c.campaign_id IS NULL OR c.details IS NULL OR c.state = '' OR instr(c.details, ?) = 0) DESC,
            c.synced_at ASC, SUM(d.cost) DESC, d.campaign_id`,
    args: [profileId, product, ...rangeArgs, profileId, `${product}_PLACEMENT`, ...rangeArgs, missingOnly ? 1 : 0, version, version],
  });
  const ids = rows.map(row => row.campaign_id);
  // SB v4 allows 100 results per page but only 10 IDs per campaignIdFilter. The Display list
  // takes no ID filter, so it is read once and narrowed to the reported campaigns.
  const batchSize = product === "SB" ? 10 : product === "SD" ? ids.length : PAGE;
  for (let i = 0; i < ids.length; i += batchSize) {
    signal.throwIfAborted();
    await refreshCampaigns(db, ads, profileId, product, signal, stamp, ids.slice(i, i + batchSize), portfolios);
  }
}

export async function refreshCampaignMetadata(db, ads, profileId, products, stamp, { missingOnly = false, range } = {}) {
  const signal = AbortSignal.timeout(8000);
  const selected = Object.keys(sources).filter(product => products.includes(product) || products.includes(`${product}_PLACEMENT`));
  const portfolios = portfolioNames(ads, profileId, signal, { db, stamp });
  const results = await Promise.allSettled(selected.map(product => product !== "SD" || missingOnly
    ? refreshReportedCampaigns(db, ads, profileId, product, signal, stamp, { missingOnly, range, portfolios })
    : refreshCampaigns(db, ads, profileId, product, signal, stamp, undefined, portfolios)));
  return results.flatMap((result, i) => result.status === "rejected" ? [`${selected[i]} campaigns: ${result.reason.message}`] : []);
}
