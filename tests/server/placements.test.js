import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsGet } from "../../api/ads/keywords.js";
import { GET as searchTermsGet, PUT as searchTermsPut, DELETE as searchTermsDelete } from "../../api/ads/search-terms.js";
import { GET as trendGet } from "../../api/ads/trend.js";
import { refreshCampaignMetadata } from "../../server/ads/campaign-metadata.js";
import { normalizePlacements, reportSpec, storeWindow, syncAds } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const PROFILE = "profile-1";
const SECRET = "session-secret";
const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { ...(init.headers || {}), cookie: `${SESSION_COOKIE}=${createSessionToken(SECRET)}` },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("placement sync and metadata", () => {
  it("builds placement report specs and normalizes SP and SB placement rows", () => {
    const spSpec = reportSpec("SP_PLACEMENT", { start: "2026-11-01", end: "2026-11-10" });
    expect(spSpec.configuration).toMatchObject({
      adProduct: "SPONSORED_PRODUCTS",
      reportTypeId: "spCampaigns",
      groupBy: ["campaign", "campaignPlacement"],
    });
    const sbSpec = reportSpec("SB_PLACEMENT", { start: "2026-11-01", end: "2026-11-10" });
    expect(sbSpec.configuration).toMatchObject({
      adProduct: "SPONSORED_BRANDS",
      reportTypeId: "sbCampaignPlacement",
      groupBy: ["campaignPlacement"],
    });

    expect(normalizePlacements("SP_PLACEMENT", [
      { date: "2026-11-01", campaignId: 10, campaignName: "Camp A", campaignStatus: "ENABLED", placementClassification: "Other on-Amazon", impressions: 100, clicks: 5, cost: 4, purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 25 },
      { date: "2026-11-01", campaignId: 10, campaignName: "Camp A", campaignStatus: "ENABLED", placementClassification: "Other on-Amazon", impressions: 50, clicks: 2, cost: 1.5, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 },
    ])).toEqual([
      { date: "2026-11-01", campaignId: "10", placement: "Other on-Amazon", campaignName: "Camp A", campaignStatus: "enabled", impressions: 150, clicks: 7, cost: 5.5, orders: 1, units: 1, sales: 25, orders14: null, units14: null, sales14: null },
    ]);

    expect(normalizePlacements("SB_PLACEMENT", [
      { date: "2026-11-01", campaignId: 20, campaignName: "SB Video", campaignStatus: "PAUSED", placementClassification: "Top of Search on-Amazon", impressions: 300, clicks: 12, cost: 9.2, purchases: 2, unitsSold: 2, sales: 50 },
    ])).toEqual([
      { date: "2026-11-01", campaignId: "20", placement: "Top of Search on-Amazon", campaignName: "SB Video", campaignStatus: "paused", impressions: 300, clicks: 12, cost: 9.2, orders: 2, units: 2, sales: 50 },
    ]);
  });

  it("syncs placement reports and stores campaign placement bidding percentages", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      const specs = new Map();
      const ads = {
        async createReport(_profileId, spec) {
          const id = `r-${specs.size + 1}`;
          specs.set(id, spec);
          return id;
        },
        async getReport(_profileId, id) {
          return { status: "COMPLETED", url: `https://s3.test/${id}` };
        },
        async downloadReport(url) {
          const spec = specs.get(url.split("/").pop());
          if (spec.configuration.reportTypeId === "spCampaigns") {
            return [{ date: "2026-11-21", campaignId: "sp-1", campaignName: "SP Auto", campaignStatus: "ENABLED", placementClassification: "Other on-Amazon", impressions: 9592, clicks: 67, cost: 74.8, purchases7d: 3, unitsSoldClicks7d: 3, sales7d: 76.97 }];
          }
          return [{ date: "2026-11-21", campaignId: "sb-1", campaignName: "SB Brand", campaignStatus: "ENABLED", placementClassification: "Top of Search on-Amazon", impressions: 1200, clicks: 20, cost: 18, purchases: 1, unitsSold: 1, sales: 25 }];
        },
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") return { status: 200, data: { portfolios: [{ portfolioId: "1", name: "Nab - Campaigns" }] } };
          if (path === "/sp/campaigns/list") {
            return {
              status: 200,
              data: {
                campaigns: [{
                  campaignId: "sp-1",
                  name: "SP Auto",
                  state: "ENABLED",
                  targetingType: "AUTO",
                  portfolioId: "1",
                  dynamicBidding: {
                    strategy: "LEGACY_FOR_SALES",
                    placementBidding: [
                      { placement: "PLACEMENT_REST_OF_SEARCH", percentage: 10 },
                      { placement: "PLACEMENT_TOP", percentage: 0 },
                    ],
                  },
                }],
              },
            };
          }
          return {
            status: 200,
            data: {
              campaigns: [{
                campaignId: "sb-1",
                name: "SB Brand",
                state: "ENABLED",
                bidding: { bidAdjustmentsByPlacement: [{ placement: "TOP_OF_SEARCH", percentage: 25 }, { placement: "OTHER", percentage: 0 }] },
              }],
            },
          };
        }),
      };

      const summary = await syncAds({
        db, ads, profileId: PROFILE, products: ["SP_PLACEMENT", "SB_PLACEMENT"],
        now: () => Date.UTC(2026, 10, 22, 15), sleep: async () => {},
      });
      expect(summary.errors).toEqual([]);
      const placed = await db.execute("SELECT ad_product, campaign_id, placement, cost FROM ads_placements_daily ORDER BY ad_product");
      expect(placed.rows).toEqual([
        { ad_product: "SB_PLACEMENT", campaign_id: "sb-1", placement: "Top of Search on-Amazon", cost: 18 },
        { ad_product: "SP_PLACEMENT", campaign_id: "sp-1", placement: "Other on-Amazon", cost: 74.8 },
      ]);
      const camps = await db.execute("SELECT ad_product, campaign_id, details FROM ads_campaigns ORDER BY ad_product");
      expect(JSON.parse(camps.rows[0].details).placementBidding).toEqual({ top: 25 });
      expect(JSON.parse(camps.rows[1].details)).toMatchObject({ portfolio: "Nab - Campaigns", placementBidding: { restOfSearch: 10 } });
    } finally {
      db.close();
    }
  });
});

describe("GET /api/ads/keywords?view=placements and /api/ads/trend?view=placement", () => {
  it("requires authentication", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    expect((await keywordsGet(new Request("https://app.test/api/ads/keywords?view=placements"))).status).toBe(401);
    expect((await trendGet(new Request("https://app.test/api/ads/trend?view=placement"))).status).toBe(401);
  });

  it("aggregates placements, joins placement bid values and products, supports filters, and serves placement trends", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
      vi.stubEnv("SESSION_SECRET", SECRET);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      await storeWindow(db, {
        profileId: PROFILE,
        product: "SP_PLACEMENT",
        start: "2026-11-18",
        end: "2026-11-19",
        syncedAt: "2026-11-20T12:00:00Z",
        rows: [
          { date: "2026-11-18", campaignId: "sp-auto", placement: "Other on-Amazon", campaignName: "SL | Rope | Auto", campaignStatus: "enabled", impressions: 5000, clicks: 40, cost: 40, orders: 2, units: 2, sales: 50 },
          { date: "2026-11-19", campaignId: "sp-auto", placement: "Other on-Amazon", campaignName: "SL | Rope | Auto", campaignStatus: "enabled", impressions: 4592, clicks: 27, cost: 34.8, orders: 1, units: 1, sales: 26.97 },
          { date: "2026-11-19", campaignId: "sp-auto", placement: "Off Amazon", campaignName: "SL | Rope | Auto", campaignStatus: "enabled", impressions: 100, clicks: 2, cost: 1.54, orders: 0, units: 0, sales: 0 },
          { date: "2026-11-19", campaignId: "sp-manual", placement: "Detail Page on-Amazon", campaignName: "SP | Manual", campaignStatus: "paused", impressions: 8124, clicks: 35, cost: 34.36, orders: 2, units: 2, sales: 51.98 },
        ],
      });
      await storeWindow(db, {
        profileId: PROFILE,
        product: "SB_PLACEMENT",
        start: "2026-11-19",
        end: "2026-11-19",
        syncedAt: "2026-11-20T12:00:00Z",
        rows: [
          { date: "2026-11-19", campaignId: "sb-1", placement: "Top of Search on-Amazon", campaignName: "SB | Video", campaignStatus: "enabled", impressions: 2000, clicks: 15, cost: 20, orders: 0, units: 0, sales: 0 },
        ],
      });
      await storeWindow(db, {
        profileId: PROFILE,
        product: "SP",
        start: "2026-11-18",
        end: "2026-11-19",
        syncedAt: "2026-11-20T12:00:00Z",
        rows: [
          { date: "2026-11-18", campaignId: "sp-auto", adGroupId: "g1", asin: "B0PRODUCTA", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 },
          { date: "2026-11-19", campaignId: "sp-manual", adGroupId: "g2", asin: "B0PRODUCTB", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 },
        ],
      });
      await db.execute({ sql: "INSERT INTO ads_products VALUES (?, ?, ?, ?, ?)", args: [PROFILE, "B0PRODUCTA", "Blue Rope", "https://img/a.jpg", "2026-11-20"] });
      await db.execute({ sql: "INSERT INTO ads_products VALUES (?, ?, ?, ?, ?)", args: [PROFILE, "B0PRODUCTB", "Pink Rope", "https://img/b.jpg", "2026-11-20"] });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb-1', 'g3', 'B0PRODUCTA,B0PRODUCTB', '2026-11-01', '2026-11-20', '2026-11-20')",
        args: [PROFILE],
      });

      const ads = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") return { status: 200, data: { portfolios: [{ portfolioId: "1", name: "Nab - Campaigns" }, { portfolioId: "2", name: "Shai - Campaigns" }] } };
          if (path === "/sp/campaigns/list") {
            return {
              status: 200,
              data: {
                campaigns: [
                  { campaignId: "sp-auto", name: "SL | Rope | Auto", state: "ENABLED", targetingType: "AUTO", portfolioId: "1", dynamicBidding: { placementBidding: [{ placement: "PLACEMENT_REST_OF_SEARCH", percentage: 10 }] } },
                  { campaignId: "sp-manual", name: "SP | Manual", state: "PAUSED", targetingType: "MANUAL", portfolioId: "2", dynamicBidding: { placementBidding: [{ placement: "PLACEMENT_PRODUCT_PAGE", percentage: 15 }] } },
                ],
              },
            };
          }
          return {
            status: 200,
            data: { campaigns: [{ campaignId: "sb-1", name: "SB | Video", state: "ENABLED", portfolioId: "2", bidding: { bidAdjustmentsByPlacement: [{ placement: "TOP_OF_SEARCH", percentage: 0 }] } }] },
          };
        }),
      };
      expect(await refreshCampaignMetadata(db, ads, PROFILE, ["SP", "SB"], "2026-11-20T12:00:00Z")).toEqual([]);

      const res = await keywordsGet(signedIn("https://app.test/api/ads/keywords?view=placements&from=2026-11-18&to=2026-11-19"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rows.map(r => [r.campaignType, r.state, r.portfolio, r.campaign, r.placement, r.placementValue, r.orders])).toEqual([
        ["SP Auto", "enabled", "Nab - Campaigns", "SL | Rope | Auto", "Rest of Search", 10, 3],
        ["SP Manual", "paused", "Shai - Campaigns", "SP | Manual", "Product Pages", 15, 2],
        ["SB Manual", "enabled", "Shai - Campaigns", "SB | Video", "Top of Search", null, 0],
        ["SP Auto", "enabled", "Nab - Campaigns", "SL | Rope | Auto", "Off Amazon", null, 0],
      ]);
      expect(body.rows[0].products).toEqual([{ asin: "B0PRODUCTA", title: "Blue Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" }]);
      expect(body.rows[2].products).toHaveLength(2);
      expect(body.totals).toMatchObject({ impressions: 19816, clicks: 119, orders: 5, spend: 130.7, placementValue: null });

      // Filtering by product narrows to matching campaigns.
      const productFiltered = await (await keywordsGet(signedIn("https://app.test/api/ads/keywords?view=placements&from=2026-11-18&to=2026-11-19&asin=B0PRODUCTB"))).json();
      expect(productFiltered.rows.map(r => r.campaign)).toEqual(["SP | Manual", "SB | Video"]);

      // Built-in filter: zero-orders-placements.
      const zeroOrders = await (await keywordsGet(signedIn("https://app.test/api/ads/keywords?view=placements&filterId=zero-orders-placements&from=2026-11-18&to=2026-11-19"))).json();
      expect(zeroOrders.rows.map(r => r.placement)).toEqual(["Top of Search", "Off Amazon"]);

      // Custom filter PUT + GET + DELETE through /api/ads/search-terms?view=filters&kind=placements.
      const customId = "custom-12345678-1234-1234-1234-1234567890ab";
      const putRes = await searchTermsPut(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=placements&filterId=${customId}`, {
        method: "PUT",
        body: JSON.stringify({
          name: "Modified placements",
          description: "",
          showTracked: true,
          hideManual: false,
          hideAuto: false,
          hidePaused: true,
          hideEnabled: false,
          sort: "placementValue",
          dir: "desc",
          filters: { placementValue: { min: 10 } },
          track: ["placementValue"],
          order: [],
          pageSize: 7,
        }),
      }));
      expect(putRes.status).toBe(200);
      const customList = await (await searchTermsGet(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=placements"))).json();
      expect(customList.filters[customId].name).toBe("Modified placements");
      const customApplied = await (await keywordsGet(signedIn(`https://app.test/api/ads/keywords?view=placements&filterId=${customId}&from=2026-11-18&to=2026-11-19`))).json();
      expect(customApplied.rows.map(r => [r.campaign, r.placementValue])).toEqual([["SL | Rope | Auto", 10]]);
      expect((await searchTermsDelete(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=placements&filterId=${customId}`, { method: "DELETE" }))).status).toBe(200);

      // Placement trend endpoint matches either raw or display placement name.
      expect((await trendGet(signedIn("https://app.test/api/ads/trend?view=placement&adProduct=SP_PLACEMENT&campaignId=sp-auto&from=2026-11-18&to=2026-11-19"))).status).toBe(400);
      const trend = await (await trendGet(signedIn("https://app.test/api/ads/trend?view=placement&adProduct=SP_PLACEMENT&campaignId=sp-auto&placement=Rest+of+Search&from=2026-11-18&to=2026-11-19"))).json();
      expect(trend.days).toEqual([
        { adProduct: "SP_PLACEMENT", date: "2026-11-18", impressions: 5000, clicks: 40, cost: 40, orders: 2, units: 2, sales: 50 },
        { adProduct: "SP_PLACEMENT", date: "2026-11-19", impressions: 4592, clicks: 27, cost: 34.8, orders: 1, units: 1, sales: 26.97 },
      ]);
      expect(trend.synced.SP_PLACEMENT.ranges).toEqual([["2026-11-18", "2026-11-19"]]);
    } finally {
      db.close();
    }
  });
});
