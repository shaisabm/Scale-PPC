// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const card = () => document.querySelector("[data-ag-acos-card]");
const cardRows = () => [...card().querySelectorAll("tbody tr[data-k]")];

it("shows the default High ACOS group columns and carries edited settings into the drill-down", async () => {
  const fetch = stubFetch({});
  openApp("/Ads", { env: "preview", realData: false });
  await vi.waitFor(() => expect(card()).toBeTruthy());
  expect(card().querySelector("h3").textContent).toBe("Ad Groups with High ACOS");
  const labels = [...card().querySelectorAll("thead th")].map(th => th.textContent.replace(/[↓↑]/g, "").trim());
  expect(labels).toEqual(["Campaign", "Ad group", "Units", "Spend", "CPC", "ACOS"]);
  expect(cardRows()).toHaveLength(7);
  card().querySelector("[data-edit]").click();
  const acos = document.querySelector("[data-min=acos]");
  expect(acos.value).toBe("80");
  expect(document.querySelector("[data-min=spend]").value).toBe("50");
  expect(document.querySelector('[aria-label="Minimum default bid"]').disabled).toBe(true);
  acos.value = "300";
  document.querySelector("[data-ok]").click();
  expect(cardRows()).toHaveLength(1);
  const link = new URL(card().querySelector("a.see").href);
  expect(link.pathname).toBe("/Ads/Performance/AdGroups");
  expect(link.searchParams.get("filterId")).toBe("high-acos-ad-groups");
  openApp(link.pathname + link.search, { env: "preview", realData: false });
  await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(1));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Ad groups");
  expect(document.querySelector("[data-filter-label]").textContent).toBe("Ad Groups with High ACOS");
  expect(fetch).not.toHaveBeenCalled();
});

it("requests live ad-group performance for the linked filter, dates and product set", async () => {
  const row = { campaign: "Live campaign", adGroup: "Live ad group", units: 2, spend: 75, cpc: 1.5, acos: 150 };
  const fetch = stubFetch({ "GET /api/ads/keywords": {
    rows: [row], totals: row, filterId: "high-acos-ad-groups", settings: { name: "My live preset", filters: { acos: { min: 80 }, spend: { min: 50 } }, sort: "acos", dir: "desc" },
  } });
  openApp("/Ads/Performance/AdGroups?filterId=high-acos-ad-groups&from=2026-11-01&to=2026-11-08&asin=B0PRODUCTA", { realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tbody").textContent).toContain("Live ad group"));
  const [url] = fetch.mock.calls[0];
  expect(Object.fromEntries(new URL(url, location.origin).searchParams)).toEqual({
    view: "ad-group-performance", filterId: "high-acos-ad-groups", from: "2026-11-01", to: "2026-11-08", asin: "B0PRODUCTA",
  });
  expect(document.querySelector("[data-filter-label]").textContent).toBe("My live preset");
});
