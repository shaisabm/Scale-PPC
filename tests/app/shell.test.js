// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

it("has no floating help or chat buttons", () => {
  stubFetch({});
  openApp("/");
  expect(document.querySelector(".fab, [aria-label='Help'], [aria-label='Chat']")).toBeNull();
});

it("uses the shared searchable product picker to filter Dashboard rows", () => {
  stubFetch({});
  openApp("/");
  const click = selector => document.querySelector(selector).click();
  const rows = () => [...document.querySelectorAll("#grid .title-cell")];
  expect(rows()).toHaveLength(2);
  click("[data-products]");
  const search = document.querySelector("[data-product-search]");
  search.value = "DEMO-02";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.querySelectorAll(".products-pop [data-asin]")).toHaveLength(1);
  click('.products-pop [data-asin="SKU-B2"]');
  click("#apply");
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("SKU-B2");
});
