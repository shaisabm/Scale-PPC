// Amazon Ads entities as they are now (campaigns, ad groups, keywords, targets, ads, negatives,
// portfolios), read from Amazon's list endpoints (reads only) and kept in mcp_entities for a few
// minutes. Each list is normalized to one shape across Sponsored Products, Brands and Display.

const STATES = ["ENABLED", "PAUSED", "ARCHIVED"];
const lower = v => String(v ?? "").toLowerCase();
const str = v => (v == null ? "" : String(v));
const numOrNull = v => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const isoDay = v => (typeof v === "string" ? v.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : v ?? null);
const fromMs = ms => (Number.isFinite(Number(ms)) && ms ? new Date(Number(ms)).toISOString() : null);

const v3 = (path, media, key, id) => ({ method: "POST", path, media, key, id, body: { stateFilter: { include: STATES }, includeExtendedDataFields: true } });
const getList = (path, id, media, states = "enabled,paused,archived") => ({ method: "GET", path, media, id, states });

// key -> how to list it. `kind` names what the tools ask for; `adProduct` which ad type it is.
export const SOURCES = {
  "SP:campaign": v3("/sp/campaigns/list", "application/vnd.spCampaign.v3+json", "campaigns", "campaignId"),
  "SP:ad_group": v3("/sp/adGroups/list", "application/vnd.spAdGroup.v3+json", "adGroups", "adGroupId"),
  "SP:keyword": v3("/sp/keywords/list", "application/vnd.spKeyword.v3+json", "keywords", "keywordId"),
  "SP:target": v3("/sp/targets/list", "application/vnd.spTargetingClause.v3+json", "targetingClauses", "targetId"),
  "SP:product_ad": v3("/sp/productAds/list", "application/vnd.spProductAd.v3+json", "productAds", "adId"),
  "SP:negative_keyword": v3("/sp/negativeKeywords/list", "application/vnd.spNegativeKeyword.v3+json", "negativeKeywords", "keywordId"),
  "SP:campaign_negative_keyword": v3("/sp/campaignNegativeKeywords/list", "application/vnd.spCampaignNegativeKeyword.v3+json", "campaignNegativeKeywords", "keywordId"),
  "SP:negative_target": v3("/sp/negativeTargets/list", "application/vnd.spNegativeTargetingClause.v3+json", "negativeTargetingClauses", "targetId"),
  "SP:campaign_negative_target": v3("/sp/campaignNegativeTargets/list", "application/vnd.spCampaignNegativeTargetingClause.v3+json", "campaignNegativeTargetingClauses", "targetId"),
  "SB:campaign": { method: "POST", path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json", key: "campaigns", id: "campaignId", body: { stateFilter: { include: STATES }, includeExtendedDataFields: true } },
  "SB:ad_group": { method: "POST", path: "/sb/v4/adGroups/list", media: "application/vnd.sbadgroupresource.v4+json", key: "adGroups", id: "adGroupId", body: { stateFilter: { include: STATES }, includeExtendedDataFields: true } },
  "SB:ad": { method: "POST", path: "/sb/v4/ads/list", media: "application/vnd.sbadresource.v4+json", key: "ads", id: "adId", body: { stateFilter: { include: STATES } } },
  "SB:keyword": getList("/sb/keywords", "keywordId", "application/vnd.sbkeyword.v3+json"),
  "SB:target": { method: "POST", path: "/sb/targets/list", media: "application/vnd.sblisttargetsresponse.v3.2+json", contentType: "application/json", key: "targets", id: "targetId", paging: "maxResults",
    body: { filters: [{ filterType: "TARGETING_STATE", values: ["enabled", "paused", "archived"] }] } },
  "SB:negative_keyword": getList("/sb/negativeKeywords", "keywordId", "application/vnd.sbnegativekeyword.v3+json", "enabled,archived"),
  "SB:negative_target": { method: "POST", path: "/sb/negativeTargets/list", media: "application/vnd.sblistnegativetargetsresponse.v3.2+json", contentType: "application/json", key: "negativeTargets", id: "targetId", paging: "maxResults", body: {} },
  "SD:campaign": getList("/sd/campaigns/extended", "campaignId"),
  "SD:ad_group": getList("/sd/adGroups/extended", "adGroupId"),
  "SD:target": getList("/sd/targets/extended", "targetId"),
  "SD:product_ad": getList("/sd/productAds/extended", "adId"),
  "SD:negative_target": getList("/sd/negativeTargets/extended", "targetId", undefined, "enabled,archived"),
  "ALL:portfolio": { method: "POST", path: "/portfolios/list", media: "application/vnd.spPortfolio.v3+json", key: "portfolios", id: "portfolioId", body: { includeExtendedDataFields: true } },
};

export const NEGATIVE_KEYS = ["SP:negative_keyword", "SP:campaign_negative_keyword", "SP:negative_target", "SP:campaign_negative_target", "SB:negative_keyword", "SB:negative_target", "SD:negative_target"];

// Amazon's expression types as the Ads console names them.
const EXPRESSION_NAMES = {
  QUERY_HIGH_REL_MATCHES: "Close-match", QUERY_BROAD_REL_MATCHES: "Loose-match", ASIN_SUBSTITUTE_RELATED: "Substitutes", ASIN_ACCESSORY_RELATED: "Complements",
  ASIN_SAME_AS: "ASIN Same As", ASIN_EXPANDED_FROM: "ASIN Expanded From", ASIN_CATEGORY_SAME_AS: "Category", ASIN_BRAND_SAME_AS: "Brand",
  ASIN_PRICE_LESS_THAN: "Price Less Than", ASIN_PRICE_BETWEEN: "Price Between", ASIN_PRICE_GREATER_THAN: "Price Greater Than",
  ASIN_REVIEW_RATING_LESS_THAN: "Rating Less Than", ASIN_REVIEW_RATING_BETWEEN: "Rating Between", ASIN_REVIEW_RATING_GREATER_THAN: "Rating Greater Than",
  ASIN_IS_PRIME_SHIPPING_ELIGIBLE: "Prime Shipping Eligible", ASIN_AGE_RANGE_SAME_AS: "Age Range", ASIN_GENRE_SAME_AS: "Genre",
  KEYWORD_GROUP_SAME_AS: "Keyword Group", ASINSAMEAS: "ASIN Same As", ASINCATEGORYSAMEAS: "Category", ASINBRANDSAMEAS: "Brand",
  SIMILARPRODUCT: "Similar products", EXACTPRODUCT: "Advertised products", AUDIENCESLIKELYINTERESTEDINAD: "Audiences likely interested in ad",
};

const words = type => String(type).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase().replace(/^./, c => c.toUpperCase());

/** An expression list as the console shows it, e.g. "ASIN Same As: B0ABCD1234" or "Close-match". */
export function expressionText(expression) {
  const list = Array.isArray(expression) ? expression : [];
  if (!list.length) return "";
  return list.map(e => {
    const type = String(e.type || "");
    const name = EXPRESSION_NAMES[type.toUpperCase()] || EXPRESSION_NAMES[type.toUpperCase().replace(/_/g, "")] || words(type);
    if (Array.isArray(e.value)) return `${name}: ${expressionText(e.value)}`;
    return e.value != null && e.value !== "" ? `${name}: ${e.value}` : name;
  }).join(", ");
}

// Every ad type's payload in one shape per kind.
function placementMap(list) {
  const out = { top_of_search: 0, rest_of_search: 0, product_page: 0, home: 0, order: [] };
  let any = false;
  for (const e of Array.isArray(list) ? list : []) {
    const p = String(e.placement || "").toUpperCase();
    const key = p === "PLACEMENT_TOP" || p === "TOP_OF_SEARCH" ? "top_of_search" : p === "PLACEMENT_PRODUCT_PAGE" || p === "DETAIL_PAGE" ? "product_page"
      : p === "PLACEMENT_REST_OF_SEARCH" || p === "OTHER" ? "rest_of_search" : p === "HOME" ? "home" : null;
    if (key) { out[key] = Number(e.percentage) || 0; out.order.push(key); any = true; }
  }
  return { ...out, known: any };
}

// Lists that report no serving status (Sponsored Brands keywords and targets) get the one their
// own state implies, as the console shows it.
const clauseStatus = state => ({ enabled: "TARGETING_CLAUSE_STATUS_LIVE", paused: "TARGETING_CLAUSE_PAUSED", archived: "TARGETING_CLAUSE_ARCHIVED" })[lower(state)] || "";

const NORMALIZE = {
  campaign: (r, adProduct) => {
    const ext = r.extendedData || {};
    if (adProduct === "SP") {
      return { campaignId: str(r.campaignId), name: str(r.name), state: lower(r.state), targetingType: lower(r.targetingType), budget: numOrNull(r.budget?.budget),
        budgetType: str(r.budget?.budgetType || "DAILY"), biddingStrategy: str(r.dynamicBidding?.strategy), placement: placementMap(r.dynamicBidding?.placementBidding),
        startDate: isoDay(r.startDate), endDate: isoDay(r.endDate) || null, portfolioId: str(r.portfolioId), servingStatus: str(ext.servingStatus),
        createdAt: ext.creationDateTime || null, updatedAt: ext.lastUpdateDateTime || null };
    }
    if (adProduct === "SB") {
      return { campaignId: str(r.campaignId), name: str(r.name), state: lower(r.state), targetingType: "manual", budget: numOrNull(r.budget), budgetType: str(r.budgetType || "DAILY"),
        biddingStrategy: r.bidding?.bidOptimization ? "AUTOMATED" : "MANUAL", optimizationStrategy: str(r.bidding?.bidOptimizationStrategy),
        placement: placementMap(r.bidding?.bidAdjustmentsByPlacement), startDate: isoDay(r.startDate), endDate: isoDay(r.endDate) || null, portfolioId: str(r.portfolioId),
        servingStatus: str(ext.servingStatus), costType: str(r.costType), goal: str(r.goal), createdAt: fromMs(ext.creationDate), updatedAt: fromMs(ext.lastUpdateDate) };
    }
    return { campaignId: str(r.campaignId), name: str(r.name), state: lower(r.state), targetingType: "manual", budget: numOrNull(r.budget), budgetType: str(r.budgetType || "daily").toUpperCase(),
      biddingStrategy: "", placement: { known: false }, startDate: isoDay(str(r.startDate)), endDate: isoDay(r.endDate ? str(r.endDate) : null), portfolioId: str(r.portfolioId),
      servingStatus: str(r.servingStatus), costType: str(r.costType), tactic: str(r.tactic), createdAt: fromMs(r.creationDate), updatedAt: fromMs(r.lastUpdatedDate) };
  },
  ad_group: r => ({ adGroupId: str(r.adGroupId), campaignId: str(r.campaignId), name: str(r.name), state: lower(r.state), defaultBid: numOrNull(r.defaultBid),
    servingStatus: str(r.extendedData?.servingStatus || r.servingStatus), tactic: r.tactic ? str(r.tactic) : undefined }),
  keyword: r => ({ keywordId: str(r.keywordId), campaignId: str(r.campaignId), adGroupId: str(r.adGroupId), text: str(r.keywordText), matchType: lower(r.matchType),
    state: lower(r.state), bid: numOrNull(r.bid), servingStatus: str(r.extendedData?.servingStatus || r.servingStatus) || clauseStatus(r.state), createdAt: r.extendedData?.creationDateTime || null,
    updatedAt: r.extendedData?.lastUpdateDateTime || fromMs(r.lastUpdatedDate) || null }),
  target: r => {
    const expression = r.resolvedExpression || r.resolvedExpressions || r.expression || r.expressions || [];
    return { targetId: str(r.targetId), campaignId: str(r.campaignId), adGroupId: str(r.adGroupId), expression, text: expressionText(expression),
      expressionType: lower(r.expressionType || (expression.some?.(e => /^QUERY_|_RELATED$/.test(String(e.type))) ? "auto" : "manual")),
      state: lower(r.state), bid: numOrNull(r.bid), servingStatus: str(r.extendedData?.servingStatus || r.servingStatus) || clauseStatus(r.state),
      updatedAt: r.extendedData?.lastUpdateDateTime || fromMs(r.lastUpdatedDate) || null };
  },
  product_ad: r => ({ adId: str(r.adId), campaignId: str(r.campaignId), adGroupId: str(r.adGroupId), asin: str(r.asin), sku: str(r.sku), state: lower(r.state),
    servingStatus: str(r.extendedData?.servingStatus || r.servingStatus), createdAt: r.extendedData?.creationDateTime || fromMs(r.creationDate) || null,
    updatedAt: r.extendedData?.lastUpdateDateTime || fromMs(r.lastUpdatedDate) || null }),
  ad: r => ({ adId: str(r.adId), campaignId: str(r.campaignId), adGroupId: str(r.adGroupId), name: str(r.name), asins: (r.creative?.asins || []).map(String),
    type: str(r.creative?.type), state: lower(r.state), servingStatus: str(r.extendedData?.servingStatus) }),
  portfolio: r => ({ portfolioId: str(r.portfolioId), name: str(r.name), state: lower(r.state), budget: numOrNull(r.budget?.amount), policy: str(r.budget?.policy || "NO_CAP"),
    budgetStart: r.budget?.startDate || null, budgetEnd: r.budget?.endDate || null, inBudget: r.inBudget !== false, servingStatus: str(r.extendedData?.servingStatus) }),
};

function negative(r, key) {
  const [adProduct, kind] = key.split(":");
  const keyword = kind.includes("keyword");
  const expression = r.resolvedExpression || r.expression || r.expressions || [];
  return {
    negativeId: str(keyword ? r.keywordId : r.targetId), level: kind.startsWith("campaign_") ? "campaign" : "ad_group", kind: keyword ? "keyword" : "target", adProduct,
    campaignId: str(r.campaignId), adGroupId: kind.startsWith("campaign_") ? "" : str(r.adGroupId),
    text: keyword ? str(r.keywordText) : expressionText(expression), asin: keyword ? "" : str(expression.find?.(e => /asin/i.test(String(e.type)))?.value || ""),
    matchType: keyword ? lower(r.matchType).replace("negativeexact", "negative_exact").replace("negativephrase", "negative_phrase") : null,
    state: lower(r.state), createdAt: r.extendedData?.creationDateTime || fromMs(r.creationDate) || null, updatedAt: r.extendedData?.lastUpdateDateTime || fromMs(r.lastUpdatedDate) || null,
  };
}

export function normalize(key, row) {
  const [adProduct, kind] = key.split(":");
  const out = NEGATIVE_KEYS.includes(key) ? negative(row, key) : NORMALIZE[kind](row, adProduct);
  return { ...out, adProduct: adProduct === "ALL" ? "" : adProduct };
}

async function listAll(ads, profileId, source, signal) {
  const rows = [], seen = new Set();
  let nextToken, startIndex = 0;
  for (;;) {
    let res;
    if (source.method === "GET") {
      const q = new URLSearchParams({ startIndex: String(startIndex), count: "100", stateFilter: source.states });
      res = await ads.request("GET", `${source.path}?${q}`, { profileId, signal, ...(source.media ? { accept: source.media } : {}) });
    } else {
      const body = { ...source.body, ...(source.paging === "maxResults" ? { maxResults: 100 } : {}), ...(nextToken ? { nextToken } : {}) };
      res = await ads.request("POST", source.path, { profileId, signal, accept: source.media, contentType: source.contentType || source.media, body });
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
    const page = source.method === "GET" ? res.data : res.data?.[source.key];
    if (!Array.isArray(page)) throw new Error("Invalid list response");
    rows.push(...page);
    if (source.method === "GET") {
      if (page.length < 100) break;
      startIndex += 100;
    } else {
      nextToken = res.data?.nextToken;
      if (!nextToken) break;
      if (seen.has(nextToken)) throw new Error("Repeated pagination token");
      seen.add(nextToken);
    }
  }
  return rows;
}

/** Reads one list from Amazon and replaces its stored copy. */
export async function refreshEntities(db, ads, profileId, key, { now = Date.now, timeoutMs = 15_000 } = {}) {
  const source = SOURCES[key];
  if (!source) throw new Error(`Unknown entity list ${key}`);
  const [adProduct, kind] = key.split(":");
  const at = new Date(now()).toISOString();
  try {
    const rows = await listAll(ads, profileId, source, AbortSignal.timeout(timeoutMs));
    const stmts = [{ sql: "DELETE FROM mcp_entities WHERE profile_id = ? AND ad_product = ? AND kind = ?", args: [profileId, adProduct, kind] }];
    for (const raw of rows) {
      const n = normalize(key, raw);
      const id = str(raw[source.id]);
      if (!id) continue;
      stmts.push({
        sql: "INSERT OR REPLACE INTO mcp_entities (profile_id, ad_product, kind, entity_id, campaign_id, ad_group_id, state, payload, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        args: [profileId, adProduct, kind, id, n.campaignId || "", n.adGroupId || "", n.state || "", JSON.stringify(n), at],
      });
    }
    stmts.push({ sql: "INSERT OR REPLACE INTO mcp_entity_sync (profile_id, ad_product, kind, synced_at, error) VALUES (?, ?, ?, ?, NULL)", args: [profileId, adProduct, kind, at] });
    await db.batch(stmts, "write");
    return null;
  } catch (err) {
    await db.execute({
      sql: `INSERT INTO mcp_entity_sync (profile_id, ad_product, kind, synced_at, error) VALUES (?, ?, ?, '', ?)
            ON CONFLICT (profile_id, ad_product, kind) DO UPDATE SET error = excluded.error`,
      args: [profileId, adProduct, kind, err.message],
    }).catch(() => {});
    return `${key}: ${err.message}`;
  }
}

/**
 * Makes sure each list in `keys` was read from Amazon within `maxAgeMs` (or now, with force).
 * Returns the lists that could not be refreshed; their stored copies are used instead.
 */
export async function ensureEntities(ctx, profile, keys, { maxAgeMs = 30 * 60_000, force = false } = {}) {
  const db = await ctx.db();
  const { rows } = await db.execute({ sql: "SELECT ad_product, kind, synced_at FROM mcp_entity_sync WHERE profile_id = ?", args: [profile.amazonId] });
  const synced = new Map(rows.map(r => [`${r.ad_product}:${r.kind}`, r.synced_at]));
  const stale = keys.filter(k => force || !synced.get(k) || ctx.now() - Date.parse(synced.get(k)) > maxAgeMs);
  if (!stale.length) return [];
  let ads;
  try {
    ads = ctx.ads();
  } catch (err) {
    return stale.map(k => `${k}: ${err.message}`);
  }
  const errors = await Promise.all(stale.map(k => refreshEntities(db, ads, profile.amazonId, k, { now: ctx.now })));
  return errors.filter(Boolean);
}

/** Stored entities of the given lists, normalized, each with its adProduct. */
export async function readEntities(db, profileId, keys) {
  if (!keys.length) return [];
  const where = keys.map(() => "(ad_product = ? AND kind = ?)").join(" OR ");
  const { rows } = await db.execute({ sql: `SELECT kind, payload FROM mcp_entities WHERE profile_id = ? AND (${where})`, args: [profileId, ...keys.flatMap(k => k.split(":"))] });
  return rows.map(r => ({ ...JSON.parse(r.payload), kind: NEGATIVE_KINDS.has(r.kind) ? JSON.parse(r.payload).kind : r.kind, list: r.kind }));
}

const NEGATIVE_KINDS = new Set(NEGATIVE_KEYS.map(k => k.split(":")[1]));

/** Everything the reports need about the account's structure, keyed for lookups. */
export async function loadModel(ctx, profile, keys = MODEL_KEYS, opts) {
  const { list, errors } = await entities(ctx, profile, keys, opts);
  const of = kind => list.filter(e => e.list === kind);
  const campaigns = new Map(of("campaign").map(c => [`${c.adProduct}|${c.campaignId}`, c]));
  const adGroups = new Map(of("ad_group").map(g => [`${g.adProduct}|${g.adGroupId}`, g]));
  const portfolios = new Map(of("portfolio").map(p => [p.portfolioId, p]));
  return {
    errors, campaigns, adGroups, portfolios,
    keywords: of("keyword"), targets: of("target"), productAds: of("product_ad"), sbAds: of("ad"),
    negatives: list.filter(e => NEGATIVE_KINDS.has(e.list)),
    campaign: (adProduct, id) => campaigns.get(`${adProduct}|${id}`),
    adGroup: (adProduct, id) => adGroups.get(`${adProduct}|${id}`),
    portfolioOf: (adProduct, campaignId) => portfolios.get(campaigns.get(`${adProduct}|${campaignId}`)?.portfolioId || "") || null,
  };
}

export const MODEL_KEYS = Object.keys(SOURCES);
export const STRUCTURE_KEYS = ["SP:campaign", "SB:campaign", "SD:campaign", "SP:ad_group", "SB:ad_group", "SD:ad_group", "ALL:portfolio"];

/** Refreshes (when stale) and reads lists in one go. */
export async function entities(ctx, profile, keys, opts) {
  const errors = await ensureEntities(ctx, profile, keys, opts);
  return { list: await readEntities(await ctx.db(), profile.amazonId, keys), errors };
}

export const byId = (list, field) => new Map(list.map(e => [`${e.adProduct}|${e[field]}`, e]));
