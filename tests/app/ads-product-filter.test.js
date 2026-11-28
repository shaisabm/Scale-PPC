// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { openApp, stubNavigation } from "./load-app.js";

const term = (n, asin = "B0PRODUCTA") => ({ term: `search term ${n}`, sponsored: "Products", asin, impressions: 100 + n, clicks: 10 + n, pl: -(20 + n) });
const response = (page, asins) => {
  const rows = (asins?.length ? [term(1, asins[0]), term(2, asins[0])] : Array.from({ length: 11 }, (_, i) => term(i + 1)));
  return {
    page, pageSize: 7, total: rows.length,
    rows: rows.slice(page * 7, page * 7 + 7),
    totals: { impressions: 700, clicks: 70, pl: -50 },
    coverage: { SP_SEARCH: { days: 30, expectedDays: 30 }, SB_SEARCH: { days: 30, expectedDays: 30 } },
  };
};

describe("Insights overview product filter", () => {
  it("reloads every insight card with asin on Apply", async () => {
    stubNavigation();
    const fetch = vi.fn(async url => {
      const u = new URL(url, location.origin);
      if (u.pathname === "/api/ads/search-terms" && u.searchParams.get("view") === "catalog") {
        return new Response(JSON.stringify({ products: [{ asin: "B0PRODUCTA", sku: "", title: "Weighted Jump Rope", short: "Weighted Jump Rope", image: null, hue: 120 }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const asin = u.searchParams.get("asin");
      return new Response(JSON.stringify(response(Number(u.searchParams.get("page") || 0), asin ? asin.split(",") : null)), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    openApp("/Ads");
    await vi.waitFor(() => expect(document.querySelector("[data-products]")).not.toBeNull());
    document.querySelector("[data-products]").click();
    await vi.waitFor(() => expect(document.querySelector(".products-pop")).not.toBeNull());
    document.querySelector(".product-pick-row input").click();
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes("asin="))).toBe(true));
    const card = document.querySelector("[data-zero-card]");
    expect(card.querySelectorAll("tbody tr[data-k]").length).toBeLessThanOrEqual(7);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("/api/ads/")).length).toBeGreaterThan(6);
  });

  it("loads account products for the picker with real data", async () => {
    stubNavigation();
    const fetch = vi.fn(async url => {
      const u = new URL(url, location.origin);
      if (u.pathname === "/api/ads/search-terms" && u.searchParams.get("view") === "catalog") {
        return new Response(JSON.stringify({ products: [{ asin: "B0REAL0001", sku: "", title: "Cordless Battle Ropes", short: "Cordless Battle Ropes", image: "/api/ads/product-image?asin=B0REAL0001", hue: 200 }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify(response(0)), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    openApp("/Ads");
    await vi.waitFor(() => expect(document.querySelector("[data-products]")).not.toBeNull());
    document.querySelector("[data-products]").click();
    await vi.waitFor(() => expect(document.querySelector(".products-pop")).not.toBeNull());
    expect(document.body.textContent).toContain("B0REAL0001");
    expect(document.body.textContent).not.toContain("DEMO1001AA");
    expect(document.querySelector(".product-pick-img")?.getAttribute("src")).toContain("B0REAL0001");
  });

  it("filters sample data when a product is selected", async () => {
    stubNavigation();
    openApp("/Ads", { env: "development", realData: false });
    await vi.waitFor(() => expect(document.querySelector("[data-products]")).not.toBeNull());
    const allRows = () => document.querySelector("[data-zero-card]").querySelectorAll("tbody tr[data-k]").length;
    const before = allRows();
    document.querySelector("[data-products]").click();
    await vi.waitFor(() => expect(document.querySelector(".products-pop")).not.toBeNull());
    document.querySelector(".product-pick-row input").click();
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(allRows()).toBeLessThan(before));
  });
});