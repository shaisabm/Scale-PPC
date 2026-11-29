import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { DELETE as deleteReportRoute, GET as searchTermsRoute, PUT as saveReportRoute } from "../../api/ads/search-terms.js";
import { GET as zeroSalesRoute } from "../../api/ads/zero-sales.js";
import { PUT as saveRoute } from "../../api/ads/[settings].js";
import { ZERO_DEFAULTS, cleanZeroSettings, loadZeroSettings, saveZeroSettings } from "../../server/ads/insight-settings.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "test-profile";
const valid = (changes = {}) => ({ ...structuredClone(ZERO_DEFAULTS), ...changes });

describe("cleanZeroSettings", () => {
  it("accepts the defaults and normalizes filters and tracked columns", () => {
    expect(cleanZeroSettings(valid()).settings).toEqual(ZERO_DEFAULTS);
    const { settings } = cleanZeroSettings(valid({ name: "  Mine  ", track: ["pl", "impressions"], filters: { clicks: { min: "5", max: "" }, sales: {}, pl: { max: -10 } } }));
    expect(settings).toMatchObject({ name: "Mine", track: ["impressions", "pl"], filters: { clicks: { min: 5 }, pl: { max: -10 } } });
  });

  it("keeps the rows per page, 7 for settings saved before it could be chosen, and refuses other sizes", () => {
    for (const size of [7, 10, 20, 30, 50]) expect(cleanZeroSettings(valid({ pageSize: size })).settings.pageSize).toBe(size);
    const { pageSize, ...older } = valid();
    expect(pageSize).toBe(7);
    expect(cleanZeroSettings(older).settings.pageSize).toBe(7);
    for (const size of [8, 0, "10", 100]) expect(cleanZeroSettings(valid({ pageSize: size })).error).toMatch(/rows per page/);
  });

  it("keeps a dragged column order, and none for settings saved before columns could move", () => {
    expect(cleanZeroSettings(valid({ order: ["term", "p", "sp", "clicks", "impressions"] })).settings.order).toEqual(["term", "p", "sp", "clicks", "impressions"]);
    const { order, ...older } = valid();
    expect(order).toEqual([]);
    expect(cleanZeroSettings(older).settings.order).toEqual([]);
  });

  it("refuses bad names, sorts, numbers, reversed limits and unavailable metrics", () => {
    for (const [changes, message] of [
      [{ name: "" }, /name/],
      [{ name: "x".repeat(81) }, /name/],
      [{ description: "x".repeat(301) }, /description/],
      [{ hideKeywords: "yes" }, /hideKeywords/],
      [{ sort: "term" }, /sort/],
      [{ sort: "breakEvenBid" }, /sort/],
      [{ dir: "up" }, /sort/],
      [{ filters: { clicks: { min: "lots" } } }, /number/],
      [{ filters: { clicks: { min: [5] } } }, /number/],
      [{ filters: { clicks: { max: { value: 5 } } } }, /number/],
      [{ filters: { clicks: { min: true } } }, /number/],
      [{ filters: { clicks: { min: 9, max: 3 } } }, /above its max/],
      [{ filters: { breakEvenBid: { min: 1 } } }, /can't be filtered/],
      [{ track: ["breakEvenBid"] }, /tracked/],
      [{ order: "p,sp" }, /column order/],
      [{ order: ["p", "nope"] }, /column order/],
      [{ order: ["p", "p"] }, /column order/],
    ]) {
      expect(cleanZeroSettings(valid(changes)).error).toMatch(message);
    }
    expect(cleanZeroSettings(null).error).toBeTruthy();
  });
});

describe("saved settings", () => {
  it("loads the defaults until settings are saved, then the saved ones", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    expect(await loadZeroSettings(db, profileId)).toEqual(ZERO_DEFAULTS);
    const mine = cleanZeroSettings(valid({ name: "Mine", hideKeywords: true })).settings;
    await saveZeroSettings(db, profileId, mine);
    expect(await loadZeroSettings(db, profileId)).toEqual(mine);
    expect(await loadZeroSettings(db, "other-profile")).toEqual(ZERO_DEFAULTS);
  });

  it("falls back to the defaults if what's stored no longer validates", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({ sql: "INSERT INTO ads_insight_settings (profile_id, insight, settings, updated_at) VALUES (?, 'zero-sales', ?, 't')", args: [profileId, "{not json"] });
    expect(await loadZeroSettings(db, profileId)).toEqual(ZERO_DEFAULTS);
  });
});

describe("PUT /api/ads/zero-sales-settings", () => {
  const put = (body, signedIn = true) => saveRoute(new Request("https://app.test/api/ads/zero-sales-settings", {
    method: "PUT", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(signedIn ? { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } : {}) },
  }));

  it("needs sign-in, refuses invalid settings, and saves valid ones for the zero-sales report", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    try {
      expect((await put(valid(), false)).status).toBe(401);
      expect((await put("not json")).status).toBe(400);
      const bad = await put(valid({ sort: "nope" }));
      expect([bad.status, (await bad.json()).error]).toEqual([400, "Choose a sort order from the list."]);
      const ok = await put(valid({ name: "Mine", sort: "clicks", dir: "asc" }));
      expect(ok.status).toBe(200);
      expect((await ok.json()).settings).toMatchObject({ name: "Mine", sort: "clicks", dir: "asc" });
      const report = await zeroSalesRoute(new Request("https://app.test/api/ads/zero-sales", { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } }));
      expect((await report.json()).settings).toMatchObject({ name: "Mine", sort: "clicks", dir: "asc" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("saved report filters", () => {
  it("validates, creates, lists, applies and edits a filter for the signed-in profile", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", "report-filter-test");
    try {
      const id = "custom-a4d29917-bd02-477d-8f2e-18d841383b14";
      const cookie = `${SESSION_COOKIE}=${createSessionToken("secret")}`;
      const request = (query, options = {}) => new Request(`https://app.test/api/ads/search-terms?${query}`, { headers: { cookie }, ...options });
      const put = settings => saveReportRoute(request(`view=filters&kind=search&filterId=${id}`, { method: "PUT", body: JSON.stringify(settings) }));
      expect((await saveReportRoute(request(`view=filters&kind=search&filterId=${id}`, { method: "PUT", headers: {} }))).status).toBe(401);
      expect((await put(valid({ filters: { clicks: { min: 3, max: 1 } } }))).status).toBe(400);
      const first = valid({ name: "Expensive terms", filters: { spend: { min: 35 } } });
      expect((await put(first)).status).toBe(200);
      const list = async (kind = "search") => (await (await searchTermsRoute(request(`view=filters&kind=${kind}`))).json()).filters;
      expect((await list())[id]).toEqual(first);
      expect((await list("words"))[id]).toBeUndefined();
      expect((await searchTermsRoute(request(`view=words&filterId=${id}`))).status).toBe(404);
      const edited = { ...first, name: "Very expensive terms", filters: { spend: { min: 60 } } };
      expect((await put(edited)).status).toBe(200);
      const report = await searchTermsRoute(request(`filterId=${id}`));
      expect(report.status).toBe(200);
      expect(await report.json()).toMatchObject({ filterId: id, settings: edited });
      const remove = (kind, filterId = id, options = {}) => deleteReportRoute(request(
        `view=filters&kind=${kind}&filterId=${filterId}`, { method: "DELETE", ...options }));
      expect((await remove("search", id, { headers: {} })).status).toBe(401);
      expect((await remove("search", "invalid")).status).toBe(400);
      expect((await remove("words")).status).toBe(200);
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", "other-report-profile");
      expect((await list())[id]).toBeUndefined();
      expect((await remove("search")).status).toBe(200);
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", "report-filter-test");
      expect((await list())[id]).toEqual(edited);
      expect((await remove("search")).status).toBe(200);
      expect((await list())[id]).toBeUndefined();
      expect((await searchTermsRoute(request(`filterId=${id}`))).status).toBe(404);
      const builtin = valid({ name: "Zero sales insight" });
      const builtinRequest = request("view=filters&kind=search&filterId=zero-sales", { method: "PUT", body: JSON.stringify(builtin) });
      expect((await saveReportRoute(builtinRequest)).status).toBe(200);
      expect((await list())["zero-sales"]).toEqual(builtin);
      expect((await remove("search", "zero-sales")).status).toBe(200);
      expect((await list())["zero-sales"]).toBeUndefined();
      const fallback = await searchTermsRoute(request("filterId=zero-sales"));
      expect(await fallback.json()).toMatchObject({ filterId: "", settings: { filters: {} } });
      const card = await zeroSalesRoute(new Request("https://app.test/api/ads/zero-sales", { headers: { cookie } }));
      expect((await card.json()).settings).toEqual(builtin);
      const restored = { ...builtin, name: "Saved again" };
      expect((await saveReportRoute(request("view=filters&kind=search&filterId=zero-sales", {
        method: "PUT", body: JSON.stringify(restored),
      }))).status).toBe(200);
      expect((await list())["zero-sales"]).toEqual(restored);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
