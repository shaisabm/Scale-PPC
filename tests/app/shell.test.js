// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

it("has no floating help or chat buttons", () => {
  stubFetch({});
  openApp("/");
  expect(document.querySelector(".fab, [aria-label='Help'], [aria-label='Chat']")).toBeNull();
});

it("does not expose Ads/LinkAdsWithAsin in the Ads menu or router", () => {
  stubFetch({});
  const SP = openApp("/Ads/SearchTermTrend");
  expect(SP.pages["/Ads/LinkAdsWithAsin"]).toBeUndefined();
  expect(document.querySelector('#subnav a[href="/Ads/LinkAdsWithAsin"]')).toBeNull();
  expect([...document.querySelectorAll("#subnav h5")].map(h => h.textContent)).not.toContain("Settings");
  document.querySelector("#page-title").click();
  expect(document.querySelector(".popover").textContent).not.toContain("Link ads with ASINs");

  openApp("/Ads/LinkAdsWithAsin");
  expect(document.querySelector("#page-title-text").textContent).toBe("Page not found");
  expect(document.querySelector("#view").textContent).toContain("Page not found");
});

it("renders 5 period cards without removed Dashboard filters and supports search and CSV export", async () => {
  stubFetch({});
  openApp("/", { env: "development", realData: false });
  expect(document.querySelector("#date-btn")).toBeNull();
  expect(document.querySelector("[data-products]")).toBeNull();
  expect(document.querySelector("#apply")).toBeNull();
  expect([...document.querySelectorAll(".sales-cards .dash-card h4")].map(h => h.textContent)).toEqual([
    "Today",
    "Yesterday",
    "7 Days",
    "14 Days",
    "30 Days",
  ]);
  const rows = () => [...document.querySelectorAll("#grid .title-cell")];
  expect(rows()).toHaveLength(2);
  const search = document.querySelector("#instant");
  search.value = "SKU-B2";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("SKU-B2");
  const save = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dashboard-export");
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    document.querySelector("#download").click();
    const reader = new FileReader();
    reader.readAsText(save.mock.calls[0][0]);
    await vi.waitFor(() => {
      expect(reader.result).toContain("SKU-B2");
      expect(reader.result).not.toContain("SKU-A1");
    });
  } finally {
    save.mockRestore();
    anchor.mockRestore();
  }
});
