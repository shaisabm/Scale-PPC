import { createClient } from "@libsql/client";
import { expect, it, vi } from "vitest";
import { GET, PUT, DELETE } from "../../api/ads/search-terms.js";
import { refreshCampaignMetadata } from "../../server/ads/campaign-metadata.js";
import { CAMPAIGN_ACOS_DEFAULTS, CAMPAIGN_ACOS_ID } from "../../server/ads/insight-settings.js";
import { createSessionToken, SESSION_COOKIE } from "../../server/auth.js";
import { migrate } from "../../server/db.js";
import { storeWindow, syncAds } from "../../server/ads/sync.js";

const date = "2026-11-20", profileId = "test-profile";
const row = (campaignId, asin, cost, sales, units = 1) => ({
  date, campaignId, adGroupId: "ad-group", asin, impressions: 1000, clicks: 10, cost, sales, units, orders: units,
});

it("aggregates campaign reports and shares the editable filter between the card and drilldown", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);
    await storeWindow(db, { profileId, product: "SP", start: date, end: date, syncedAt: date, rows: [
      row("auto", "B0PRODUCTA", 130, 50, 2), row("auto", "B0PRODUCTB", 70, 50, 3),
      row("manual", "B0PRODUCTA", 150, 187.5), row("low-acos", "B0PRODUCTA", 300, 450),
      row("low-spend", "B0PRODUCTA", 149.99, 50), row("no-sales", "B0PRODUCTA", 200, 0, 0),
    ] });
    await storeWindow(db, { profileId, product: "SD", start: date, end: date, syncedAt: date, rows: [
      row("auto", "", 160, 100),
    ] });
    await db.execute({ sql: "INSERT INTO ads_products VALUES (?, ?, ?, ?, ?)",
      args: [profileId, "B0PRODUCTA", "Rope bundle", "https://example.test/rope.jpg", date] });
    const ads = { request: vi.fn(async (method, path, { body }) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [{ portfolioId: "10", name: "Nab - Campaigns" }] } };
      if (path.startsWith("/sd/")) return { status: 200, data: [{ campaignId: "auto", name: "Display", state: "enabled", budget: 35, startDate: "20261001", portfolioId: 10 }] };
      expect(method).toBe("POST");
      expect(body.campaignIdFilter.include).toContain("auto");
      expect(body.campaignIdFilter.include).toContain("manual");
      return { status: 200, data: body.nextToken ? {
        campaigns: [{ campaignId: "manual", name: "Manual", state: "ENABLED", targetingType: "MANUAL", budget: { budget: 10 } }],
      } : {
        nextToken: "next", campaigns: [{ campaignId: "auto", name: "Auto", state: "PAUSED", targetingType: "AUTO", budget: { budget: 20, budgetType: "DAILY" },
          startDate: "2026-09-25", dynamicBidding: { strategy: "LEGACY_FOR_SALES" }, portfolioId: "10" }],
      } };
    }) };
    expect(await refreshCampaignMetadata(db, ads, profileId, ["SP", "SD"], date)).toEqual([]);
    expect(ads.request.mock.calls.filter(([, path]) => path.startsWith("/sp/")).length).toBe(2);

    const request = (view, method = "GET", body, signedIn = true) => new Request(
      `https://app.test/api/ads/search-terms?view=${view}&kind=campaigns&filterId=${CAMPAIGN_ACOS_ID}&from=${date}&to=${date}`,
      { method, headers: signedIn ? { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } : {}, body: JSON.stringify(body) },
    );
    expect((await GET(request("campaigns", "GET", undefined, false))).status).toBe(401);
    const result = await (await GET(request("campaign-insight"))).json();
    expect(result.settings.filters).toEqual({ acos: { min: 80 }, spend: { min: 150 } });
    expect(result.rows.map(r => [r.campaign, r.budget, r.units, r.spend, r.acos])).toEqual([
      ["Auto", 20, 5, 200, 200], ["Display", 35, 1, 160, 160], ["Manual", 10, 1, 150, 80],
    ]);
    expect(result.rows[0]).toMatchObject({
      state: "paused", targeting: "auto",
      details: { budgetType: "DAILY", startDate: "2026-09-25", biddingStrategy: "LEGACY_FOR_SALES", portfolio: "Nab - Campaigns" },
      asin: "B0PRODUCTA,B0PRODUCTB", image: "/api/ads/product-image?asin=B0PRODUCTA",
      products: [{ asin: "B0PRODUCTA", title: "Rope bundle", image: "/api/ads/product-image?asin=B0PRODUCTA" },
        { asin: "B0PRODUCTB", title: "", image: null }],
    });
    expect(result.totals).toMatchObject({ spend: 510, budget: 65, units: 7 });
    expect(result.totals.acos).toBeCloseTo(510 / 387.5 * 100);
    const productRequest = request("campaign-insight");
    const product = await (await GET(new Request(productRequest.url + "&asin=B0PRODUCTB", { headers: productRequest.headers }))).json();
    expect(product.rows.map(r => r.campaign)).toEqual(["Auto"]);

    expect((await PUT(request("filters", "PUT", { ...CAMPAIGN_ACOS_DEFAULTS, hidePaused: true, filters: { ...CAMPAIGN_ACOS_DEFAULTS.filters, budget: { max: 20 } } }))).status).toBe(200);
    for (const view of ["campaign-insight", "campaigns"]) {
      const updated = await (await GET(request(view))).json();
      expect(updated.rows.map(r => r.campaign)).toEqual(["Manual"]);
    }
    expect((await DELETE(request("filters", "DELETE"))).status).toBe(200);
    expect(await (await GET(request("campaign-insight"))).json()).toEqual({ deleted: true });
    const report = await (await GET(request("campaigns"))).json();
    expect(report.filterId).toBe("");
    expect(report.total).toBe(6);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
  }
});

it("keeps synced budgets when the next campaign metadata page fails", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    await storeWindow(db, { profileId, product: "SP", start: date, end: date, syncedAt: date, rows: [
      row("low", "B0PRODUCTA", 150, 100), row("high", "B0PRODUCTB", 300, 100),
    ] });
    const ads = { request: vi.fn(async (_method, _path, { body }) => {
      expect(body.campaignIdFilter.include).toEqual(["high", "low"]);
      return body.nextToken ? { status: 429 } : { status: 200, data: {
        nextToken: "page-2", campaigns: [{ campaignId: "high", name: "High spend", budget: { budget: 20 } }],
      } };
    }) };
    expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], date)).toEqual(["SP campaigns: HTTP 429"]);
    const { rows } = await db.execute("SELECT campaign_id, budget FROM ads_campaigns");
    expect(rows).toEqual([{ campaign_id: "high", budget: 20 }]);
  } finally {
    db.close();
  }
});

it("names a campaign whose performance was stored during the same sync", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    const specs = new Map();
    let listedAfterStore = false;
    const ads = {
      async createReport(_profileId, spec) {
        const id = `report-${specs.size + 1}`;
        specs.set(id, spec);
        return id;
      },
      async getReport(_profileId, id) { return { status: "COMPLETED", url: `https://s3.test/${id}` }; },
      async downloadReport(url) {
        const spec = specs.get(url.split("/").pop());
        return spec.configuration.reportTypeId === "spAdvertisedProduct" ? [{
          date, campaignId: "new-campaign", adGroupId: "group", advertisedAsin: "B0PRODUCTA",
          impressions: 10, clicks: 1, cost: 1, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0,
        }] : [];
      },
      request: vi.fn(async (_method, _path, { body }) => {
        const stored = await db.execute("SELECT COUNT(*) AS n FROM ads_daily WHERE campaign_id = 'new-campaign'");
        const ids = body?.campaignIdFilter?.include || [];
        if (Number(stored.rows[0].n) > 0 && ids.includes("new-campaign")) listedAfterStore = true;
        return { status: 200, data: { campaigns: [{ campaignId: "new-campaign", name: "New", state: "ENABLED", targetingType: "AUTO", budget: { budget: 12 } }] } };
      }),
    };
    const summary = await syncAds({ db, ads, profileId, products: ["SP"], now: () => Date.UTC(2026, 10, 22, 15), sleep: async () => {} });
    expect(summary.errors).toEqual([]);
    expect(listedAfterStore).toBe(true);
    expect((await db.execute("SELECT name, budget FROM ads_campaigns")).rows).toEqual([{ name: "New", budget: 12 }]);
  } finally {
    db.close();
  }
});

it("backfills a reported Sponsored Brands video campaign through the v4 list", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    await storeWindow(db, { profileId, product: "SB", start: date, end: date, syncedAt: date,
      rows: [row("video", "", 200, 100)] });
    const ads = { request: vi.fn(async (method, path, options) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
      expect([method, path, options.contentType]).toEqual(["POST", "/sb/v4/campaigns/list", "application/vnd.sbcampaignresource.v4+json"]);
      expect(options.body.campaignIdFilter.include).toEqual(["video"]);
      return { status: 200, data: { campaigns: [{ campaignId: "video", state: "PAUSED", startDate: "20260925",
        bidding: { bidOptimization: true, shopperCohortBidAdjustments: [{ shopperCohortType: "REMARKETING", percentage: 15 }] }, portfolioId: "example" }] } };
    }) };
    expect(await refreshCampaignMetadata(db, ads, profileId, ["SB"], date, { missingOnly: true })).toEqual([]);
    const result = await db.execute("SELECT state, details FROM ads_campaigns");
    expect(result.rows[0].state).toBe("paused");
    expect(JSON.parse(result.rows[0].details)).toMatchObject({ startDate: "2026-09-25", biddingStrategy: "Automated bidding",
      audienceSegment: "REMARKETING", audienceBidAdjustment: 15, portfolio: "example" });
  } finally { db.close(); }
});

it("fills missing SB states within the report dates using at most ten campaign IDs per request", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    const campaigns = Array.from({ length: 23 }, (_, i) => row(String(i), "", 200, 100));
    await storeWindow(db, { profileId, product: "SB", start: date, end: date, syncedAt: date, rows: campaigns });
    const ads = { request: vi.fn(async (_method, path, { body }) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
      const ids = body.campaignIdFilter.include;
      return ids.length > 10 ? { status: 400 } : { status: 200,
        data: { campaigns: ids.map(campaignId => ({ campaignId, state: "ENABLED", budget: 10, startDate: date, isMultiAdGroupsEnabled: true })) } };
    }) };
    const refresh = range => refreshCampaignMetadata(db, ads, profileId, ["SB"], date, { missingOnly: true, range });
    await refresh({ from: "2026-10-01", to: "2026-10-31" });
    expect(ads.request).not.toHaveBeenCalled();
    expect(await refresh({ from: date, to: date })).toEqual([]);
    expect((await db.execute("SELECT COUNT(*) AS n FROM ads_campaigns WHERE state = 'enabled' AND budget = 10")).rows[0].n).toBe(23);
    await refresh({ from: date, to: date });
    expect(ads.request.mock.calls.filter(([, path]) => path === "/sb/v4/campaigns/list").length).toBe(3);
    expect(ads.request).toHaveBeenCalledTimes(4);
  } finally { db.close(); }
});

it("fills missing Sponsored Display details from the display list for reported campaigns only", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    await storeWindow(db, { profileId, product: "SD", start: date, end: date, syncedAt: date, rows: [row("sd-reported", "B0PRODUCTA", 20, 10)] });
    const ads = { request: vi.fn(async (method, path) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [{ portfolioId: "10", name: "Shai - Campaigns" }] } };
      if (!path.startsWith("/sd/campaigns")) throw new Error(`Unexpected request ${method} ${path}`);
      expect(method).toBe("GET");
      return { status: 200, data: [
        { campaignId: "unreported", name: "Unreported", state: "enabled", budget: 5 },
        { campaignId: "sd-reported", name: "Reported", state: "enabled", budget: 5, startDate: "20261016", portfolioId: 10 },
      ] };
    }) };
    expect(await refreshCampaignMetadata(db, ads, profileId, ["SD"], date, { missingOnly: true, range: { from: date, to: date } })).toEqual([]);
    const result = await db.execute("SELECT campaign_id, details FROM ads_campaigns ORDER BY campaign_id");
    expect(result.rows.map(stored => stored.campaign_id)).toEqual(["sd-reported"]);
    expect(JSON.parse(result.rows[0].details)).toMatchObject({ startDate: "2026-10-16", portfolio: "Shai - Campaigns" });
    expect(JSON.parse(result.rows[0].details).endDate).toBeUndefined();
  } finally { db.close(); }
});

it("stops reading Display pages once the reported campaigns are found", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    await storeWindow(db, { profileId, product: "SD", start: date, end: date, syncedAt: date, rows: [row("sd-reported", "B0PRODUCTA", 20, 10)] });
    const page = Array.from({ length: 100 }, (_, index) => ({ campaignId: index === 0 ? "sd-reported" : `other-${index}`, name: `Campaign ${index}` }));
    const ads = { request: vi.fn(async (method, path) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
      if (!path.startsWith("/sd/campaigns")) throw new Error(`Unexpected request ${method} ${path}`);
      return { status: 200, data: page };
    }) };
    expect(await refreshCampaignMetadata(db, ads, profileId, ["SD"], date, { missingOnly: true, range: { from: date, to: date } })).toEqual([]);
    expect(ads.request.mock.calls.filter(([, path]) => path.startsWith("/sd/campaigns")).length).toBe(1);
  } finally { db.close(); }
});

it("stores an untouched audience and bid adjustment as unset so the console wording can show", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    await storeWindow(db, { profileId, product: "SB", start: date, end: date, syncedAt: date, rows: [row("sb-video", "B0PRODUCTA", 20, 10)] });
    const ads = { request: vi.fn(async (method, path) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
      expect(method).toBe("POST");
      return { status: 200, data: { campaigns: [{ campaignId: "sb-video", state: "ENABLED", startDate: "2026-10-08",
        bidding: { bidOptimization: false, bidOptimizationStrategy: "MAXIMIZE_IMMEDIATE_SALES",
          shopperCohortBidAdjustments: [{ shopperCohortType: "AUDIENCE_SEGMENT", percentage: 0, audienceSegments: [{ audienceId: "1" }] }] } }] } };
    }) };
    await refreshCampaignMetadata(db, ads, profileId, ["SB"], date, { missingOnly: true, range: { from: date, to: date } });
    const stored = (await db.execute("SELECT details FROM ads_campaigns")).rows[0];
    expect(JSON.parse(stored.details)).toMatchObject({ biddingStrategy: "MAXIMIZE_IMMEDIATE_SALES",
      audienceSegment: null, audienceBidAdjustment: null });
  } finally { db.close(); }
});

it("resumes Sponsored Display pagination from the stored cursor and prioritizes missing Sponsored Brands campaigns", async () => {
  const db = await migrate(createClient({ url: ":memory:" }));
  try {
    await storeWindow(db, { profileId, product: "SD", start: date, end: date, syncedAt: date, rows: [
      row("sd-150", "B0PRODUCTA", 20, 10),
    ] });
    await storeWindow(db, { profileId, product: "SB", start: date, end: date, syncedAt: date, rows: [
      row("sb-synced", "", 200, 100), row("sb-missing", "", 50, 25),
    ] });
    await db.execute({
      sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-synced', 'Synced', 'enabled', 'manual', 10, ?, ?)",
      args: [profileId, "2026-11-19T00:00:00Z", JSON.stringify({ v: 2 })],
    });

    const sdPage0 = Array.from({ length: 100 }, (_, index) => ({ campaignId: `sd-${index}`, name: `SD ${index}`, state: "enabled" }));
    const sdPage1 = [{ campaignId: "sd-150", name: "SD 150", state: "enabled" }];
    let failSdPage1 = true;
    const requestedStarts = [];
    const sbBatches = [];
    const ads = { request: vi.fn(async (_method, path, { body } = {}) => {
      if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
      if (path.startsWith("/sd/campaigns")) {
        const start = Number(new URL(path, "https://ads.test").searchParams.get("startIndex"));
        requestedStarts.push(start);
        if (start === 0) return { status: 200, data: sdPage0 };
        if (failSdPage1) return { status: 504 };
        return { status: 200, data: sdPage1 };
      }
      sbBatches.push(body.campaignIdFilter.include);
      return { status: 200, data: { campaigns: body.campaignIdFilter.include.map(campaignId => ({ campaignId, state: "ENABLED", budget: 10 })) } };
    }) };

    const firstErrors = await refreshCampaignMetadata(db, ads, profileId, ["SD", "SB"], "2026-11-20T00:00:00Z");
    expect(firstErrors).toEqual(["SD campaigns: HTTP 504"]);
    expect(requestedStarts).toEqual([0, 100]);
    expect(sbBatches).toEqual([["sb-missing", "sb-synced"]]);

    failSdPage1 = false;
    requestedStarts.length = 0;
    const secondErrors = await refreshCampaignMetadata(db, ads, profileId, ["SD"], "2026-11-21T00:00:00Z");
    expect(secondErrors).toEqual([]);
    expect(requestedStarts).toEqual([100]);
    const sdRow = (await db.execute("SELECT name FROM ads_campaigns WHERE ad_product = 'SD' AND campaign_id = 'sd-150'")).rows[0];
    expect(sdRow?.name).toBe("SD 150");
  } finally { db.close(); }
});
