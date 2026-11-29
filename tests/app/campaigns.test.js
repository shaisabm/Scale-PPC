// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { openApp } from "./load-app.js";

it("opens the High ACOS filter on Campaigns and uses settings edited on the overview", async () => {
  localStorage.removeItem("sp-ad-filters-campaigns");
  const app = { env: "preview", realData: false };
  openApp("/Ads", app);
  const card = () => document.querySelector("[data-campaign-card]");
  const field = selector => document.querySelector(`.modal-wrap ${selector}`);
  await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
  expect(card().querySelector("h3").textContent).toBe("Campaigns with High ACOS");
  expect([...card().querySelectorAll("thead [data-gcol]")].map(th => th.dataset.gcol)).toEqual(["p", "campaign", "budget", "units", "spend", "acos"]);
  expect(card().querySelectorAll("tbody tr[data-k]")).toHaveLength(2);
  expect(card().querySelector("[data-zero-multi] .zero-count")?.textContent).toBe("+1");
  expect(card().querySelectorAll("[data-zero-multi] figure")).toHaveLength(2);
  expect(card().querySelector(".sumrow").textContent).toContain("$30.00");
  card().querySelector("[data-edit]").click();
  expect(field("[data-min=acos]").value).toBe("80");
  expect(field("[data-min=spend]").value).toBe("150");
  expect(field("[data-z=hidePaused]").checked).toBe(false);
  expect(field("[data-track=budget]").checked).toBe(true);
  field("[data-z=hidePaused]").checked = true;
  field("[data-ok]").click();
  expect(card().querySelectorAll("tbody tr[data-k]")).toHaveLength(1);

  const link = new URL(card().querySelector("a.see").href);
  expect(link.pathname).toBe("/Ads/Performance/Campaigns");
  expect(link.searchParams.get("filterId")).toBe("high-acos-campaigns");
  openApp(link.pathname + link.search, app);
  await vi.waitFor(() => expect(document.querySelector('[data-campaign-filter] [data-filter-label]')?.textContent).toBe("Campaigns with High ACOS"));
  const rows = [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain("Loose Match");
  expect(rows[0].querySelector("[data-zero-multi]")).toBeTruthy();

  openApp("/Ads", app);
  await vi.waitFor(() => expect(card()).toBeTruthy());
  card().querySelector("[data-edit]").click();
  field("[data-filter-delete]").click();
  field("[data-ok]").click();
  await vi.waitFor(() => expect(card()).toBeNull());
  openApp("/Ads", app);
  await vi.waitFor(() => expect(document.querySelector("[data-zero-card]")).toBeTruthy());
  expect(card()).toBeNull();
  localStorage.removeItem("sp-ad-filters-campaigns");
});
