import { createClient } from "@libsql/client";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdsClient } from "../../server/amazon/ads.js";
import { storeWindow } from "../../server/ads/sync.js";
import { migrate } from "../../server/db.js";
import { createContext } from "../../server/mcp/context.js";
import { allTools } from "../../server/mcp/server.js";
import { updateSp } from "../../server/mcp/lib/writes.js";

// Tools run against an in-memory database and a fake Amazon Ads client: list endpoints answer
// with fixtures, writes are recorded. The real profile is 111, the test account 222.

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

function fakeAds() {
  const writes = [];
  return {
    writes,
    async request(method, path, { body } = {}) {
      const p = path.split("?")[0];
      if (LISTS[p]) return { status: 200, data: LISTS[p] };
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
    await expect(tool("apply_change_set")({ account_ref: "test", change_set_id: test.change_set_id }, c)).rejects.toThrow(/already applied/);
    // The fake lists still say 1.2, so the undo sees the bid drifted from 0.9 and skips it.
    const undone = await tool("undo_change_set")({ account_ref: "test", undo_token: applied.undo_token }, c);
    expect(undone.skipped).toHaveLength(1);
  });

  it("product costs are previewed with break-even before and after, and applied to Scale PPC's own data", async () => {
    await db.execute("INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES ('111', 'B0AAAAAAAA', 'SKU-1', 26, 3.9, 8, 0, 26, 't')");
    let now = NOW;
    const c = createContext({ env: ENV, db, ads, now: () => now });
    const p = await tool("propose_product_cost_changes")({ changes: [{ asin: "B0AAAAAAAA", production_cost: 8.5 }] }, c);
    expect(p.change_set[0]).toMatchObject({ break_even_before: null, break_even_after: 21.54 });
    now += 31_000;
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
    await tool("apply_change_set")({ change_set_id: ok.applyHere.changeSetId }, c);
    const setup = await tool("get_automation_setup")({ section: "ad_groups" }, c);
    expect(setup.ad_groups[0].directRules.Bidding).toEqual(["toward 40% (Bidding:2)"]);
    const sim = await tool("simulate_existing_bidding_rules")({ ad_group_ids: ["g1"] }, c);
    // k1: $50 over 20 clicks x 40% = $1.00; k2 sold nothing, so its cut stops at the 30% limit.
    expect(sim.rules[0].adGroups[0].changes).toEqual([expect.objectContaining({ id: "k1", oldBid: 1.2, newBid: 1 }), expect.objectContaining({ id: "k2", oldBid: 0.7, newBid: 0.49 })]);
  });
});
