import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { DELETE as deleteReportRoute, GET as searchTermsRoute, PUT as saveReportRoute } from "../../api/ads/search-terms.js";
import { bestMetrics } from "../../server/ads/best-metrics.js";
import { BEST_METRICS_INSIGHT_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { storeWindow } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";

const profileId = "test-profile";
const from = "2026-11-05", to = "2026-12-04";
const signedIn = (url, init = {}) => new Request(url, { ...init, headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}`, ...(init.headers || {}) } });

const target = (campaignId, adGroupId, targetId, {
  date = to,
  campaignName = `Campaign ${campaignId}`,
  adGroupName = `Ad group ${adGroupId}`,
  text = "jump rope for women",
  kind = "keyword",
  matchType = kind === "keyword" ? "exact" : "",
  bid = 0.85,
  impressions = 1000,
  clicks = 20,
  cost = 20,
  orders = 2,
  units = orders,
  sales = 50,
} = {}) => ({
  date, campaignId, adGroupId, targetId, campaignName, adGroupName,
  target: text, kind, matchType, bid, topShare: null,
  impressions, clicks, cost, orders, units, sales,
});

describe("bestMetrics", () => {
  it("excludes days below 2 orders and selects best Conversion, CTR, Orders, and ACOS days per keyword or target", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        // 1-order day with higher CVR/CTR and lower ACOS than the 2+ order days -> must be excluded.
        target("c1", "g1", "k1", { date: "2026-11-10", text: "training rope for home", matchType: "exact", impressions: 100, clicks: 1, cost: 0.5, orders: 1, sales: 25 }),
        // Day A wins Conversion, CTR, and ACOS; Day B wins Orders.
        target("c1", "g1", "k1", { date: "2026-11-18", text: "training rope for home", matchType: "exact", impressions: 700, clicks: 16, cost: 12, orders: 4, sales: 99.96 }),
        target("c1", "g1", "k1", { date: "2026-11-22", text: "training rope for home", matchType: "exact", impressions: 1200, clicks: 24, cost: 24, orders: 5, sales: 124.95 }),
        // Single qualifying day wins all 4 metrics.
        target("c2", "g2", "a1", { date: "2026-11-27", campaignName: "SL | Rope Bundle | Black | US | SPA | All Match", adGroupName: "B0GWFSPMYQ", text: "close-match", kind: "auto", matchType: "", impressions: 1375, clicks: 11, cost: 12.81, orders: 2, sales: 51.98 }),
        // Another 1-order keyword across 2 days (total 2 orders across range, neither day >= 2) -> excluded.
        target("c1", "g1", "k2", { date: "2026-11-12", text: "single order daily", matchType: "broad", orders: 1, sales: 25 }),
        target("c1", "g1", "k2", { date: "2026-11-13", text: "single order daily", matchType: "broad", orders: 1, sales: 25 }),
        // Tie on Orders (2 orders): Nov 15 has higher CTR (2% vs 1.6%) and 0 sales, Nov 16 wins Conversion/Orders/ACOS.
        target("c3", "g3", "t1", { date: "2026-11-15", text: 'asin="B0OTHER111"', kind: "target", matchType: "", impressions: 500, clicks: 10, cost: 10, orders: 2, sales: 0 }),
        target("c3", "g3", "t1", { date: "2026-11-16", text: 'asin="B0OTHER111"', kind: "target", matchType: "", impressions: 500, clicks: 8, cost: 8, orders: 2, sales: 50 }),
      ],
    });
    await storeWindow(db, {
      profileId, product: "SB_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        target("sb1", "sbg1", "sbk1", { date: "2026-11-25", text: "jump rope for women", matchType: "broad", impressions: 1850, clicks: 28, cost: 30, orders: 3, sales: 74.97 }),
      ],
    });
    await storeWindow(db, {
      profileId, product: "SD_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        // Zero clicks/impressions/sales day with 2 attributed orders -> only Orders applies.
        target("sd1", "sdg1", "sdt1", { date: "2026-11-28", adGroupName: "", text: "views-remarketing", kind: "target", matchType: "", impressions: 0, clicks: 0, cost: 0, orders: 2, sales: 0 }),
      ],
    });
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'Campaign c1', 'enabled', 'manual', 20, 'now', NULL)", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c2', 'SL | Rope Bundle | Black | US | SPA | All Match', 'enabled', 'auto', 20, 'now', NULL)", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c3', 'Campaign c3', 'enabled', 'manual', 20, 'now', NULL)", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', 'k1', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'auto', 'c2', 'g2', 'a1', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SB_SEARCH', 'keyword', 'sb1', 'sbg1', 'sbk1', 'paused', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_sb_ad_formats VALUES (?, 'sb1', 'sbg1', 'video', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SD_TARGETING', 'sd1', 'sdg1', 'SD Views Group', 'enabled', 0.35, 'now')", args: [profileId] },
    ], "write");

    const res = await bestMetrics(db, { profileId, from, to, today: "2026-12-05" });
    expect(res.total).toBe(7);
    expect(res.rows.map(r => [r.type, r.keyword, r.date, r.bestMetrics, r.state, r.matchType])).toEqual([
      ["SP Manual", 'asin="B0OTHER111"', "2026-11-16", "Conversion, Orders, ACOS", "unknown", ""],
      ["SP Manual", 'asin="B0OTHER111"', "2026-11-15", "CTR", "unknown", ""],
      ["SP Auto", "close-match", "2026-11-27", "Conversion, CTR, Orders, ACOS", "enabled", ""],
      ["SB Video", "jump rope for women", "2026-11-25", "Conversion, CTR, Orders, ACOS", "paused", "broad"],
      ["SP Manual", "training rope for home", "2026-11-22", "Orders", "enabled", "exact"],
      ["SP Manual", "training rope for home", "2026-11-18", "Conversion, CTR, ACOS", "enabled", "exact"],
      ["SD", "views-remarketing", "2026-11-28", "Orders", "unknown", ""],
    ]);
    const closeMatch = res.rows.find(r => r.keyword === "close-match");
    expect(closeMatch).toMatchObject({
      adGroup: "B0GWFSPMYQ",
      impressions: 1375,
      clicks: 11,
      orders: 2,
      sales: 51.98,
      spend: 12.81,
    });
    expect(closeMatch.cpc).toBeCloseTo(12.81 / 11, 5);
    expect(closeMatch.conversion).toBeCloseTo((2 / 11) * 100, 5);
    expect(closeMatch.ctr).toBeCloseTo((11 / 1375) * 100, 5);
    expect(closeMatch.acos).toBeCloseTo((12.81 / 51.98) * 100, 5);
    expect(closeMatch.roas).toBeCloseTo(51.98 / 12.81, 5);

    const sdRow = res.rows.find(r => r.keyword === "views-remarketing");
    expect(sdRow).toMatchObject({ adGroup: "SD Views Group", cpc: null, conversion: null, ctr: null, acos: null, roas: null });
  });

  it("filters and hides after computing best metrics without misattributing metrics to filtered-out days", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        // Nov 18 wins Conversion/CTR/ACOS (12% ACOS), Nov 22 wins Orders (5 orders, 40% ACOS).
        target("c1", "g1", "k1", { date: "2026-11-18", text: "training rope for home", impressions: 700, clicks: 16, cost: 12, orders: 4, sales: 100 }),
        target("c1", "g1", "k1", { date: "2026-11-22", text: "training rope for home", impressions: 1200, clicks: 24, cost: 40, orders: 5, sales: 100 }),
        target("c2", "g2", "a1", { date: "2026-11-27", text: "close-match", kind: "auto", matchType: "", impressions: 1000, clicks: 10, cost: 10, orders: 2, sales: 50 }),
      ],
    });
    await db.batch([
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', 'k1', 'paused', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'auto', 'c2', 'g2', 'a1', 'enabled', 'now')", args: [profileId] },
    ], "write");

    const lowAcos = await bestMetrics(db, { profileId, from, to, settings: BEST_METRICS_INSIGHT_DEFAULTS["low-acos-best-metrics"] });
    expect(lowAcos.rows.map(r => [r.keyword, r.date, r.bestMetrics])).toEqual([
      ["training rope for home", "2026-11-18", "Conversion, CTR, ACOS"],
      ["close-match", "2026-11-27", "Conversion, CTR, Orders, ACOS"],
    ]);

    const hidePaused = await bestMetrics(db, {
      profileId, from, to,
      settings: { ...BEST_METRICS_INSIGHT_DEFAULTS["low-acos-best-metrics"], hidePausedKeywords: true },
    });
    expect(hidePaused.rows.map(r => r.keyword)).toEqual(["close-match"]);

    const hideAuto = await bestMetrics(db, {
      profileId, from, to,
      settings: { ...BEST_METRICS_INSIGHT_DEFAULTS["low-acos-best-metrics"], hideAutoTargets: true },
    });
    expect(hideAuto.rows.map(r => r.keyword)).toEqual(["training rope for home"]);
  });

  it("backfills missing SB formats and empty or missing ad group names only for surviving rows", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SB_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        target("sb1", "sbg1", "sbk1", { date: to, adGroupName: "", text: "jump rope", matchType: "broad", cost: 10, orders: 2, sales: 50 }),
        target("sb2", "sbg2", "sbk2", { date: to, adGroupName: "", text: "populated group kw", matchType: "exact", cost: 10, orders: 2, sales: 50 }),
        // Filtered out by ACOS <= 30% -> must not trigger SB format or metadata backfills.
        target("sb3", "sbg3", "sbk3", { date: to, adGroupName: "", text: "filtered out kw", matchType: "broad", cost: 45, orders: 2, sales: 50 }),
      ],
    });
    await db.batch([
      // Existing metadata row with empty name ('') must still be backfilled.
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SB_TARGETING', 'sb1', 'sbg1', '', 'enabled', 0.5, '2026-12-01T00:00:00.000Z')", args: [profileId] },
      // Existing metadata row with nonblank name stays on the no-request path.
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SB_TARGETING', 'sb2', 'sbg2', 'Stored Group Name', 'enabled', 0.5, '2026-12-01T00:00:00.000Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sb_ad_formats VALUES (?, 'sb2', 'sbg2', 'video', 'now')", args: [profileId] },
    ], "write");

    const backfillSbFormats = vi.fn(async groups => {
      for (const g of groups) {
        await db.execute({ sql: "INSERT INTO ads_sb_ad_formats VALUES (?, ?, ?, 'other', 'now')", args: [profileId, g.campaignId, g.adGroupId] });
      }
      return [];
    });
    const backfillMetadata = vi.fn(async groups => {
      for (const g of groups) {
        await db.execute({
          sql: `INSERT INTO ads_ad_group_metadata VALUES (?, ?, ?, ?, 'Backfilled Group', 'enabled', 0.5, 'now')
                ON CONFLICT (profile_id, ad_product, campaign_id, ad_group_id)
                DO UPDATE SET name = excluded.name, state = excluded.state, synced_at = excluded.synced_at`,
          args: [profileId, g.adProduct, g.campaignId, g.adGroupId],
        });
      }
      return [];
    });
    const res = await bestMetrics(db, {
      profileId, from, to,
      settings: BEST_METRICS_INSIGHT_DEFAULTS["low-acos-best-metrics"],
      backfillMetadata, backfillSbFormats,
    });
    expect(backfillSbFormats).toHaveBeenCalledWith([{ campaignId: "sb1", adGroupId: "sbg1" }]);
    expect(backfillMetadata).toHaveBeenCalledWith([{ adProduct: "SB_TARGETING", campaignId: "sb1", adGroupId: "sbg1" }]);
    expect(res.rows.map(r => [r.keyword, r.type, r.adGroup])).toEqual([
      ["jump rope", "SB", "Backfilled Group"],
      ["populated group kw", "SB Video", "Stored Group Name"],
    ]);
  });
});

describe("BestMetrics API routes & saved filters", () => {
  it("requires sign-in, validates query/filters, and manages best-metrics saved filters", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    try {
      const db = await migrate(getDb());
      await storeWindow(db, {
        profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
        rows: [
          target("c1", "g1", "k1", { date: to, text: "high acos kw", impressions: 500, clicks: 10, cost: 45, orders: 2, sales: 50 }),
          target("c2", "g2", "k2", { date: to, text: "low acos kw", impressions: 500, clicks: 10, cost: 10, orders: 3, sales: 75 }),
        ],
      });

      expect((await keywordsRoute(new Request(`https://app.test/api/ads/keywords?view=best-metrics&from=${from}&to=${to}`))).status).toBe(401);
      expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=best-metrics&from=${to}&to=${from}`))).status).toBe(400);
      expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=best-metrics&from=${from}&to=${to}&filterId=unknown`))).status).toBe(400);

      const unfiltered = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=best-metrics&from=${from}&to=${to}`))).json();
      expect(unfiltered.filterId).toBe("");
      expect(unfiltered.rows.map(r => r.keyword)).toEqual(["high acos kw", "low acos kw"]);

      const builtin = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=best-metrics&from=${from}&to=${to}&filterId=low-acos-best-metrics`))).json();
      expect(builtin.filterId).toBe("low-acos-best-metrics");
      expect(builtin.rows.map(r => r.keyword)).toEqual(["low acos kw"]);

      const id = "custom-a4d29917-bd02-477d-8f2e-18d841383b14";
      const custom = cleanInsightSettings({
        ...BEST_METRICS_INSIGHT_DEFAULTS["low-acos-best-metrics"],
        name: "3+ Orders",
        sort: "orders",
        dir: "desc",
        filters: { orders: { min: 3 } },
      }, BEST_METRICS_INSIGHT_DEFAULTS["low-acos-best-metrics"]).settings;

      const put = await saveReportRoute(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=best-metrics&filterId=${id}`, {
        method: "PUT",
        body: JSON.stringify(custom),
      }));
      expect(put.status).toBe(200);

      const list = await (await searchTermsRoute(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=best-metrics"))).json();
      expect(list.filters[id]).toEqual(custom);

      const filtered = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=best-metrics&from=${from}&to=${to}&filterId=${id}`))).json();
      expect(filtered.filterId).toBe(id);
      expect(filtered.rows.map(r => r.keyword)).toEqual(["low acos kw"]);

      const del = await deleteReportRoute(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=best-metrics&filterId=${id}`, { method: "DELETE" }));
      expect(del.status).toBe(200);

      const fallback = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=best-metrics&from=${from}&to=${to}&filterId=${id}`))).json();
      expect(fallback.filterId).toBe("");
      expect(fallback.rows).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
