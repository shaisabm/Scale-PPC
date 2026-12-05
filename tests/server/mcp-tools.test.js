import { createClient } from "@libsql/client";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdsClient } from "../../server/amazon/ads.js";
import { storeWindow } from "../../server/ads/sync.js";
import { migrate } from "../../server/db.js";
import { createContext } from "../../server/mcp/context.js";
import { allTools } from "../../server/mcp/server.js";
import { updateSp } from "../../server/mcp/lib/writes.js";
import { hasServingExact, redundancyFix } from "../../server/mcp/tools/performance.js";
import { activeIn } from "../../server/mcp/tools/ads-tables.js";
import { storeSalesTraffic } from "../../server/spapi/sync.js";
import { approvalPage } from "../../server/mcp/pages.js";
import { createSessionToken } from "../../server/auth.js";

// Tools run against an in-memory database and a fake Amazon Ads client: list endpoints answer
// with fixtures, writes are recorded. The real profile is 111, the test account 222.

const SECRET = "session-secret";
// A person signed in to the app approving a change-set on its approval page.
const approve = async (id, action = "apply") => (await approvalPage(new Request("https://app.test/api/approve", {
  method: "POST", headers: { cookie: `sp_session=${createSessionToken(SECRET)}`, origin: "https://app.test" }, body: new URLSearchParams({ change_set_id: id, action }) }),
{ env: { ...ENV, SESSION_SECRET: SECRET }, db })).status;

const NOW = Date.UTC(2026, 11, 2, 20); // 2026-12-02 noon in Los Angeles
const ENV = { AMAZON_ADS_PROFILE_ID: "111", AMAZON_ADS_TEST_PROFILE_ID: "222", SP_API_PROD_CLIENT_ID: "x", SP_API_PROD_CLIENT_SECRET: "x", SP_API_PROD_REFRESH_TOKEN: "x" };
const tool = name => allTools().find(t => t.name === name).handler;

const spCampaign = (id, name, extra = {}) => ({ campaignId: id, name, state: "ENABLED", targetingType: "MANUAL", budget: { budget: 20, budgetType: "DAILY" }, portfolioId: "p1",
  dynamicBidding: { strategy: "LEGACY_FOR_SALES", placementBidding: [{ placement: "PLACEMENT_TOP", percentage: 15 }] }, extendedData: { servingStatus: "CAMPAIGN_STATUS_ENABLED" }, ...extra });
const LISTS = {
  "/sp/campaigns/list": { campaigns: [spCampaign("c1", "Exact campaign"), spCampaign("c2", "Old campaign", { state: "ARCHIVED" })] },
  "/sp/adGroups/list": { adGroups: [{ adGroupId: "g1", campaignId: "c1", name: "Exact", state: "ENABLED", defaultBid: 0.7 }] },
  "/sp/keywords/list": { keywords: [
    { keywordId: "k1", campaignId: "c1", adGroupId: "g1", keywordText: "jump rope", matchType: "EXACT", state: "ENABLED", bid: 1.2, extendedData: { servingStatus: "TARGETING_CLAUSE_STATUS_LIVE" } },
    { keywordId: "k2", campaignId: "c1", adGroupId: "g1", keywordText: "battle rope", matchType: "BROAD", state: "ENABLED" },
    { keywordId: "k3", campaignId: "c1", adGroupId: "g1", keywordText: "old", matchType: "PHRASE", state: "ARCHIVED", bid: 0.5 }] },
  "/sp/targets/list": { targetingClauses: [] },
  "/sp/productAds/list": { productAds: [{ adId: "a1", campaignId: "c1", adGroupId: "g1", asin: "B0AAAAAAAA", sku: "SKU-1", state: "ENABLED" }] },
  "/sp/negativeKeywords/list": { negativeKeywords: [{ keywordId: "n1", campaignId: "c1", adGroupId: "g1", keywordText: "free", matchType: "NEGATIVE_EXACT", state: "ENABLED", extendedData: { creationDateTime: "2026-11-01T00:00:00Z" } }] },
  "/sp/campaignNegativeKeywords/list": { campaignNegativeKeywords: [] }, "/sp/negativeTargets/list": { negativeTargetingClauses: [] }, "/sp/campaignNegativeTargets/list": { campaignNegativeTargetingClauses: [] },
  "/sb/v4/campaigns/list": { campaigns: [] }, "/sb/v4/adGroups/list": { adGroups: [] }, "/sb/v4/ads/list": { ads: [] }, "/sb/targets/list": { targets: [] }, "/sb/negativeTargets/list": { negativeTargets: [] },
  "/portfolios/list": { portfolios: [{ portfolioId: "p1", name: "Main", state: "ENABLED", budget: { policy: "NO_CAP" } }] },
};

function fakeAds(extra = {}) {
  const writes = [];
  const lists = { ...LISTS, ...extra };
  return {
    writes,
    lists,
    async request(method, path, { body } = {}) {
      const p = path.split("?")[0];
      if (lists[p]) return { status: 200, data: lists[p] };
      if (method === "GET") return { status: 200, data: [] };
      if (p === "/history") return { status: 429, data: {} };
      writes.push({ method, path: p, body });
      const key = Object.keys(body || {})[0];
      return { status: 207, data: { [key]: { success: (body[key] || []).map((_, index) => ({ index, keywordId: "new1", campaignId: "x" })), error: [] } } };
    },
  };
}

async function seed(db) {
  const row = (date, m) => ({ date, campaignId: "c1", adGroupId: "g1", impressions: 1000, clicks: 20, cost: 10, orders: 1, units: 1, sales: 25, orders14: 2, units14: 2, sales14: 50, ...m });
  await storeWindow(db, { profileId: "111", product: "SP", start: "2026-11-01", end: "2026-11-30", syncedAt: "t", rows: [{ ...row("2026-11-10"), asin: "B0AAAAAAAA" }, { ...row("2026-11-20"), asin: "B0AAAAAAAA" }] });
  await storeWindow(db, { profileId: "111", product: "SP_TARGETING", start: "2026-11-01", end: "2026-11-30", syncedAt: "t", rows: [
    { ...row("2026-11-10"), targetId: "k1", campaignName: "Exact campaign", adGroupName: "Exact", target: "jump rope", matchType: "exact", kind: "keyword", bid: 1.2, topShare: null },
    { ...row("2026-11-10", { orders: 0, units: 0, sales: 0, orders14: 0, units14: 0, sales14: 0, cost: 8 }), targetId: "k2", campaignName: "Exact campaign", adGroupName: "Exact", target: "battle rope", matchType: "broad", kind: "keyword", bid: null, topShare: null }] });
  const term = (t, keyword, matchType, m = {}) => ({ ...row("2026-11-10", m), term: t, keywordId: keyword === "jump rope" ? "k1" : "k2", keyword, matchType, campaignName: "Exact campaign", adGroupName: "Exact" });
  const terms = [term("jump rope", "jump rope", "EXACT"), term("blue jump rope", "battle rope", "BROAD", { orders: 1, orders14: 1, sales14: 25 }), term("free rope", "battle rope", "BROAD", { orders: 0, orders14: 0, sales: 0, sales14: 0, cost: 6 }),
    term("blue jump rope", "jump rope", "EXACT", { cost: 4, orders14: 0, sales14: 0, orders: 0, sales: 0 })];
  // The summary table holds one row per term; the detail table one per term and keyword.
  const summary = [...new Map(terms.map(t => [t.term, t])).values()];
  await storeWindow(db, { profileId: "111", product: "SP_SEARCH", start: "2026-11-01", end: "2026-11-30", syncedAt: "t", rows: summary, detailRows: terms });
}

let db, ads, ctx;
beforeEach(async () => {
  db = await migrate(createClient({ url: ":memory:" }));
  ads = fakeAds();
  ctx = createContext({ env: ENV, db, ads, now: () => NOW });
  await seed(db);
});

describe("profiles", () => {
  it("lists profiles by alias, never by Amazon ID", async () => {
    const out = await tool("list-profiles")({}, ctx);
    expect(out.profiles.map(p => [p.profile_id, p.can_write])).toEqual([["shaisab", false], ["test", true]]);
    expect(JSON.stringify(out)).not.toContain("111");
    await expect(tool("get-campaigns")({ profile_id: "nope" }, ctx)).rejects.toThrow(/Unknown profile/);
  });
});

describe("table tools", () => {
  it("get-campaigns uses 14-day attribution, leaves archived campaigns out and counts entities", async () => {
    const out = await tool("get-campaigns")({ profile_id: "shaisab", with_settings: true }, ctx);
    expect(out.date_range).toEqual({ start: "2026-10-31", end: "2026-11-30" });
    expect(out.summary).toMatchObject({ cost: 20, sales: 100, conversions: 4, acos: 20, keywords_count: 2, negative_keywords_count: 1, product_ads_count: 1 });
    expect(out.rows).toHaveLength(1);
    const row = Object.fromEntries(out.columns.map((c, i) => [c, out.rows[0][i]]));
    expect(row).toMatchObject({ name: "Exact campaign", state: "Enabled", portfolio: "Main", bidding_strategy: "Down Only", placement_adjustments: "Top of Search +15%", serving_status: "Campaign Enabled" });
    const all = await tool("get-campaigns")({ profile_id: "shaisab", include_archived: true }, ctx);
    expect(all.rows).toHaveLength(2);
  });

  it("filters, sorts ascending on a ratio without undefined rows, and validates fields", async () => {
    const out = await tool("get-keywords")({ profile_id: "shaisab", order_by: "acos", order_direction: "asc", with_match_type_breakdown: true }, ctx);
    expect(out.rows.map(r => r[1])).toEqual(["jump rope"]);
    expect(out.notes.join(" ")).toMatch(/leaves out 1 row/);
    expect(out.summary.by_match_type.map(m => m.match_type).sort()).toEqual(["Broad", "Exact"]);
    const broad = Object.fromEntries((await tool("get-keywords")({ profile_id: "shaisab", filters: [{ field: "match_type", operator: "=", value: "broad" }] }, ctx)).columns.map((c, i) => [c, i]));
    expect(broad).toHaveProperty("bid");
    await expect(tool("get-keywords")({ profile_id: "shaisab", filters: [{ field: "cost", operator: "in", value: [1] }] }, ctx)).rejects.toThrow(/not allowed on money/);
    await expect(tool("get-keywords")({ profile_id: "shaisab", filters: [{ field: "match_type", operator: "=", value: "fuzzy" }] }, ctx)).rejects.toThrow(/not a value of match_type/);
  });

  it("shows a keyword's ad group default bid when it has none", async () => {
    const out = await tool("get-keywords")({ profile_id: "shaisab", search: "battle" }, ctx);
    const i = out.columns.indexOf("bid");
    expect(out.rows[0][i]).toBe(0.7);
  });

  it("n-grams overlap and the summary is the whole profile's search terms", async () => {
    const out = await tool("get-n-grams")({ profile_id: "shaisab", limit: 50 }, ctx);
    const rows = Object.fromEntries(out.rows.map(r => [r[0], r]));
    expect(rows.rope[out.columns.indexOf("cost")]).toBe(30);
    expect(rows.blue[out.columns.indexOf("cost")]).toBe(14);
    expect(out.summary.cost).toBe(30);
    const two = await tool("get-n-grams")({ profile_id: "shaisab", ngram_length: 2, search: "blue" }, ctx);
    expect(two.rows.map(r => r[0])).toEqual(["blue jump"]);
  });

  it("whole_word search splits on hyphens and ignores substrings", async () => {
    const sub = await tool("get-search-terms")({ profile_id: "shaisab", search: "ree" }, ctx);
    expect(sub.rows.map(r => r[0])).toEqual(["free rope"]);
    const whole = await tool("get-search-terms")({ profile_id: "shaisab", search: "ree", whole_word: true }, ctx);
    expect(whole.rows).toEqual([]);
  });
});

describe("decision tools", () => {
  it("redundant spend names the lowest-ACOS context the winner", async () => {
    const out = await tool("get_redundant_spend")({ end_date: "2026-11-30" }, ctx);
    const term = out.terms.find(t => t.SearchTerm === "blue jump rope");
    expect(term).toMatchObject({ Contexts: 2, RedundantSpend: 4, NoConvertingContext: false });
    expect(term.Winner.Source).toBe("battle rope");
  });

  it("harvests a term that sold through a broad keyword with no exact keyword for it", async () => {
    const out = await tool("get_search_term_keyword_analysis")({ end_date: "2026-11-30", mode: "harvest", result_mode: "raw" }, ctx);
    expect(out.opps.map(o => o.metrics.SearchTerm)).toEqual(["blue jump rope"]);
    expect(out.opps[0].tags).toContain("harvest");
  });

  it("keyword performance totals the whole population", async () => {
    const out = await tool("get_keyword_performance")({ end_date: "2026-11-30", mode: "raw" }, ctx);
    expect(out.oppMeta.totals).toMatchObject({ row_count: 2, total_spend: 18, waste_row_count: 1, total_wasted_spend: 8 });
  });

  it("proposes negatives for wasteful terms, but not in an ad group whose keywords are all exact", async () => {
    const out = await tool("propose_negative_keywords")({ end_date: "2026-11-30" }, ctx);
    expect(out.change_set.map(i => [i.term, i.kind, i.wasted_spend])).toEqual([["free rope", "negative_exact", 6]]);
    expect(out.summary.excluded_exact_only_ad_groups).toBe(0);
    const broad = LISTS["/sp/keywords/list"].keywords[1];
    broad.state = "PAUSED";
    try {
      const c = createContext({ env: ENV, db: await migrate(createClient({ url: ":memory:" })), ads, now: () => NOW });
      const fresh = await c.db();
      await seed(fresh);
      const exactOnly = await tool("propose_negative_keywords")({ end_date: "2026-11-30" }, c);
      expect([exactOnly.change_set, exactOnly.change_set_id, exactOnly.summary.excluded_exact_only_ad_groups]).toEqual([[], null, 1]);
      // Named terms are always proposed.
      const named = await tool("propose_negative_keywords")({ end_date: "2026-11-30", search_terms: ["free rope"] }, c);
      expect(named.change_set.map(i => i.term)).toEqual(["free rope"]);
    } finally {
      broad.state = "ENABLED";
    }
  });

  it("anomalies flag enabled Sponsored Products keywords with no orders, and those selling at 45%+ ACOS", async () => {
    const day = "2026-11-28";
    const target = (id, text, matchType, m) => ({ date: day, campaignId: "c1", adGroupId: "g1", impressions: 500, clicks: 10, targetId: id, campaignName: "Exact campaign", adGroupName: "Exact", target: text, matchType, kind: "keyword", bid: null, topShare: null, ...m });
    const none = { orders: 0, units: 0, sales: 0, orders14: 0, units14: 0, sales14: 0 };
    await storeWindow(db, { profileId: "111", product: "SP_TARGETING", start: day, end: day, syncedAt: "t", rows: [
      target("k1", "jump rope", "exact", { cost: 12, orders: 1, units: 1, sales: 20, orders14: 1, units14: 1, sales14: 20 }),
      target("k2", "battle rope", "broad", { cost: 8, ...none }),
      target("k3", "old", "phrase", { cost: 9, ...none })] });
    await storeWindow(db, { profileId: "111", product: "SB_TARGETING", start: day, end: day, syncedAt: "t", rows: [target("sb1", "rope", "broad", { cost: 9, ...none })] });
    const out = await tool("get_anomalies")({}, ctx);
    // k3 is archived and sb1 is Sponsored Brands, so neither counts.
    expect(out.keywordsWithZeroOrders).toMatchObject({ count: 1, wastedSpend: 8 });
    expect(out.keywordsWithZeroOrders.top.map(k => k.keywordId)).toEqual(["k2"]);
    expect(out.highAcosKeywords.top).toEqual([expect.objectContaining({ keywordId: "k1", acos: 60, orders: 1 })]);
    expect(out.headline).toMatch(/1 keyword\(s\) with 0 orders \(\$8\.00\), 1 keyword\(s\) at 45%\+ ACOS/);
  });

  it("exact coverage reads the keyword's own numbers and prices a click against break-even", async () => {
    await db.execute("INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 26, 3.9, 8, 0, 26, 't')");
    await db.execute("INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 8.5, 0, 't')");
    const out = await tool("get_ppc_exact_coverage")({ query_list: ["jump rope", "battle rope"], asin_list: ["B0AAAAAAAA"], end_date: "2026-11-30" }, ctx);
    const [jump, battle] = out.Results;
    expect(jump).toMatchObject({ HasExactMatch: true, ExactMatchState: "enabled", ExactMatchBid: 1.2, ExactMatchImpressions: 1000, ExactMatchClicks: 20, ExactMatchOrders: 2, PPCSignal: "converting", EconomicsAsin: "B0AAAAAAAA" });
    // g1 only ever advertised this product, so its 20 clicks and 2 orders are the product's own: 10%.
    // The most a click can cost is $26 x 10% x 21.54% = $0.56; $0.50 paid is within it, but above 80%.
    expect(jump.AdEconomics).toMatchObject({ ConversionBasis: "your_ads", ConversionPercent: 10, AdClicks: 20, BreakEvenAcosPercent: 21.54, BreakEvenCpc: 0.56, ClickPrice: 0.5, ExpectedAcosPercent: 19.2, Verdict: "marginal" });
    expect(battle).toMatchObject({ HasExactMatch: false, PPCSignal: "no_exact_match" });
  });

  it("bid previews skip keywords Amazon says were updated recently and bound the spend change two ways", async () => {
    const k1 = LISTS["/sp/keywords/list"].keywords[0];
    k1.extendedData = { ...k1.extendedData, lastUpdateDateTime: "2026-12-01T23:00:00Z" };
    try {
      const out = await tool("propose_bid_changes")({ action_type: "decrease_percent", action_value: 50, ids: ["k1", "k2"], end_date: "2026-11-30" }, ctx);
      expect(out.summary).toMatchObject({ skipped_recently_changed: 1, will_change: 1 });
      // k2: $8 over 30 days, $0.70 -> $0.35 (ratio 0.5): 8 x (0.5 - 1) = -4 and 8 x (0.25 - 1) = -6.
      expect(out.change_set.map(i => [i.id, i.old, i.new])).toEqual([["k2", 0.7, 0.35]]);
      expect([out.summary.estimated_monthly_spend_change_low, out.summary.estimated_monthly_spend_change_high]).toEqual([-6, -4]);
    } finally {
      delete k1.extendedData.lastUpdateDateTime;
    }
  });

  it("diagnosis never calls a product profitable without a break-even, and leaves out products with no sales or spend", async () => {
    const day = (date, asin, sales, orders, sessions) => db.execute({ sql: "INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, ordered_sales, units, order_items, sessions) VALUES ('111', 'DAY', ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [date, date, `${asin}-sku`, asin, sales, orders, orders, sessions] });
    // Sales double from the first two weeks to the last two, ad spend holds and half the orders come from ads.
    await day("2026-11-10", "B0AAAAAAAA", 100, 4, 50);
    await day("2026-11-20", "B0AAAAAAAA", 200, 4, 60);
    await day("2026-11-20", "B0BBBBBBBB", 0, 0, 5);
    const out = await tool("diagnose_account")({ weeks: 4, mode: "raw" }, ctx);
    expect(out.products.map(p => p.asin)).toEqual(["B0AAAAAAAA"]);
    expect(out.products[0]).toMatchObject({ state: "mixed", sales: 300, ppcSpend: 20, ppcDependency: 50, breakEvenAcos: null });
  });

  it("Best Seller Rank windows end today and keep their length", async () => {
    for (const [date, rank] of [["2026-11-25", 900], ["2026-11-26", 800], ["2026-12-02", 500]]) {
      await db.execute({ sql: "INSERT INTO sp_bsr VALUES ('111', ?, 'B0AAAAAAAA', 'display_group', 'sports_display_on_website', 'Sports & Outdoors', ?)", args: [date, rank] });
    }
    const out = await tool("get_bsr_data")({ days: 7 }, ctx);
    expect(out).toMatchObject({ StartDate: "2026-11-26", EndDate: "2026-12-02", Days: 7 });
    expect(out.ASINs[0]).toMatchObject({ LatestRank: 500, EarliestRank: 800, DataPoints: 2 });
  });

  it("estimates a search's monthly revenue as 7% of the purchases the product missed, at its price", async () => {
    const week = (start, end) => ({ sql: `INSERT INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_volume, impressions_total, impressions_asin, clicks_total, clicks_asin,
      cart_adds_total, cart_adds_asin, purchases_total, purchases_asin, purchase_price_asin) VALUES ('111', 'WEEK', ?, ?, 'B0AAAAAAAA', 'jump rope', 1000, 5000, 500, 400, 40, 100, 10, 50, 5, 20)`, args: [start, end] });
    await db.execute(week("2026-11-15", "2026-11-21"));
    await db.execute(week("2026-11-22", "2026-11-28"));
    const out = await tool("get_search_query_data")({ start_date: "2026-11-15", end_date: "2026-11-28" }, ctx);
    // (100 - 10) missed purchases x 7% x $20, over 2 weeks, scaled to 30 days.
    expect(out.Queries[0]).toMatchObject({ SearchQuery: "jump rope", ConversionShare: 10, EstimatedMonthlyRevenue: 270 });
  });
});

describe("write tools", () => {
  it("refuse the real profile before any request", async () => {
    const out = await tool("pause-campaign")({ profile_id: "shaisab", campaign_ids: ["c1"] }, ctx);
    expect(out.results[0]).toMatchObject({ status: "refused" });
    expect(ads.writes).toEqual([]);
  });

  it("change the test account item by item: changed, unchanged and refused", async () => {
    const out = await tool("set-keyword-bid")({ profile_id: "test", changes: [{ keyword_id: "k1", bid: 1.5 }, { keyword_id: "k2", bid: 0.7 }, { keyword_id: "k3", bid: 1 }, { keyword_id: "zz", bid: 1 }] }, ctx);
    const by = Object.fromEntries(out.results.map(r => [r.keyword_id, r.status]));
    expect(by).toEqual({ k1: "changed", k2: "unchanged", k3: "refused", zz: "refused" });
    expect(ads.writes).toEqual([{ method: "PUT", path: "/sp/keywords", body: { keywords: [{ keywordId: "k1", bid: 1.5 }] } }]);
    const { rows } = await db.execute("SELECT entity_id, field, old_value, new_value FROM mcp_change_log");
    expect(rows.map(r => ({ ...r }))).toEqual([{ entity_id: "k1", field: "bid", old_value: "1.2", new_value: "1.5" }]);
  });

  it("send every placement when changing one, keeping the others", async () => {
    await tool("set-placement-adjustments")({ profile_id: "test", campaign_ids: ["c1"], product_page: 30 }, ctx);
    expect(ads.writes[0].body.campaigns[0].dynamicBidding.placementBidding).toEqual([
      { placement: "PLACEMENT_TOP", percentage: 15 }, { placement: "PLACEMENT_REST_OF_SEARCH", percentage: 0 }, { placement: "PLACEMENT_PRODUCT_PAGE", percentage: 30 }]);
  });

  it("hold back a negative for a keyword being bid on unless acknowledged, and skip existing ones", async () => {
    const out = await tool("add-negatives")({ profile_id: "test", negatives: [{ campaign_id: "c1", ad_group_id: "g1", keyword: "jump rope", match_type: "negative_exact" }, { campaign_id: "c1", ad_group_id: "g1", keyword: "free", match_type: "negative_exact" }] }, ctx);
    expect(out.results.map(r => r.status)).toEqual(["refused", "unchanged"]);
    expect(out.results[0].warnings[0]).toMatch(/You bid on/);
    expect(ads.writes).toEqual([]);
  });

  it("are stopped by the Amazon client's guard even if a tool reached it with the real profile", async () => {
    const guarded = createAdsClient({ host: "https://ads.test", clientId: "c", clientSecret: "s", refreshToken: "r", testProfileId: "222", production: false }, { fetch: async () => { throw new Error("no network"); } });
    const real = ctx.profile("shaisab");
    const results = await updateSp({ ...ctx, ads: () => guarded }, real, { kind: "keywords", idField: "keywordId", changes: [{ entity: { keywordId: "k1" }, update: { bid: 2 }, log: [] }], tool: "test" });
    expect(results[0]).toMatchObject({ ok: false, unknown: false });
    expect(results[0].error).toMatch(/^Blocked PUT/);
  });
});

describe("change-sets", () => {
  it("preview, refuse to apply too soon or on the real profile, apply on the test account and undo", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const real = await tool("propose_bid_changes")({ action_type: "decrease_percent", action_value: 50, ids: ["k1"], end_date: "2026-11-30" }, c);
    expect(real.change_set[0]).toMatchObject({ id: "k1", old: 1.2, new: 0.6 });
    expect((await tool("apply_change_set")({ change_set_id: real.change_set_id }, c)).status).toBe("refused");
    const test = await tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: 0.9, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
    expect((await tool("apply_change_set")({ account_ref: "test", change_set_id: test.change_set_id }, c)).status).toBe("too_soon");
    now += 31_000;
    const applied = await tool("apply_change_set")({ account_ref: "test", change_set_id: test.change_set_id }, c);
    expect(applied.applied).toHaveLength(1);
    expect(ads.writes.at(-1).body).toEqual({ keywords: [{ keywordId: "k1", bid: 0.9 }] });
    // Applying again sends nothing and gives the recorded outcome and undo token (say the first answer was lost).
    expect(await tool("apply_change_set")({ account_ref: "test", change_set_id: test.change_set_id }, c)).toMatchObject({ status: "already_applied", undo_token: applied.undo_token });
    expect(ads.writes).toHaveLength(1);
    // The fake lists still say 1.2, not the 0.9 the apply set, so the undo sees the bid moved and skips it.
    const undone = await tool("undo_change_set")({ account_ref: "test", undo_token: applied.undo_token }, c);
    expect(undone).toMatchObject({ status: "done", still_to_reverse: 0 });
    expect(undone.skipped).toEqual([expect.objectContaining({ id: "k1" })]);
    expect(ads.writes).toHaveLength(1);
  });

  it("product costs are previewed with break-even before and after, and applied to Scale PPC's own data", async () => {
    await db.execute("INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 26, 3.9, 8, 0, 26, 't')");
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const p = await tool("propose_product_cost_changes")({ changes: [{ asin: "B0AAAAAAAA", production_cost: 8.5 }] }, c);
    expect(p.change_set[0]).toMatchObject({ break_even_before: null, break_even_after: 21.54 });
    now += 31_000;
    // Shaisab's own data too: a person approves it in the app first.
    expect(await tool("apply_change_set")({ change_set_id: p.change_set_id }, c)).toMatchObject({ status: "needs_approval", action: "apply", approve_url: `/api/approve?change_set_id=${p.change_set_id}` });
    expect(await approve(p.change_set_id)).toBe(200);
    expect((await tool("apply_change_set")({ change_set_id: p.change_set_id }, c)).applied).toHaveLength(1);
    const meta = await tool("get_product_metadata")({ asin_list: ["B0AAAAAAAA"] }, c);
    expect(meta.Products[0]).toMatchObject({ UnitProfit: 5.6, BreakEvenAcosPercent: 21.54, ProductionCost: 8.5 });
  });
});

describe("automation", () => {
  it("validates a rule package and stores it on apply", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const bad = await tool("build_rule_package")({ package: { definitions: [{ action: "Create", key: "Bidding:new-b", fields: { Name: "b", CriteriaProfileId: "Criteria:missing" } }] } }, c);
    expect(bad.status).toBe("refused");
    expect(bad.problems.join(" ")).toMatch(/Criteria:missing/);
    const ok = await tool("build_rule_package")({ package: { title: "t", definitions: [
      { action: "Create", key: "Criteria:new-c", fields: { Name: "10 clicks", MinClicks: 10 } },
      { action: "Create", key: "Bidding:new-b", fields: { Name: "toward 40%", CriteriaProfileId: "Criteria:new-c", TargetACOS: 40 } }],
    assignments: [{ slot: "Bidding", action: "Add", selector: { matchType: "mixed" }, references: ["Bidding:new-b"] }] } }, c);
    expect(ok.review.assignments[0].targets).toBe(1);
    now += 31_000;
    expect(await approve(ok.applyHere.changeSetId)).toBe(200);
    expect((await tool("apply_change_set")({ change_set_id: ok.applyHere.changeSetId }, c)).status).toBe("done");
    const setup = await tool("get_automation_setup")({ section: "ad_groups" }, c);
    expect(setup.ad_groups[0].directRules.Bidding).toEqual(["toward 40% (Bidding:2)"]);
    const sim = await tool("simulate_existing_bidding_rules")({ ad_group_ids: ["g1"] }, c);
    // k1: $50 over 20 clicks x 40% = $1.00; k2 sold nothing, so its cut stops at the 30% limit.
    expect(sim.rules[0].adGroups[0].changes).toEqual([expect.objectContaining({ id: "k1", oldBid: 1.2, newBid: 1 }), expect.objectContaining({ id: "k2", oldBid: 0.7, newBid: 0.49 })]);
  });
});

// A day of Sales and Traffic for the given [asin, units, sales] rows, stored as the sync stores it.
const salesDay = (day, list, sessions = 10) => storeSalesTraffic(db, { profileId: "111", period: "DAY", start: day, end: day, at: "t", text: JSON.stringify({
  salesAndTrafficByDate: [{ date: day, salesByDate: { orderedProductSales: { amount: list.reduce((s, r) => s + r[2], 0) }, unitsOrdered: list.reduce((s, r) => s + r[1], 0) }, trafficByDate: { sessions: sessions * list.length } }],
  salesAndTrafficByAsin: list.map(([asin, units, sales]) => ({ parentAsin: asin, childAsin: asin, salesByAsin: { unitsOrdered: units, orderedProductSales: { amount: sales }, totalOrderItems: units }, trafficByAsin: { sessions } })),
}) });
const asRows = out => out.rows.map(r => Object.fromEntries(out.columns.map((c, i) => [c, r[i]])));
const spDay = (date, campaignId, asin, cost) => ({ date, campaignId, adGroupId: "g1", asin, impressions: 100, clicks: 5, cost, orders: 0, units: 0, sales: 0, orders14: 0, units14: 0, sales14: 0 });

describe("advertising tool fixes", () => {
  it("never suggests negating a search term in the winning context's own ad group", async () => {
    const out = await tool("get_redundant_spend")({ start_date: "2026-11-01", end_date: "2026-11-30" }, ctx);
    const term = out.terms.find(t => t.SearchTerm === "blue jump rope");
    expect(term.Fix).toMatch(/^Every source is in Exact: review the bids or targeting of jump rope \(exact\)/);
    expect(term.Fix).not.toMatch(/negative exact/);
    const winner = { AdGroupId: "g1", AdGroupName: "Exact", Source: "jump rope", MatchType: "exact" };
    expect(redundancyFix("rope", winner, [{ AdGroupId: "g2", AdGroupName: "Broad", Source: "rope", MatchType: "broad" }, { AdGroupId: "g2", AdGroupName: "Broad", Source: "ropes", MatchType: "phrase" },
      { AdGroupId: "g1", AdGroupName: "Exact", Source: "rope", MatchType: "phrase" }]))
      .toBe('Add "rope" as a negative exact in 1 other ad group(s) (Broad), keeping Exact. In Exact itself: review the bids or targeting of rope (phrase), which also catch "rope" beside jump rope; a negative in that ad group would block the winner too.');
  });

  it("selects every campaign the criteria matched, not just the ones on the page", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `c1${i}`);
    const c = createContext({ env: ENV, db, ads: fakeAds({ "/sp/campaigns/list": { campaigns: [...LISTS["/sp/campaigns/list"].campaigns, ...ids.map(id => spCampaign(id, `Campaign ${id}`))] } }), now: () => NOW });
    await storeWindow(db, { profileId: "111", product: "SP", start: "2026-11-15", end: "2026-11-15", syncedAt: "t", rows: ids.map((id, i) => spDay("2026-11-15", id, "B0CCCCCCCC", 1 + i)) });
    const out = await tool("get_campaign_performance")({ start_date: "2026-11-01", end_date: "2026-11-30", criteria: { all: [{ metric: "spend", operator: ">", value: 0 }] } }, c);
    expect(out.selection.matched).toBe(7);
    expect(out.selection.campaigns).toHaveLength(7);
    expect(out.selection.campaigns[0]).toMatchObject({ CampaignId: "c1", AdType: "SP", spend: 20 });
  });

  it("counts only a serving Sponsored Products exact keyword for the same product as exact coverage", async () => {
    const groups = { "SP|g1": "enabled", "SP|g2": "paused" };
    const productAds = [{ adProduct: "SP", adGroupId: "g1", asin: "B0A", state: "enabled" }, { adProduct: "SP", adGroupId: "g2", asin: "B0A", state: "enabled" }, { adProduct: "SP", adGroupId: "g3", asin: "B0A", state: "archived" }];
    const model = { adGroup: (t, id) => ({ state: groups[`${t}|${id}`] ?? "enabled" }), campaign: () => ({ state: "enabled" }), productAds };
    const kw = (adProduct, adGroupId, state = "enabled") => ({ keyword: { adProduct, adGroupId, campaignId: "c", state }, asins: ["B0A"] });
    const exact = new Map([["rope", [kw("SB", "g1")]], ["jump rope", [kw("SP", "g2")]], ["band", [kw("SP", "g1", "paused")]], ["mat", [kw("SP", "g1")]]]);
    expect(["rope", "jump rope", "band", "mat"].map(q => hasServingExact(model, exact, q, ["B0A"]))).toEqual([false, false, false, true]);
    expect(hasServingExact(model, exact, "mat", ["B0B"])).toBe(false);
    // An ad group that only advertised the product once (its ad is archived) doesn't cover it now.
    expect(hasServingExact(model, new Map([["mat", [kw("SP", "g3")]]]), "mat", ["B0A"])).toBe(false);
    // A Sponsored Brands exact keyword on the product isn't Sponsored Products coverage.
    const c = createContext({ env: ENV, db, now: () => NOW, ads: fakeAds({
      "/sb/v4/campaigns/list": { campaigns: [{ campaignId: "sbc1", name: "SB", state: "ENABLED" }] },
      "/sb/v4/adGroups/list": { adGroups: [{ adGroupId: "sbg1", campaignId: "sbc1", name: "SB group", state: "ENABLED" }] },
      "/sb/v4/ads/list": { ads: [{ adId: "sba1", campaignId: "sbc1", adGroupId: "sbg1", state: "ENABLED", creative: { asins: ["B0AAAAAAAA"] } }] },
      "/sb/keywords": [{ keywordId: "sbk1", campaignId: "sbc1", adGroupId: "sbg1", keywordText: "rope trainer", matchType: "exact", state: "enabled", bid: 1 }],
    }) });
    const out = await tool("get_ppc_exact_coverage")({ start_date: "2026-11-01", end_date: "2026-11-30", asin_list: ["B0AAAAAAAA"], query_list: ["rope trainer", "jump rope"] }, c);
    expect(out.Results.map(r => [r.Query, r.HasExactMatch, r.PPCSignal])).toEqual([["rope trainer", false, "no_exact_match"], ["jump rope", true, "converting"]]);
  });

  it("shares ad-type spend among the same products the report covers", async () => {
    await storeWindow(db, { profileId: "111", product: "SP", start: "2026-11-15", end: "2026-11-15", syncedAt: "t", rows: [spDay("2026-11-15", "c1", "B0BBBBBBBB", 30)] });
    const out = await tool("get_ads_performance")({ start_date: "2026-11-01", end_date: "2026-11-30", asin_list: ["B0AAAAAAAA"] }, ctx);
    expect(out.adTypeEfficiency.find(t => t.AdType === "SP")).toMatchObject({ Spend: "$20.00", ShareOfSpend: "100.00%" });
  });

  it("keeps keywords reported only in the comparison period", async () => {
    await storeWindow(db, { profileId: "111", product: "SP_TARGETING", start: "2026-10-05", end: "2026-10-05", syncedAt: "t", rows: [{ ...spDay("2026-10-05", "c1", "", 3), targetId: "k9",
      campaignName: "Exact campaign", adGroupName: "Exact", target: "skipping rope", matchType: "exact", kind: "keyword", bid: 0.8, topShare: null }] });
    const out = await tool("get-keywords")({ profile_id: "shaisab", start_date: "2026-11-01", end_date: "2026-11-30", p_start_date: "2026-10-01", p_end_date: "2026-10-31" }, ctx);
    expect(asRows(out).find(r => r.keyword === "skipping rope")).toMatchObject({ keyword_id: "k9", match_type: "Exact", cost: 0, p_cost: 3 });
    expect(out.summary.p_cost).toBe(3);
  });

  it("shares a Display ad group's numbers only among the ads that could have served then", async () => {
    const range = { start: "2026-11-01", end: "2026-11-30" };
    expect(activeIn({ state: "archived", updatedAt: "2026-09-01T00:00:00Z" }, range)).toBe(false);
    expect(activeIn({ state: "paused", updatedAt: "2026-11-10T00:00:00Z" }, range)).toBe(true);
    expect(activeIn({ state: "enabled", createdAt: "2026-12-01T00:00:00Z" }, range)).toBe(false);
    expect(activeIn({ state: "archived" }, range)).toBeNull();
    const c = createContext({ env: ENV, db, now: () => NOW, ads: fakeAds({ "/sd/productAds/extended": [
      { adId: "x1", campaignId: "sdc", adGroupId: "sdg", asin: "B0AAAAAAAA", sku: "SKU-1", state: "enabled", creationDate: Date.UTC(2026, 5, 1), lastUpdatedDate: Date.UTC(2026, 5, 1) },
      { adId: "x2", campaignId: "sdc", adGroupId: "sdg", asin: "B0BBBBBBBB", sku: "SKU-2", state: "archived", creationDate: Date.UTC(2026, 5, 1), lastUpdatedDate: Date.UTC(2026, 8, 1) }] }) });
    await storeWindow(db, { profileId: "111", product: "SD_TARGETING", start: "2026-11-12", end: "2026-11-12", syncedAt: "t", rows: [{ date: "2026-11-12", campaignId: "sdc", adGroupId: "sdg", targetId: "t1", campaignName: "SD",
      adGroupName: "SD group", target: "views", matchType: "", kind: "target", bid: null, topShare: null, impressions: 100, clicks: 4, cost: 10, orders: 1, units: 1, sales: 20, ordersClick: 1, unitsClick: 1, salesClick: 20 }] });
    const rows = asRows(await tool("get-product-ads")({ profile_id: "shaisab", start_date: "2026-11-01", end_date: "2026-11-30", include_archived: true }, c));
    expect(rows.find(r => r.product_ad_id === "x1")).toMatchObject({ cost: 10, sales: 20 });
    expect(rows.find(r => r.product_ad_id === "x2")).toMatchObject({ cost: 0 });
  });
});

describe("report tool fixes", () => {
  it("counts each query's market numbers once in the weekly shares", async () => {
    const add = (asin, clicks) => db.execute({ sql: "INSERT INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_volume, impressions_total, impressions_asin, clicks_total, clicks_asin, purchases_total, purchases_asin) VALUES ('111', 'WEEK', '2026-11-22', '2026-11-28', ?, 'jump rope', 500, 1000, 50, 100, ?, 10, 1)", args: [asin, clicks] });
    await add("B0AAAAAAAA", 5);
    await add("B0BBBBBBBB", 10);
    const out = await tool("get_sqp_intelligence")({ end_date: "2026-11-30", weeks: 6 }, ctx);
    expect(out.weeks).toEqual([expect.objectContaining({ week: "2026-11-22", impressionShare: 10, clickShare: 15, purchaseShare: 20 })]);
    // Coverage is by today's keywords (no history is kept), and said so.
    expect(out.sqpMeta.exactCoverageBasis).toBe("todays_keywords");
  });

  it("lists a failed audit section as skipped and reads every page of stock", async () => {
    const asins = Array.from({ length: 101 }, (_, i) => `B0Z${String(i).padStart(7, "0")}`);
    await db.batch(asins.map(a => ({ sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching,
      unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES ('111', '2026-12-02', ?, ?, '', '', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 't')`, args: [`S-${a}`, a] })), "write");
    await storeWindow(db, { profileId: "111", product: "SP", start: "2026-11-25", end: "2026-11-25", syncedAt: "t", rows: asins.map(a => spDay("2026-11-25", "c1", a, 1)) });
    await db.execute("DROP TABLE ads_search_term_details_daily");
    const out = await tool("run_account_audit")({}, ctx);
    expect(out.sections_skipped).toEqual(expect.arrayContaining([expect.objectContaining({ section: "redundant_spend" })]));
    expect(out.sections.redundant_spend).toBeNull();
    expect(out.sections.stockout_while_spending).toHaveLength(101);
  });

  it("reads anomalies up to the brief's end date and says which days each dollar figure covers", async () => {
    const sweep = await tool("get_anomalies")({ end_date: "2026-11-12" }, ctx);
    expect(sweep.windows.recent.end).toBe("2026-11-12");
    expect(sweep.keywordsWithZeroOrders.top.map(k => k.keyword)).toEqual(["battle rope"]);
    const brief = await tool("get_executive_brief")({ end_date: "2026-11-12" }, ctx);
    expect(brief.actionQueue.find(q => q.group === "stop_the_bleeding")).toMatchObject({ entity: "battle rope", windowDollars: 8, dollarsBasis: "spend from 2026-11-06 to 2026-11-12 (7 days); monthly scales it to 30 days" });
  });

  it("works out profit from each product's own unit profit and the ad spend on those products", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 20, 3, 5, 0, 20, 't')",
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0BBBBBBBB', 'SKU-2', 10, 1.5, 5, 0, 10, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 2, 0, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0BBBBBBBB', '', '', 2.5, 0, 't')",
    ], "write");
    // Unit profit: $10 for B0AAAAAAAA, $1 for B0BBBBBBBB. The $10 of ads on 2026-11-20 is in the earlier window.
    // Every day of both windows is synced; only two had sales.
    for (let d = 17; d <= 30; d++) {
      const day = `2026-11-${d}`;
      await salesDay(day, d === 20 ? [["B0AAAAAAAA", 1, 20], ["B0BBBBBBBB", 10, 100]] : d === 27 ? [["B0AAAAAAAA", 10, 200], ["B0BBBBBBBB", 1, 10]] : []);
    }
    const out = await tool("explain_metric_change")({ metric: "profit", end_date: "2026-11-30", window_days: 7 }, ctx);
    expect(out.headline).toBe("Profit after ads moved from $10.00 to $101.00.");
    expect(out.drivers[0]).toMatchObject({ before: 20, after: 101 });
    expect(out.profitCoverage).toMatchObject({ priorSalesComplete: true, recentSalesComplete: true, priorUnitsWithCostsPercent: 100, recentUnitsWithCostsPercent: 100, complete: true });
    expect(out.profitCoverage.feeBasis).toMatch(/today's Amazon fee estimates/);
    // A window whose sales aren't synced for every day is unknown, not a profit of zero.
    const later = await tool("explain_metric_change")({ metric: "profit", end_date: "2026-12-07", window_days: 7 }, ctx);
    expect(later.headline).toBe("Profit after ads moved from $101.00 to unknown (sales aren't synced for every day).");
  });
});

describe("seller tool fixes", () => {
  it("lines a product up across periods with and without sales, and leaves unsynced sales unknown", async () => {
    await salesDay("2026-11-25", [["B0AAAAAAAA", 2, 50]]);
    const out = await tool("get-total-acos")({ profile_id: "shaisab", start_date: "2026-11-21", end_date: "2026-11-30", p_start_date: "2026-11-01", p_end_date: "2026-11-20" }, ctx);
    // The comparison period has no synced sales day: its sales and TACOS are unknown in rows and totals, its ad spend known.
    expect(asRows(out).find(r => r.asin === "B0AAAAAAAA")).toMatchObject({ sku: "SKU-1", total_sales: 50, p_ad_spend: 20, p_total_sales: null, p_total_acos: null });
    expect(out.summary).toMatchObject({ total_sales: 50, p_total_sales: null, d_total_sales: null, p_ad_spend: 20 });
    expect(out.account).toMatchObject({ total_sales: 50, p_total_sales: null, p_ad_spend: 20 });
    const series = await tool("get-total-acos")({ profile_id: "shaisab", start_date: "2026-11-08", end_date: "2026-11-30", series: "week" }, ctx);
    expect(series.series[0]).toMatchObject({ period: "2026-11-08", ad_spend: 10, total_sales: null, total_acos: null });
    const row = series.rows.find(r => r.includes("B0AAAAAAAA"));
    expect(row.at(-1)[0]).toMatchObject({ period: "2026-11-08", ad_spend: 10, total_sales: null });
    expect(series.account.series[0]).toMatchObject({ period: "2026-11-08", ad_spend: 10, total_sales: null, total_acos: null });
  });

  it("gives session growth only when both windows have every day's data", async () => {
    await salesDay("2026-11-24", [["B0AAAAAAAA", 1, 25]], 10);
    await salesDay("2026-11-25", [["B0AAAAAAAA", 1, 25]], 30);
    await salesDay("2026-11-26", [["B0AAAAAAAA", 1, 25]], 30);
    const partial = await tool("get_sales_data")({ start_date: "2026-11-25", end_date: "2026-11-26" }, ctx);
    expect(partial.ASINs[0]).toMatchObject({ TotalSessions: 60, SessionGrowthPercent: null });
    await salesDay("2026-11-23", [["B0AAAAAAAA", 1, 25]], 20);
    const full = await tool("get_sales_data")({ start_date: "2026-11-25", end_date: "2026-11-26" }, ctx);
    expect(full.ASINs[0]).toMatchObject({ SessionGrowthPercent: 100 });
  });

  it("works out stock cover from the days with synced sales", async () => {
    await salesDay("2026-11-25", [["B0AAAAAAAA", 10, 250]]);
    await db.execute(`INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching,
      unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES ('111', '2026-12-02', 'SKU-1', 'B0AAAAAAAA', '', '', 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 't')`);
    const inv = await tool("get_inventory_data")({ asin_list: ["B0AAAAAAAA"] }, ctx);
    expect(inv.ASINs[0]).toMatchObject({ UnitsSoldInPeriod: 10, AvgDailyUnitSales: 10, DaysOfCoverFbaStock: 10, FbaStockRisk: "urgent" });
    expect(inv.VelocityBasis).toMatch(/on the 1 of \d+ days .* an estimate from those days only/);
  });

  it("keeps fees, profit and break-even unknown when Amazon's estimate lacks a fee", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 20, NULL, 5, 0, 20, 't')",
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0BBBBBBBB', 'SKU-2', 20, 3, NULL, 0, 20, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0BBBBBBBB', '', '', 4, 1, 't')",
    ], "write");
    const meta = await tool("get_product_metadata")({ asin_list: ["B0AAAAAAAA", "B0BBBBBBBB"], as_of_date: "2026-11-15" }, ctx);
    expect(meta.Products[0]).toMatchObject({ ReferralFee: null, FulfillmentFee: 5, UnitCost: null, MaxLandedCostToBreakEven: null });
    expect(meta.Products[1]).toMatchObject({ ReferralFee: 3, FulfillmentFee: null, UnitProfit: null, BreakEvenAcosPercent: null });
  });

  it("takes the supplier price ceiling from the cost record in force", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 20, 3, 5, 0, 20, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 4, 1, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '2026-11-01', '2026-11-30', 5, 3, 't')",
    ], "write");
    const meta = await tool("get_product_metadata")({ asin_list: ["B0AAAAAAAA"], as_of_date: "2026-11-15" }, ctx);
    expect(meta.Products[0]).toMatchObject({ ReferralFee: 3, MaxLandedCostToBreakEven: 12, MaxSupplierPriceToBreakEven: 9 });
  });

  it("counts every product with a known margin in margin coverage, underwater or not", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 25, 3.75, 5, 0, 25, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 4, 0, 't')",
    ], "write");
    const out = await tool("get_underwater_products")({ start_date: "2026-11-01", end_date: "2026-11-30" }, ctx);
    expect(out.UnderwaterAsins).toEqual([]);
    expect(out.MarginCoveragePercent).toBe(100);
  });

  it("leaves a Search Query Performance period with no report unknown, and keeps a synced empty one at zero", async () => {
    await db.execute("INSERT INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_volume, impressions_total, impressions_asin, clicks_total, clicks_asin, purchases_total, purchases_asin) VALUES ('111', 'WEEK', '2026-11-22', '2026-11-28', 'B0AAAAAAAA', 'jump rope', 500, 1000, 50, 100, 5, 10, 1)");
    await db.execute("INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at) VALUES ('111', 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT|B0AAAAAAAA', 'WEEK', '2026-11-15', '2026-11-21', 'empty', 't')");
    const out = await tool("get-search-query-performance")({ profile_id: "shaisab", periods: 3 }, ctx);
    expect(out.series.map(s => [s.reported_start, s.status, s.search_query_volume])).toEqual([["2026-11-08", "missing", null], ["2026-11-15", "complete", 0], ["2026-11-22", "complete", 500]]);
    expect(out.summary).toMatchObject({ p_search_query_volume: null, d_search_query_volume: null });
    // For another ASIN, the 2026-11-15 report didn't cover it, so that week is unknown for it, not zero.
    const other = await tool("get-search-query-performance")({ profile_id: "shaisab", periods: 3, asins: ["B0BBBBBBBB"] }, ctx);
    expect(other.series.map(s => [s.reported_start, s.status])).toEqual([["2026-11-08", "missing"], ["2026-11-15", "missing"], ["2026-11-22", "missing"]]);
  });
});

describe("change-set recovery", () => {
  it("records an apply whose outcome couldn't be saved from the values now in place, without applying it twice", async () => {
    let now = NOW;
    const a = fakeAds();
    let failSave = true;
    const flaky = new Proxy(db, { get(target, key) {
      if (key === "execute") return async stmt => {
        if (failSave && String(stmt?.sql ?? stmt).includes("SET status = 'applied'")) { failSave = false; throw new Error("connection reset"); }
        return target.execute(stmt);
      };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const c = createContext({ env: ENV, db: flaky, ads: a, now: () => now });
    const p = await tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: 0.9, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
    now += 31_000;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c)).rejects.toThrow(/saving the outcome failed/);
    expect(a.writes).toHaveLength(1);
    // Amazon has the new bid now.
    a.lists["/sp/keywords/list"] = { keywords: LISTS["/sp/keywords/list"].keywords.map(k => (k.keywordId === "k1" ? { ...k, bid: 0.9 } : k)) };
    const done = await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    expect(done).toMatchObject({ status: "done", recovered: true });
    expect(done.applied.map(i => i.id)).toEqual(["k1"]);
    expect(done.undo_token).toBeTruthy();
    expect(a.writes).toHaveLength(1);
    expect((await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c)).status).toBe("already_applied");
  });
});

describe("change-set approval, claims and undo", () => {
  const signedIn = { cookie: `sp_session=${createSessionToken(SECRET)}` };
  const env = { ...ENV, SESSION_SECRET: SECRET };

  it("needs a signed-in person to approve a real-profile change-set in the app, for apply and undo separately", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now, appOrigin: "https://app.test" });
    const p = await tool("propose_product_cost_changes")({ changes: [{ asin: "B0AAAAAAAA", production_cost: 8 }] }, c);
    now += 31_000;
    const gate = await tool("apply_change_set")({ change_set_id: p.change_set_id }, c);
    expect(gate).toMatchObject({ status: "needs_approval", approve_url: `https://app.test/api/approve?change_set_id=${p.change_set_id}` });
    const url = `https://app.test/api/approve?change_set_id=${p.change_set_id}`;
    expect((await approvalPage(new Request(url), { env, db })).status).toBe(401);
    const shown = await approvalPage(new Request(url, { headers: signedIn }), { env, db });
    const html = await shown.text();
    expect(html).toContain("Approve this change-set?");
    expect(html).toContain("Shaisab");
    expect(html).not.toContain("111");
    const post = (headers, action = "apply") => approvalPage(new Request("https://app.test/api/approve", { method: "POST", headers: { ...signedIn, ...headers }, body: new URLSearchParams({ change_set_id: p.change_set_id, action }) }), { env, db });
    expect((await post({ origin: "https://evil.test" })).status).toBe(403);
    expect((await post({ origin: "https://app.test" }, "undo")).status).toBe(409);
    expect((await approvalPage(new Request("https://app.test/api/approve", { method: "POST", headers: { origin: "https://app.test" }, body: new URLSearchParams({ change_set_id: p.change_set_id, action: "apply" }) }), { env, db })).status).toBe(401);
    expect((await post({ origin: "https://app.test" })).status).toBe(200);
    const applied = await tool("apply_change_set")({ change_set_id: p.change_set_id }, c);
    expect(applied.applied).toHaveLength(1);
    // The apply's approval doesn't cover the undo.
    expect(await tool("undo_change_set")({ undo_token: applied.undo_token }, c)).toMatchObject({ status: "needs_approval", action: "undo" });
    expect(await approve(p.change_set_id, "undo")).toBe(200);
    expect((await tool("undo_change_set")({ undo_token: applied.undo_token }, c)).reversed).toHaveLength(1);
    // There was no cost for this product before, so undo removes the row the apply added.
    expect((await db.execute("SELECT COUNT(*) n FROM product_costs WHERE profile_id = '111'")).rows[0].n).toBe(0);
  });

  it("lets only one call apply or undo a change-set at a time", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const p = await tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: 0.9, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
    now += 31_000;
    const both = await Promise.allSettled([1, 2].map(() => tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c)));
    expect(both.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find(r => r.status === "rejected").reason.message).toMatch(/being applied/);
    expect(ads.writes).toHaveLength(1);
    const token = both.find(r => r.status === "fulfilled").value.undo_token;
    const undos = await Promise.allSettled([1, 2].map(() => tool("undo_change_set")({ account_ref: "test", undo_token: token }, c)));
    expect(undos.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(undos.find(r => r.status === "rejected").reason.message).toMatch(/being undone/);
  });

  it("checks writes Amazon didn't confirm, and keeps an undo that failed open for another try", async () => {
    let now = NOW;
    const a = fakeAds();
    const base = a.request.bind(a);
    let answer = "silent";
    a.request = async (method, path, opts) => {
      if (method !== "PUT") return base(method, path, opts);
      a.writes.push({ method, path, body: opts.body });
      if (answer === "silent") return { status: 207, data: { keywords: { success: [], error: [] } } };
      if (answer === "refuse") return { status: 207, data: { keywords: { success: [], error: [{ index: 0, errors: [{ errorType: "x", message: "busy" }] }] } } };
      return { status: 207, data: { keywords: { success: [{ index: 0, keywordId: "k1" }], error: [] } } };
    };
    const c = createContext({ env: ENV, db, ads: a, now: () => now });
    const setBid = async bid => {
      const p = await tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: bid, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
      now += 31_000;
      return p.change_set_id;
    };
    const k1Bid = bid => { a.lists["/sp/keywords/list"] = { keywords: LISTS["/sp/keywords/list"].keywords.map(k => (k.keywordId === "k1" ? { ...k, bid } : k)) }; };
    // No answer for the item, and the bid hasn't moved: not failed, since Amazon may still apply it.
    // It stays unconfirmed, with an undo token; undo finds it still unchanged, which doesn't prove
    // Amazon won't apply it, so it goes to a person to check rather than being closed as not applied.
    const missed = await tool("apply_change_set")({ account_ref: "test", change_set_id: await setBid(0.9) }, c);
    expect(missed.failed).toEqual([]);
    expect(missed.unconfirmed).toEqual([expect.objectContaining({ id: "k1", reason: "Sent without an answer from Amazon, and the change isn't in place yet." })]);
    const settled = await tool("undo_change_set")({ account_ref: "test", undo_token: missed.undo_token }, c);
    expect(settled).toMatchObject({ status: "done", still_to_reverse: 0, not_applied: [] });
    expect(settled.needs_review).toEqual([expect.objectContaining({ id: "k1", reason: expect.stringMatching(/may still apply/) })]);
    expect(a.writes).toHaveLength(1);
    // No answer, but the bid did move: applied, and undo can reverse it.
    const id = await setBid(0.8);
    a.request = (orig => async (method, path, opts) => { const r = await orig(method, path, opts); if (method === "PUT") k1Bid(0.8); return r; })(a.request);
    const took = await tool("apply_change_set")({ account_ref: "test", change_set_id: id }, c);
    expect(took.applied).toEqual([expect.objectContaining({ id: "k1", reason: "Sent without an answer from Amazon, and the change is in place." })]);
    // The undo's write is refused: the set stays applied and the same token tries again.
    a.request = async (method, path, opts) => {
      if (method !== "PUT") return base(method, path, opts);
      a.writes.push({ method, path, body: opts.body });
      if (answer === "refuse") return { status: 207, data: { keywords: { success: [], error: [{ index: 0, errors: [{ errorType: "x", message: "busy" }] }] } } };
      k1Bid(opts.body.keywords[0].bid);
      return { status: 207, data: { keywords: { success: [{ index: 0, keywordId: "k1" }], error: [] } } };
    };
    answer = "refuse";
    const first = await tool("undo_change_set")({ account_ref: "test", undo_token: took.undo_token }, c);
    expect(first).toMatchObject({ status: "partly_done", still_to_reverse: 1 });
    expect(first.failed).toHaveLength(1);
    answer = "accept";
    const second = await tool("undo_change_set")({ account_ref: "test", undo_token: took.undo_token }, c);
    expect(second).toMatchObject({ status: "done", still_to_reverse: 0 });
    expect(second.reversed).toEqual([expect.objectContaining({ id: "k1" })]);
    expect(a.writes.at(-1).body).toEqual({ keywords: [{ keywordId: "k1", bid: 1.2 }] });
    // Asking again (say the answer was lost) gives the recorded outcome and sends nothing.
    const writes = a.writes.length;
    expect(await tool("undo_change_set")({ account_ref: "test", undo_token: took.undo_token }, c)).toMatchObject({ status: "already_undone", reversed: [expect.objectContaining({ id: "k1" })] });
    expect(a.writes).toHaveLength(writes);
  });

  it("won't undo a product cost that changed again since the apply", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const set = async cost => {
      const p = await tool("propose_product_cost_changes")({ account_ref: "test", changes: [{ asin: "B0AAAAAAAA", production_cost: cost }] }, c);
      now += 31_000;
      return tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    };
    const older = await set(8.5);
    await set(9);
    const undone = await tool("undo_change_set")({ account_ref: "test", undo_token: older.undo_token }, c);
    expect(undone.skipped).toEqual([expect.objectContaining({ asin: "B0AAAAAAAA", reason: "The cost changed since the preview." })]);
    expect((await db.execute("SELECT production_cost FROM product_costs WHERE profile_id = '222'")).rows[0].production_cost).toBe(9);
  });
});

describe("third review round", () => {
  const signedIn = { cookie: `sp_session=${createSessionToken(SECRET)}` };

  it("leaves Display spend unassigned when every ad of the group was archived before the range", async () => {
    const c = createContext({ env: ENV, db, now: () => NOW, ads: fakeAds({ "/sd/productAds/extended": [
      { adId: "x2", campaignId: "sdc", adGroupId: "sdg", asin: "B0BBBBBBBB", sku: "SKU-2", state: "archived", creationDate: Date.UTC(2026, 5, 1), lastUpdatedDate: Date.UTC(2026, 8, 1) }] }) });
    await storeWindow(db, { profileId: "111", product: "SD_TARGETING", start: "2026-11-12", end: "2026-11-12", syncedAt: "t", rows: [{ date: "2026-11-12", campaignId: "sdc", adGroupId: "sdg", targetId: "t1", campaignName: "SD",
      adGroupName: "SD group", target: "views", matchType: "", kind: "target", bid: null, topShare: null, impressions: 100, clicks: 4, cost: 10, orders: 1, units: 1, sales: 20, ordersClick: 1, unitsClick: 1, salesClick: 20 }] });
    const out = await tool("get-product-ads")({ profile_id: "shaisab", start_date: "2026-11-01", end_date: "2026-11-30", include_archived: true }, c);
    expect(asRows(out).find(r => r.product_ad_id === "x2")).toMatchObject({ cost: 0 });
    expect(out.notes.join(" ")).toMatch(/\$10\.00 of Display spend .* no row carries it/);
  });

  it("says scoped ad-type totals leave out spend no product row can carry", async () => {
    await storeWindow(db, { profileId: "111", product: "SD_TARGETING", start: "2026-11-12", end: "2026-11-12", syncedAt: "t", rows: [{ date: "2026-11-12", campaignId: "sdc", adGroupId: "nobody", targetId: "t1", campaignName: "SD",
      adGroupName: "SD group", target: "views", matchType: "", kind: "target", bid: null, topShare: null, impressions: 100, clicks: 4, cost: 7, orders: 0, units: 0, sales: 0, ordersClick: 0, unitsClick: 0, salesClick: 0 }] });
    const scoped = await tool("get_ads_performance")({ start_date: "2026-11-01", end_date: "2026-11-30", asin_list: ["B0AAAAAAAA"] }, ctx);
    expect(scoped.notes.join(" ")).toMatch(/\$7\.00, account-wide.*neither their rows nor the ad-type totals/);
    const all = await tool("get_ads_performance")({ start_date: "2026-11-01", end_date: "2026-11-30" }, ctx);
    expect(all.notes.join(" ")).toMatch(/in the ad-type totals but no ASIN row/);
  });

  it("checks exact coverage per product of the family, so one child's keyword doesn't hide another's gap", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 'B0PPPPPPPP', 't')",
      "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, updated_at) VALUES ('111', 'B0BBBBBBBB', 'SKU-2', 'B0PPPPPPPP', 't')",
    ], "write");
    const c = createContext({ env: ENV, db, now: () => NOW, ads: fakeAds({
      "/sp/adGroups/list": { adGroups: [{ adGroupId: "g1", campaignId: "c1", name: "Exact", state: "ENABLED", defaultBid: 0.7 }, { adGroupId: "g2", campaignId: "c1", name: "Child B", state: "ENABLED", defaultBid: 0.7 }] },
      "/sp/productAds/list": { productAds: [{ adId: "a1", campaignId: "c1", adGroupId: "g1", asin: "B0AAAAAAAA", sku: "SKU-1", state: "ENABLED" }, { adId: "a2", campaignId: "c1", adGroupId: "g2", asin: "B0BBBBBBBB", sku: "SKU-2", state: "ENABLED" }] },
    }) });
    // "jump rope" sells for child B through a broad keyword; only child A's ad group has the exact keyword.
    const row = { date: "2026-11-25", campaignId: "c1", adGroupId: "g2", impressions: 100, clicks: 5, cost: 2, orders: 1, units: 1, sales: 25, orders14: 1, units14: 1, sales14: 25, term: "jump rope", keywordId: "k5", keyword: "rope", matchType: "BROAD", campaignName: "Exact campaign", adGroupName: "Child B" };
    await storeWindow(db, { profileId: "111", product: "SP_SEARCH", start: "2026-11-25", end: "2026-11-25", syncedAt: "t", rows: [row], detailRows: [row] });
    const out = await tool("get_next_move")({ asin: "B0PPPPPPPP", end_date: "2026-11-30" }, c);
    expect(out.ActionPlan).toEqual(expect.arrayContaining([expect.objectContaining({ do: "HARVEST", item: "jump rope" })]));
  });

  it("checks only the first 20 products of asin_list for exact coverage", async () => {
    const asins = Array.from({ length: 21 }, (_, i) => `B0Y${String(i).padStart(7, "0")}`);
    await db.execute("INSERT INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_volume, impressions_total, impressions_asin, clicks_total, clicks_asin, purchases_total, purchases_asin) VALUES ('111', 'WEEK', '2026-11-15', '2026-11-21', ?, 'speed rope', 900, 1000, 50, 100, 5, 10, 1)", [asins[20]]);
    const out = await tool("get_ppc_exact_coverage")({ start_date: "2026-11-01", end_date: "2026-11-30", asin_list: asins }, ctx);
    expect(out.AsinList).toHaveLength(20);
    expect(out.Results.map(r => r.Query)).not.toContain("speed rope");
  });

  it("lists the stock section as skipped in the audit when there is no stock snapshot", async () => {
    const out = await tool("run_account_audit")({}, ctx);
    expect(out.sections_skipped).toEqual(expect.arrayContaining([expect.objectContaining({ section: "stockout_while_spending", reason: expect.stringMatching(/No stock snapshot/) })]));
    expect(out.sections.stockout_while_spending).toBeNull();
  });

  it("counts a day whose sales report failed as missing", async () => {
    await salesDay("2026-11-25", [["B0AAAAAAAA", 1, 25]], 30);
    await db.execute("INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts) VALUES ('111', 'GET_SALES_AND_TRAFFIC_REPORT', 'DAY', '2026-11-26', '2026-11-26', 'failed', 't', 1)");
    const out = await tool("get_sales_data")({ start_date: "2026-11-25", end_date: "2026-11-26" }, ctx);
    expect(out.ASINs[0]).toMatchObject({ TotalSessions: null, SessionDaysAvailable: 1 });
  });

  it("writes a cost only if it is still as previewed, in cents, and leaves one that appeared since alone", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const p = await tool("propose_product_cost_changes")({ account_ref: "test", changes: [{ asin: "B0AAAAAAAA", production_cost: 8.499 }, { asin: "B0BBBBBBBB", production_cost: 3 }] }, c);
    expect(p.change_set[0].new.production_cost).toBe(8.5);
    // Someone enters a cost for the second product after the preview.
    await db.execute("INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('222', 'B0BBBBBBBB', '', '', 4, NULL, 't')");
    now += 31_000;
    const out = await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    expect(out.applied.map(i => i.asin)).toEqual(["B0AAAAAAAA"]);
    expect(out.skipped).toEqual([expect.objectContaining({ asin: "B0BBBBBBBB", reason: "The cost changed since the preview." })]);
    expect((await db.execute("SELECT asin, production_cost FROM product_costs WHERE profile_id = '222' ORDER BY asin")).rows.map(r => [r.asin, r.production_cost])).toEqual([["B0AAAAAAAA", 8.5], ["B0BBBBBBBB", 4]]);
    expect((await db.execute("SELECT COUNT(*) n FROM mcp_change_log WHERE profile_id = '222' AND entity_id = 'B0BBBBBBBB'")).rows[0].n).toBe(0);
  });

  it("stops sending as soon as another call takes the change-set over", async () => {
    let now = NOW;
    let takeOver = false;
    const proxied = new Proxy(db, { get(target, key) {
      if (key === "batch") return async (stmts, mode) => {
        const out = await target.batch(stmts, mode);
        if (takeOver && stmts.some(s => String(s.sql ?? s).includes("mcp_change_log"))) { takeOver = false; await target.execute("UPDATE mcp_change_sets SET claim_id = 'someone-else'"); }
        return out;
      };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const c = createContext({ env: ENV, db: proxied, ads, now: () => now });
    const p = await tool("propose_product_cost_changes")({ account_ref: "test", changes: [{ asin: "B0AAAAAAAA", production_cost: 5 }, { asin: "B0BBBBBBBB", production_cost: 6 }] }, c);
    now += 31_000;
    takeOver = true;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c)).rejects.toThrow(/Another call took over/);
    expect((await db.execute("SELECT asin FROM product_costs WHERE profile_id = '222'")).rows.map(r => r.asin)).toEqual(["B0AAAAAAAA"]);
  });

  it("saves a rule package in one go, and runs an interrupted one again", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const ok = await tool("build_rule_package")({ package: { title: "t", definitions: [{ action: "Create", key: "Criteria:new-c", fields: { Name: "10 clicks", MinClicks: 10 } }], assignments: [] } }, c);
    now += 31_000;
    expect(await approve(ok.applyHere.changeSetId)).toBe(200);
    // An apply that was cut off before its transaction committed left nothing behind.
    await db.execute({ sql: "UPDATE mcp_change_sets SET status = 'interrupted', claimed_at = '2026-01-01T00:00:00Z', claim_id = 'old' WHERE id = ?", args: [ok.applyHere.changeSetId] });
    const done = await tool("apply_change_set")({ change_set_id: ok.applyHere.changeSetId }, c);
    expect(done).toMatchObject({ status: "done", recovered: true });
    expect((await db.execute("SELECT COUNT(*) n FROM mcp_rules WHERE profile_id = '111'")).rows[0].n).toBe(1);
  });

  it("shows every item of a change-set on its approval page", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const changes = Array.from({ length: 60 }, (_, i) => ({ asin: `B0X${String(i).padStart(7, "0")}`, production_cost: 1 + i }));
    const p = await tool("propose_product_cost_changes")({ changes }, c);
    const html = await (await approvalPage(new Request(`https://app.test/api/approve?change_set_id=${p.change_set_id}`, { headers: signedIn }), { env: { ...ENV, SESSION_SECRET: SECRET }, db })).text();
    expect(html).toContain("60 item(s)");
    expect(html).toContain("B0X0000059");
  });

  it("undoes negatives only by the id Amazon gave them, never by their text", async () => {
    let now = NOW;
    const a = fakeAds();
    const base = a.request.bind(a);
    a.request = async (method, path, opts) => {
      if (method === "POST" && path === "/sp/negativeKeywords") {
        a.writes.push({ method, path, body: opts.body });
        return { status: 207, data: { negativeKeywords: { success: opts.body.negativeKeywords.map((_, index) => ({ index, negativeKeywordId: `nk${index + 1}` })), error: [] } } };
      }
      return base(method, path, opts);
    };
    const c = createContext({ env: ENV, db, ads: a, now: () => now });
    // A wasted search term on the test account.
    const term = { date: "2026-11-10", campaignId: "c1", adGroupId: "g1", impressions: 100, clicks: 6, cost: 6, orders: 0, units: 0, sales: 0, orders14: 0, units14: 0, sales14: 0, term: "free rope", keywordId: "k2", keyword: "battle rope", matchType: "BROAD", campaignName: "Exact campaign", adGroupName: "Exact" };
    await storeWindow(db, { profileId: "222", product: "SP_SEARCH", start: "2026-11-10", end: "2026-11-10", syncedAt: "t", rows: [term], detailRows: [term] });
    const p = await tool("propose_negative_keywords")({ account_ref: "test", end_date: "2026-11-30" }, c);
    expect(p.change_set.map(i => i.term)).toContain("free rope");
    now += 31_000;
    const applied = await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    expect(applied.applied[0]).toMatchObject({ term: "free rope", negative_id: "nk1" });
    // Its own negative is gone; another one with the same text exists. That one is left alone.
    a.lists["/sp/negativeKeywords/list"] = { negativeKeywords: [...LISTS["/sp/negativeKeywords/list"].negativeKeywords, { keywordId: "someone-elses", campaignId: "c1", adGroupId: "g1", keywordText: "free rope", matchType: "NEGATIVE_EXACT", state: "ENABLED" }] };
    const undone = await tool("undo_change_set")({ account_ref: "test", undo_token: applied.undo_token }, c);
    expect(undone.reversed).toEqual([expect.objectContaining({ term: "free rope", reason: "Already gone." })]);
    expect(a.writes.filter(w => w.path.endsWith("/delete"))).toEqual([]);
  });
});

describe("fourth review round", () => {
  const signedIn = { cookie: `sp_session=${createSessionToken(SECRET)}` };
  const pageEnv = { ...ENV, SESSION_SECRET: SECRET };

  it("shows a rule package's definitions and assignments on its approval page", async () => {
    const c = createContext({ env: ENV, db, ads, now: () => NOW });
    const ok = await tool("build_rule_package")({ package: { title: "t", definitions: [{ action: "Create", key: "Criteria:new-c", fields: { Name: "10 clicks", MinClicks: 10 } },
      { action: "Create", key: "Bidding:new-b", fields: { Name: "toward 40%", CriteriaProfileId: "Criteria:new-c", TargetACOS: 40 } }],
    assignments: [{ slot: "Bidding", action: "Add", selector: { matchType: "mixed" }, references: ["Bidding:new-b"] }] } }, c);
    const res = await approvalPage(new Request(`https://app.test/api/approve?change_set_id=${ok.applyHere.changeSetId}`, { headers: signedIn }), { env: pageEnv, db });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("2 definition(s)");
    expect(html).toContain("1 assignment(s)");
    expect(html).toContain("toward 40%");
  });

  it("notes the comparison period's unassigned Display spend with its own dates", async () => {
    const c = createContext({ env: ENV, db, now: () => NOW, ads: fakeAds({ "/sd/productAds/extended": [] }) });
    const sd = (date, cost) => ({ date, campaignId: "sdc", adGroupId: "sdg", targetId: "t1", campaignName: "SD", adGroupName: "SD group", target: "views", matchType: "", kind: "target", bid: null, topShare: null,
      impressions: 100, clicks: 4, cost, orders: 0, units: 0, sales: 0, ordersClick: 0, unitsClick: 0, salesClick: 0 });
    await storeWindow(db, { profileId: "111", product: "SD_TARGETING", start: "2026-10-12", end: "2026-10-12", syncedAt: "t", rows: [sd("2026-10-12", 4)] });
    const out = await tool("get-product-ads")({ profile_id: "shaisab", start_date: "2026-11-01", end_date: "2026-11-30", p_start_date: "2026-10-01", p_end_date: "2026-10-31" }, c);
    expect(out.notes.join(" ")).toMatch(/\$4\.00 of Display spend in the comparison period \(2026-10-01 to 2026-10-31\)/);
  });

  it("records each batch's outcome, negative ids included, as soon as Amazon answers", async () => {
    let now = NOW;
    const a = fakeAds();
    const base = a.request.bind(a);
    a.request = async (method, path, opts) => (method === "POST" && path === "/sp/negativeKeywords"
      ? { status: 207, data: { negativeKeywords: { success: opts.body.negativeKeywords.map((_, index) => ({ index, negativeKeywordId: `nk${index + 1}` })), error: [] } } }
      : base(method, path, opts));
    const seen = [];
    const watched = new Proxy(db, { get(target, key) {
      if (key === "batch") return async (stmts, mode) => {
        // When the change log is written, the item's outcome and id must already be recorded.
        if (stmts.some(s => String(s.sql ?? s).includes("INSERT INTO mcp_change_log"))) seen.push(...(await target.execute("SELECT status, detail FROM mcp_change_items WHERE phase = 'apply'")).rows);
        return target.batch(stmts, mode);
      };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const c = createContext({ env: ENV, db: watched, ads: a, now: () => now });
    const term = { date: "2026-11-10", campaignId: "c1", adGroupId: "g1", impressions: 100, clicks: 6, cost: 6, orders: 0, units: 0, sales: 0, orders14: 0, units14: 0, sales14: 0, term: "free rope", keywordId: "k2", keyword: "battle rope", matchType: "BROAD", campaignName: "Exact campaign", adGroupName: "Exact" };
    await storeWindow(db, { profileId: "222", product: "SP_SEARCH", start: "2026-11-10", end: "2026-11-10", syncedAt: "t", rows: [term], detailRows: [term] });
    const p = await tool("propose_negative_keywords")({ account_ref: "test", end_date: "2026-11-30" }, c);
    now += 31_000;
    await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    expect(seen).toEqual([expect.objectContaining({ status: "applied", detail: expect.stringContaining('"negative_id":"nk1"') })]);
  });

  it("keeps an undo item whose value can't be read open, rather than sending it for review", async () => {
    let now = NOW;
    const a = fakeAds();
    const base = a.request.bind(a);
    let listsDown = false;
    a.request = async (method, path, opts) => {
      if (listsDown && path.startsWith("/sp/keywords/list")) return { status: 500, data: {} };
      if (method === "PUT") { a.writes.push({ method, path }); listsDown = true; return { status: 207, data: { keywords: { success: [], error: [] } } }; }
      return base(method, path, opts);
    };
    const c = createContext({ env: ENV, db, ads: a, now: () => now });
    const p = await tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: 0.9, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
    now += 31_000;
    const applied = await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    expect(applied.unconfirmed).toHaveLength(1);
    const undone = await tool("undo_change_set")({ account_ref: "test", undo_token: applied.undo_token }, c);
    expect(undone).toMatchObject({ status: "partly_done", still_to_reverse: 1, needs_review: [] });
  });

  it("rounds costs to cents on the decimal value, and sees an unchanged cent value as no change", async () => {
    const c = createContext({ env: ENV, db, ads, now: () => NOW });
    const p = await tool("propose_product_cost_changes")({ account_ref: "test", changes: [{ asin: "B0AAAAAAAA", production_cost: 1.005 }] }, c);
    expect(p.change_set[0].new.production_cost).toBe(1.01);
    await db.execute("INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('222', 'B0BBBBBBBB', '', '', 1.01, NULL, 't')");
    const same = await tool("propose_product_cost_changes")({ account_ref: "test", changes: [{ asin: "B0BBBBBBBB", production_cost: 1.01 }] }, c);
    expect(same.change_set).toEqual([]);
    expect(same.Skipped).toEqual([expect.objectContaining({ reason: "Nothing would change." })]);
  });

  it("doesn't count an exact keyword as serving a product whose ad in that group is archived", async () => {
    const archivedAd = fakeAds({ "/sp/productAds/list": { productAds: [{ adId: "a1", campaignId: "c1", adGroupId: "g1", asin: "B0AAAAAAAA", sku: "SKU-1", state: "ARCHIVED" }] },
      "/sp/keywords/list": { keywords: [...LISTS["/sp/keywords/list"].keywords, { keywordId: "k7", campaignId: "c1", adGroupId: "g1", keywordText: "blue jump rope", matchType: "EXACT", state: "ENABLED", bid: 1 }] } });
    const c = createContext({ env: ENV, db, ads: archivedAd, now: () => NOW });
    const cov = await tool("get_ppc_exact_coverage")({ start_date: "2026-11-01", end_date: "2026-11-30", asin_list: ["B0AAAAAAAA"], query_list: ["jump rope"] }, c);
    expect(cov.Results[0]).toMatchObject({ Query: "jump rope", HasExactMatch: true, ExactMatchServing: false, PPCSignal: "not_serving" });
    // Harvest: "blue jump rope" sells through the broad keyword; its exact keyword's ad group no longer advertises the product.
    const harvest = await tool("get_search_term_keyword_analysis")({ start_date: "2026-11-01", end_date: "2026-11-30", mode: "harvest", result_mode: "raw" }, c);
    expect(harvest.opps.map(o => o.metrics.SearchTerm)).toContain("blue jump rope");
  });

  it("tells a missing price or fee estimate apart from missing unit costs", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 25, 3.75, NULL, 0, 25, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 4, 0, 't')",
    ], "write");
    const out = await tool("get_ppc_exact_coverage")({ start_date: "2026-11-01", end_date: "2026-11-30", asin_list: ["B0AAAAAAAA"], query_list: ["jump rope"] }, ctx);
    expect(out.Results[0].AdEconomics.Verdict).toBe("price_or_fees_unknown");
    const ads2 = await tool("get_ads_performance")({ start_date: "2026-11-01", end_date: "2026-11-30", mode: "raw" }, ctx);
    expect(ads2.opps[0].metrics.ProfitMargin).toBe("unknown (price or Amazon fees not known yet)");
  });

  it("uses the unit cost in force on each sale day, and reports ad spend on products without costs", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 20, 3, 5, 0, 20, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 2, 0, 't')",
      // A dated cost for the last three days of the recent window.
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '2026-11-28', '2026-11-30', 7, 0, 't')",
    ], "write");
    for (let d = 17; d <= 30; d++) await salesDay(`2026-11-${d}`, d === 25 || d === 29 ? [["B0AAAAAAAA", 1, 20]] : []);
    // Ad spend on a product with no costs, in the recent window.
    await storeWindow(db, { profileId: "111", product: "SP", start: "2026-11-26", end: "2026-11-26", syncedAt: "t", rows: [spDay("2026-11-26", "c1", "B0CCCCCCCC", 3)] });
    const out = await tool("explain_metric_change")({ metric: "profit", end_date: "2026-11-30", window_days: 7 }, ctx);
    // 11-25: 20 - 3 fees - 5 FBA - 2 cost = 10; 11-29 (dated cost 7): 20 - 3 - 5 - 7 = 5.
    expect(out.drivers[0]).toMatchObject({ after: 15 });
    expect(out.profitCoverage).toMatchObject({ recentAdSpendLeftOut: 3, complete: false });
  });

  it("gives no relative change when this period's sales are unknown", async () => {
    await salesDay("2026-11-05", [["B0AAAAAAAA", 2, 50]]);
    const out = await tool("get-total-acos")({ profile_id: "shaisab", start_date: "2026-11-21", end_date: "2026-11-30", p_start_date: "2026-11-01", p_end_date: "2026-11-20" }, ctx);
    expect(out.summary).toMatchObject({ total_sales: null, r_total_sales: null });
    expect(out.account).toMatchObject({ total_sales: null, r_total_sales: null });
  });

  it("leaves a single-period SQP summary unknown when an asked-for ASIN isn't covered", async () => {
    await db.execute("INSERT INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_volume, impressions_total, impressions_asin, clicks_total, clicks_asin, purchases_total, purchases_asin) VALUES ('111', 'WEEK', '2026-11-22', '2026-11-28', 'B0AAAAAAAA', 'jump rope', 500, 1000, 50, 100, 5, 10, 1)");
    const out = await tool("get-search-query-performance")({ profile_id: "shaisab", asins: ["B0BBBBBBBB"] }, ctx);
    expect(out.summary.search_query_volume).toBeNull();
    expect(out.notes.join(" ")).toMatch(/isn't covered for every ASIN/);
  });

  it("saves a multi-rule package whole or not at all", async () => {
    let now = NOW;
    let failOnce = true;
    const flaky = new Proxy(db, { get(target, key) {
      if (key === "transaction") return async mode => {
        const tx = await target.transaction(mode);
        let inserts = 0;
        return new Proxy(tx, { get(t2, k2) {
          if (k2 === "execute") return async stmt => {
            if (String(stmt?.sql ?? stmt).startsWith("INSERT INTO mcp_rules") && ++inserts === 2 && failOnce) { failOnce = false; throw new Error("connection reset"); }
            return t2.execute(stmt);
          };
          const v = t2[k2];
          return typeof v === "function" ? v.bind(t2) : v;
        } });
      };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const c = createContext({ env: ENV, db: flaky, ads, now: () => now });
    const pkg = await tool("build_rule_package")({ account_ref: "test", package: { title: "t", definitions: [{ action: "Create", key: "Criteria:new-a", fields: { Name: "a", MinClicks: 10 } }, { action: "Create", key: "Criteria:new-b", fields: { Name: "b", MinClicks: 20 } }], assignments: [] } }, c);
    now += 31_000;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: pkg.applyHere.changeSetId }, c)).rejects.toThrow(/saved in one go/);
    expect((await db.execute("SELECT COUNT(*) n FROM mcp_rules")).rows[0].n).toBe(0);
    expect((await tool("apply_change_set")({ account_ref: "test", change_set_id: pkg.applyHere.changeSetId }, c)).status).toBe("done");
    expect((await db.execute("SELECT name FROM mcp_rules ORDER BY name")).rows.map(r => r.name)).toEqual(["a", "b"]);
  });

  it("refuses a rule package whose rules changed since its preview", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const first = await tool("build_rule_package")({ account_ref: "test", package: { title: "t", definitions: [{ action: "Create", key: "Criteria:new-a", fields: { Name: "a", MinClicks: 10 } }], assignments: [] } }, c);
    now += 31_000;
    await tool("apply_change_set")({ account_ref: "test", change_set_id: first.applyHere.changeSetId }, c);
    const id = Number((await db.execute("SELECT id FROM mcp_rules")).rows[0].id);
    const update = await tool("build_rule_package")({ account_ref: "test", package: { title: "t", definitions: [{ action: "Update", key: `Criteria:${id}`, fields: { Name: "a2", MinClicks: 12 } }], assignments: [] } }, c);
    // Someone edits the rule after the preview.
    await db.execute({ sql: "UPDATE mcp_rules SET name = 'edited', updated_at = '2026-12-02T21:00:00Z' WHERE id = ?", args: [id] });
    now += 31_000;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: update.applyHere.changeSetId }, c)).rejects.toThrow(/edited since its preview/);
    expect((await db.execute("SELECT name FROM mcp_rules")).rows[0].name).toBe("edited");
    expect((await db.execute({ sql: "SELECT status FROM mcp_change_sets WHERE id = ?", args: [update.applyHere.changeSetId] })).rows[0].status).toBe("stale");
  });
});

describe("review threads on the rule basis, profit and undo", () => {
  const pkg = (c, definitions, assignments = []) => tool("build_rule_package")({ account_ref: "test", package: { title: "t", definitions, assignments } }, c);

  it("refuses deleting a rule that was assigned somewhere else since the preview", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const made = await pkg(c, [{ action: "Create", key: "Criteria:new-c", fields: { Name: "10 clicks", MinClicks: 10 } }, { action: "Create", key: "Bidding:new-b", fields: { Name: "b", CriteriaProfileId: "Criteria:new-c", TargetACOS: 40 } }]);
    now += 31_000;
    await tool("apply_change_set")({ account_ref: "test", change_set_id: made.applyHere.changeSetId }, c);
    const rule = (await db.execute("SELECT id FROM mcp_rules WHERE kind = 'Bidding'")).rows[0].id;
    const del = await pkg(c, [{ action: "Delete", key: `Bidding:${rule}` }]);
    // Another package assigns the rule to an ad group after this preview; the rule itself is untouched.
    await db.execute({ sql: "INSERT INTO mcp_rule_assignments (profile_id, slot, ad_product, campaign_id, ad_group_id, rule_id, assigned_at) VALUES ('222', 'Bidding', 'SP', 'c1', 'g1', ?, 't')", args: [rule] });
    now += 31_000;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: del.applyHere.changeSetId }, c)).rejects.toThrow(/edited since its preview/);
    expect((await db.execute("SELECT COUNT(*) n FROM mcp_rule_assignments")).rows[0].n).toBe(1);
  });

  it("takes a package's basis from the same snapshot its plan was built from", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const made = await pkg(c, [{ action: "Create", key: "Criteria:new-c", fields: { Name: "a", MinClicks: 10 } }]);
    now += 31_000;
    await tool("apply_change_set")({ account_ref: "test", change_set_id: made.applyHere.changeSetId }, c);
    const id = Number((await db.execute("SELECT id FROM mcp_rules")).rows[0].id);
    // Someone edits the rule right after the preview reads it, while the preview is still running.
    let edit = true;
    const racing = new Proxy(db, { get(target, key) {
      if (key === "batch") return async (stmts, mode) => {
        const out = await target.batch(stmts, mode);
        if (edit && stmts.some(s => String(s.sql ?? s).includes("FROM mcp_rules WHERE profile_id"))) {
          edit = false;
          await target.execute({ sql: "UPDATE mcp_rules SET fields = '{\"Name\":\"a\",\"MinClicks\":99}', updated_at = '2026-12-02T20:00:05Z' WHERE id = ?", args: [id] });
        }
        return out;
      };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const rc = createContext({ env: ENV, db: racing, ads, now: () => now });
    const update = await pkg(rc, [{ action: "Update", key: `Criteria:${id}`, fields: { Name: "renamed" } }]);
    now += 31_000;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: update.applyHere.changeSetId }, c)).rejects.toThrow(/edited since its preview/);
    expect(JSON.parse((await db.execute("SELECT fields FROM mcp_rules")).rows[0].fields).MinClicks).toBe(99);
  });

  it("counts profit incomplete when any unit is left out, however small a share", async () => {
    await db.batch([
      "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 20, 3, 5, 0, 20, 't')",
      "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES ('111', 'B0AAAAAAAA', '', '', 2, 0, 't')",
    ], "write");
    for (let d = 17; d <= 30; d++) await salesDay(`2026-11-${d}`, d === 27 ? [["B0AAAAAAAA", 200000, 4000000], ["B0DDDDDDDD", 1, 20]] : []);
    const out = await tool("explain_metric_change")({ metric: "profit", end_date: "2026-11-30", window_days: 7 }, ctx);
    expect(out.profitCoverage).toMatchObject({ recentUnitsWithCostsPercent: 100, recentUnitsLeftOut: 1, complete: false });
  });
});

describe("architecture review: rule deletions and unanswered reversals", () => {
  const pkg = (c, definitions, assignments = []) => tool("build_rule_package")({ account_ref: "test", package: { title: "t", definitions, assignments } }, c);
  const signedIn = { cookie: `sp_session=${createSessionToken(SECRET)}` };
  const pageEnv = { ...ENV, SESSION_SECRET: SECRET };
  const biddingRule = async (c, advance) => {
    const made = await pkg(c, [{ action: "Create", key: "Criteria:new-c", fields: { Name: "10 clicks", MinClicks: 10 } }, { action: "Create", key: "Bidding:new-b", fields: { Name: "b", CriteriaProfileId: "Criteria:new-c", TargetACOS: 40 } }]);
    advance();
    await tool("apply_change_set")({ account_ref: "test", change_set_id: made.applyHere.changeSetId }, c);
    return Number((await db.execute("SELECT id FROM mcp_rules WHERE kind = 'Bidding'")).rows[0].id);
  };
  const assign = (rule, adGroupId) => db.execute({ sql: "INSERT INTO mcp_rule_assignments (profile_id, slot, ad_product, campaign_id, ad_group_id, rule_id, assigned_at) VALUES ('222', 'Bidding', 'SP', 'c1', ?, ?, 't')", args: [adGroupId, rule] });

  it("lists every assignment a deleted rule takes with it, in the preview and on the approval page", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const rule = await biddingRule(c, () => { now += 31_000; });
    await assign(rule, "g1");
    await assign(rule, "g2");
    // The package removes the rule from g1 only; deleting it drops its g2 assignment too.
    const del = await pkg(c, [{ action: "Delete", key: `Bidding:${rule}` }], [{ slot: "Bidding", action: "Remove", adGroupIds: ["g1"], references: [`Bidding:${rule}`] }]);
    expect(del.status).toBe("ok");
    expect(del.review.removedWithDeletedRules).toEqual([
      { rule: `Bidding:${rule}`, slot: "Bidding", adProduct: "SP", campaignId: "c1", adGroupId: "g1" },
      { rule: `Bidding:${rule}`, slot: "Bidding", adProduct: "SP", campaignId: "c1", adGroupId: "g2" }]);
    const html = await (await approvalPage(new Request(`https://app.test/api/approve?change_set_id=${del.applyHere.changeSetId}`, { headers: signedIn }), { env: pageEnv, db })).text();
    expect(html).toContain("2 assignment(s) removed with deleted rules");
    expect(html).toContain("&quot;adGroupId&quot;: &quot;g2&quot;");
  });

  it("refuses a package that assigns a rule deleted since its preview", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const rule = await biddingRule(c, () => { now += 31_000; });
    const add = await pkg(c, [], [{ slot: "Bidding", action: "Add", adGroupIds: ["g1"], references: [`Bidding:${rule}`] }]);
    expect(add.status).toBe("ok");
    await db.execute({ sql: "DELETE FROM mcp_rules WHERE id = ?", args: [rule] });
    now += 31_000;
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: add.applyHere.changeSetId }, c)).rejects.toThrow(/edited since its preview/);
    expect((await db.execute({ sql: "SELECT status FROM mcp_change_sets WHERE id = ?", args: [add.applyHere.changeSetId] })).rows[0].status).toBe("stale");
    expect((await db.execute("SELECT COUNT(*) n FROM mcp_rule_assignments")).rows[0].n).toBe(0);
  });

  it("sends a reversal Amazon didn't answer to a person, rather than sending it again", async () => {
    let now = NOW;
    const a = fakeAds();
    const base = a.request.bind(a);
    const c = createContext({ env: ENV, db, ads: a, now: () => now });
    const p = await tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: 0.9, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
    now += 31_000;
    const applied = await tool("apply_change_set")({ account_ref: "test", change_set_id: p.change_set_id }, c);
    expect(applied.applied).toHaveLength(1);
    a.lists["/sp/keywords/list"] = { keywords: LISTS["/sp/keywords/list"].keywords.map(k => (k.keywordId === "k1" ? { ...k, bid: 0.9 } : k)) };
    // The reversal goes out and Amazon gives no answer for it; the applied bid still shows.
    a.request = async (method, path, opts) => {
      if (method !== "PUT") return base(method, path, opts);
      a.writes.push({ method, path, body: opts.body });
      return { status: 207, data: { keywords: { success: [], error: [] } } };
    };
    const first = await tool("undo_change_set")({ account_ref: "test", undo_token: applied.undo_token }, c);
    expect(first).toMatchObject({ status: "partly_done", still_to_reverse: 1 });
    const writes = a.writes.length;
    const second = await tool("undo_change_set")({ account_ref: "test", undo_token: applied.undo_token }, c);
    expect(second).toMatchObject({ status: "done", still_to_reverse: 0, reversed: [] });
    expect(second.needs_review).toEqual([expect.objectContaining({ id: "k1", reason: expect.stringMatching(/may still land/) })]);
    expect(a.writes).toHaveLength(writes);
  });
});

describe("architecture review: dangling rules and one writer per account", () => {
  const pkg = (c, definitions, assignments = []) => tool("build_rule_package")({ account_ref: "test", package: { title: "t", definitions, assignments } }, c);
  const setup = async c => {
    const made = await pkg(c, [{ action: "Create", key: "Criteria:new-c", fields: { Name: "10 clicks", MinClicks: 10 } }, { action: "Create", key: "Criteria:new-d", fields: { Name: "20 clicks", MinClicks: 20 } },
      { action: "Create", key: "Bidding:new-b", fields: { Name: "b", CriteriaProfileId: "Criteria:new-c", TargetACOS: 40 } }]);
    await tool("apply_change_set")({ account_ref: "test", change_set_id: made.applyHere.changeSetId }, c);
    const id = async (kind, name) => Number((await db.execute({ sql: "SELECT id FROM mcp_rules WHERE kind = ? AND name = ?", args: [kind, name] })).rows[0].id);
    return { c: await id("Criteria", "10 clicks"), d: await id("Criteria", "20 clicks"), b: await id("Bidding", "b") };
  };

  it("refuses at preview a package that deletes a rule something would still point to", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => (now += 31_000) });
    const ids = await setup(c);
    await db.execute({ sql: "INSERT INTO mcp_rule_assignments (profile_id, slot, ad_product, campaign_id, ad_group_id, rule_id, assigned_at) VALUES ('222', 'Bidding', 'SP', 'c1', 'g1', ?, 't')", args: [ids.b] });
    // Removed from g1 and added back in the same package that deletes it.
    const readd = await pkg(c, [{ action: "Delete", key: `Bidding:${ids.b}` }], [{ slot: "Bidding", action: "Remove", adGroupIds: ["g1"], references: [`Bidding:${ids.b}`] },
      { slot: "Bidding", action: "Add", selector: { matchType: "any" }, references: [`Bidding:${ids.b}`] }]);
    expect(readd.status).not.toBe("ok");
    expect(JSON.stringify(readd)).toContain(`assignments[1] assigns Bidding:${ids.b}, which this package deletes`);
    // A stored rule still uses the criteria being deleted.
    const criteria = await pkg(c, [{ action: "Delete", key: `Criteria:${ids.c}` }]);
    expect(criteria.status).not.toBe("ok");
    expect(JSON.stringify(criteria)).toContain(`Bidding:${ids.b} refers to Criteria:${ids.c}, which this package deletes`);
  });

  it("rolls the apply back if the saved setup would point to a deleted rule", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => (now += 31_000) });
    const ids = await setup(c);
    const del = await pkg(c, [{ action: "Delete", key: `Criteria:${ids.d}` }]);
    expect(del.status).toBe("ok");
    // After the preview, a rule the package doesn't touch is pointed at the criteria it deletes.
    await db.execute({ sql: "UPDATE mcp_rules SET fields = json_set(fields, '$.CriteriaProfileId', ?) WHERE id = ?", args: [`Criteria:${ids.d}`, ids.b] });
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: del.applyHere.changeSetId }, c)).rejects.toThrow(/reference\(s\) to deleted rules/);
    expect((await db.execute({ sql: "SELECT status FROM mcp_change_sets WHERE id = ?", args: [del.applyHere.changeSetId] })).rows[0].status).toBe("stale");
    expect((await db.execute({ sql: "SELECT COUNT(*) n FROM mcp_rules WHERE id = ?", args: [ids.d] })).rows[0].n).toBe(1);
  });

  it("applies one Amazon change-set at a time per account", async () => {
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const propose = bid => tool("propose_bid_changes")({ account_ref: "test", action_type: "set_bid", action_value: bid, ids: ["k1"], not_changed_in_days: 0, end_date: "2026-11-30" }, c);
    const first = await propose(0.9);
    const second = await propose(1.5);
    now += 31_000;
    // The first set is mid-apply: the second waits its turn and sends nothing.
    await db.execute({ sql: "UPDATE mcp_change_sets SET status = 'applying', claimed_at = ?, claim_id = 'other' WHERE id = ?", args: [new Date(now).toISOString(), first.change_set_id] });
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: second.change_set_id }, c)).rejects.toThrow(/Another change-set for this account is being applied or undone/);
    expect(ads.writes).toHaveLength(0);
    expect((await db.execute({ sql: "SELECT status FROM mcp_change_sets WHERE id = ?", args: [second.change_set_id] })).rows[0].status).toBe("preview");
    // A claim older than two minutes was cut off, so it no longer holds the turn.
    now += 3 * 60_000;
    const out = await tool("apply_change_set")({ account_ref: "test", change_set_id: second.change_set_id }, c);
    expect(out.applied).toHaveLength(1);
    expect(ads.writes).toHaveLength(1);
  });
});
