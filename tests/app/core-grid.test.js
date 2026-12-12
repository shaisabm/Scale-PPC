// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

it("keeps null grid metrics last in both sort directions", () => {
  stubFetch({});
  const SP = openApp("/");
  const rows = [
    { name: "unknown", metric: null },
    { name: "high", metric: 20 },
    { name: "low", metric: 10 },
  ];
  const sortedNames = dir => {
    const host = document.createElement("div");
    host.innerHTML = SP.grid({
      id: `null-metric-${dir}`,
      rows,
      cols: [{ key: "name", label: "Name" }, { key: "metric", label: "Metric" }],
      sortKey: "metric",
      dir,
      search: false,
      noFoot: true,
    });
    return [...host.querySelectorAll("tbody tr")].map(row => row.children[0].textContent);
  };

  expect(sortedNames(1)).toEqual(["low", "high", "unknown"]);
  expect(sortedNames(-1)).toEqual(["high", "low", "unknown"]);
});

it("can leave out the search box but keep Columns, and page with the insight cards' pager", () => {
  stubFetch({});
  const SP = openApp("/");
  const host = document.createElement("div");
  document.body.append(host);
  SP.wireCommon(host);
  const rows = Array.from({ length: 32 }, (_, i) => ({ _k: String(i), name: `term ${i + 1}`, clicks: 100 - i }));
  host.innerHTML = SP.grid({ id: "rows-pager", columns: true, instantSearch: false, rowsPager: true, pageSize: 20, sortKey: "clicks", rows, cols: [{ key: "name", label: "Name" }, { key: "clicks", label: "Clicks" }] });
  const names = () => [...host.querySelectorAll("tbody tr[data-k]")].map(tr => tr.children[0].textContent);
  const pager = () => host.querySelector(".grid-foot .zero-pager");
  expect(host.querySelector("[data-gsearch]")).toBeNull();
  expect(host.querySelector("[data-gcols]").textContent).toBe("Columns");
  expect(host.querySelector(".grid-foot .pager")).toBeNull();
  expect([...pager().querySelectorAll("[data-gpsize] option")].map(o => [o.value, o.hasAttribute("selected")])).toEqual([["7", false], ["10", false], ["20", true], ["30", false], ["50", false]]);
  expect(pager().querySelector(".zero-showing").textContent).toBe("1–20 of 32");
  expect([...pager().querySelectorAll("button, :scope > span:not(.zero-showing)")].map(el => el.textContent)).toEqual(["‹ Previous", "Page 1 of 2", "Next ›"]);
  expect(pager().querySelector("[data-gpage=prev]").disabled).toBe(true);
  expect(names()).toHaveLength(20);
  pager().querySelector("[data-gpage=next]").click();
  expect(names()).toEqual(rows.slice(20).map(r => r.name));
  expect(pager().querySelector(".zero-showing").textContent).toBe("21–32 of 32");
  expect(pager().querySelector("[data-gpage=next]").disabled).toBe(true);
  const size = pager().querySelector("[data-gpsize]");
  size.value = "50";
  size.dispatchEvent(new Event("change", { bubbles: true }));
  expect(names()).toHaveLength(32);
  expect(pager().querySelector(".zero-showing").textContent).toBe("1–32 of 32");
  // One page needs no Previous or Next.
  expect(pager().querySelector("[data-gpage]")).toBeNull();
  host.remove();
});

it("uses numeric comparison filters (And/Or, >=, <=, Has value, Has no value) for number columns", () => {
  stubFetch({});
  const SP = openApp("/");
  const host = document.createElement("div");
  document.body.append(host);
  SP.wireCommon(host);
  const rows = [
    { _k: "a", name: "alpha", bid: 0.4, orders: 0, clicks: 0 },
    { _k: "b", name: "beta", bid: 0.9, orders: 3, clicks: 15 },
    { _k: "c", name: "gamma", bid: 1.5, orders: 1, clicks: 8 },
    { _k: "d", name: "delta", bid: null, orders: null, clicks: 5 },
  ];
  host.innerHTML = SP.grid({
    id: "num-filter-grid",
    rows,
    columnFilters: new Map(),
    cols: [
      { key: "name", label: "Name" },
      { key: "bid", label: "Bid", align: "r" },
      { key: "orders", label: "Orders", align: "r", blankZero: true },
      { key: "clicks", label: "Clicks", align: "r" },
    ],
  });
  const shown = () => [...host.querySelectorAll("tbody tr[data-k]")].map(tr => tr.children[0].textContent);
  const click = sel => document.querySelector(sel).click();

  // Text column still uses searchable checkboxes.
  click('[data-gfilter="name"]');
  expect(document.querySelector(".grid-filter-pop input[type=search]")).not.toBeNull();
  click('[data-gfilter="name"]');

  // Numeric column opens the condition popover.
  click('[data-gfilter="bid"]');
  const pop = () => document.querySelector(".grid-num-filter-pop");
  expect(pop().textContent).toContain("Show items with value that:");
  expect([...pop().querySelectorAll('[data-gfilter-op="0"] option')].map(o => o.textContent)).toEqual([
    ">= More than or equal to", "<= Less than or equal to", "Has value", "Has no value",
  ]);
  expect([...pop().querySelectorAll("[data-gfilter-join] option")].map(o => o.textContent)).toEqual(["And", "Or"]);
  expect(pop().querySelector("[data-gfilter-apply]").disabled).toBe(true);

  // Range filter with And: 0.5 <= bid <= 1.2.
  const op0 = pop().querySelector('[data-gfilter-op="0"]');
  const val0 = pop().querySelector('[data-gfilter-val="0"]');
  const op1 = pop().querySelector('[data-gfilter-op="1"]');
  const val1 = pop().querySelector('[data-gfilter-val="1"]');
  op0.value = "gte";
  val0.value = "0.5";
  val0.dispatchEvent(new Event("input", { bubbles: true }));
  expect(pop().querySelector("[data-gfilter-apply]").disabled).toBe(false);
  op1.value = "lte";
  val1.value = "1.2";
  val1.dispatchEvent(new Event("input", { bubbles: true }));
  click("[data-gfilter-apply]");
  expect(shown()).toEqual(["beta"]);
  expect(host.querySelector('[data-gfilter="bid"]').classList.contains("active")).toBe(true);

  // Re-opening restores saved values; switching to Or: bid <= 0.5 OR Has no value.
  click('[data-gfilter="bid"]');
  expect(pop().querySelector('[data-gfilter-val="0"]').value).toBe("0.5");
  expect(pop().querySelector('[data-gfilter-op="1"]').value).toBe("lte");
  pop().querySelector('[data-gfilter-op="0"]').value = "lte";
  pop().querySelector('[data-gfilter-join]').value = "or";
  pop().querySelector('[data-gfilter-op="1"]').value = "none";
  pop().querySelector('[data-gfilter-op="1"]').dispatchEvent(new Event("change", { bubbles: true }));
  expect(pop().querySelector('[data-gfilter-val="1"]').disabled).toBe(true);
  click("[data-gfilter-apply]");
  expect(shown()).toEqual(["alpha", "delta"]);

  click('[data-gfilter="bid"]');
  click("[data-gfilter-remove]");
  expect(shown()).toEqual(["alpha", "beta", "gamma", "delta"]);

  // blankZero column treats 0 and null as absent for both "Has value" and numeric comparisons.
  click('[data-gfilter="orders"]');
  pop().querySelector('[data-gfilter-op="0"]').value = "has";
  pop().querySelector('[data-gfilter-op="0"]').dispatchEvent(new Event("change", { bubbles: true }));
  expect(pop().querySelector('[data-gfilter-val="0"]').disabled).toBe(true);
  click("[data-gfilter-apply]");
  expect(shown()).toEqual(["beta", "gamma"]);
  click('[data-gfilter="orders"]');
  pop().querySelector('[data-gfilter-op="0"]').value = "gte";
  pop().querySelector('[data-gfilter-op="0"]').dispatchEvent(new Event("change", { bubbles: true }));
  pop().querySelector('[data-gfilter-val="0"]').value = "0";
  pop().querySelector('[data-gfilter-val="0"]').dispatchEvent(new Event("input", { bubbles: true }));
  click("[data-gfilter-apply]");
  expect(shown()).toEqual(["beta", "gamma"]);
  click('[data-gfilter="orders"]');
  click("[data-gfilter-remove]");

  click('[data-gfilter="clicks"]');
  pop().querySelector('[data-gfilter-op="0"]').value = "has";
  pop().querySelector('[data-gfilter-op="0"]').dispatchEvent(new Event("change", { bubbles: true }));
  click("[data-gfilter-apply]");
  expect(shown()).toEqual(["alpha", "beta", "gamma", "delta"]);
  click('[data-gfilter="clicks"]');
  pop().querySelector('[data-gfilter-op="0"]').value = "gte";
  pop().querySelector('[data-gfilter-op="0"]').dispatchEvent(new Event("change", { bubbles: true }));
  pop().querySelector('[data-gfilter-val="0"]').value = "0";
  pop().querySelector('[data-gfilter-val="0"]').dispatchEvent(new Event("input", { bubbles: true }));
  click("[data-gfilter-apply]");
  expect(shown()).toEqual(["alpha", "beta", "gamma", "delta"]);
  host.remove();
});

it("lets table columns be resized by dragging their right edge and keeps widths across sort refreshes", async () => {
  stubFetch({});
  const SP = openApp("/");
  const host = document.createElement("div");
  document.body.append(host);
  SP.wireCommon(host);
  host.innerHTML = SP.grid({
    id: "resizable",
    rows: [{ _k: "1", name: "Beta", clicks: 10 }, { _k: "2", name: "Alpha", clicks: 20 }],
    cols: [{ key: "name", label: "Name", w: 160 }, { key: "clicks", label: "Clicks", align: "r" }],
    sortKey: "clicks",
    dir: -1,
    noFoot: true,
  });

  const table = () => host.querySelector('[data-grid="resizable"]');
  const nameHandle = () => host.querySelector('[data-gresize="name"]');
  const nameTh = nameHandle().closest("th");
  nameHandle().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 200 }));
  expect(table().classList.contains("is-resized")).toBe(true);
  expect(table().style.width).toBe("280px");
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 260 }));
  expect(table().querySelector('col[data-gcol-w="name"]').style.width).toBe("220px");
  expect(table().style.width).toBe("340px");
  nameTh.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 260 }));
  // Trailing click on the resized header does not trigger a sort, while clicking Name afterwards sorts normally.
  nameTh.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(SP._grids.resizable.sortKey).toBe("clicks");
  await new Promise(resolve => setTimeout(resolve, 0));
  host.querySelector('[data-gsort="name"]').click();
  expect(SP._grids.resizable.sortKey).toBe("name");
  expect(table().classList.contains("is-resized")).toBe(true);
  expect(table().querySelector('col[data-gcol-w="name"]').style.width).toBe("220px");
  host.remove();
});

it("matches multi-product rows, trimmed queries and non-null filterText in instant search, and restores initial grid state", () => {
  stubFetch({});
  const SP = openApp("/");
  const host = document.createElement("div");
  document.body.append(host);
  SP.wireCommon(host);
  const rows = [
    { _k: "1", title: "Blue Rope", state: "enabled", acos: null, products: [{ asin: "B0BLUE", title: "Blue Rope" }] },
    { _k: "2", title: "Blue Rope", state: "paused", acos: 45, products: [{ asin: "B0BLUE", title: "Blue Rope" }, { asin: "B0GREY", title: "Grey Rope" }] },
  ];
  host.innerHTML = SP.grid({
    id: "instant-multi",
    q: "  grey rope ",
    hidden: new Set(["acos"]),
    rows,
    cols: [
      { key: "title", label: "Product" },
      { key: "state", label: "State", filterText: v => (v === "paused" ? "Paused" : "Enabled") },
      { key: "acos", label: "ACOS", align: "r", filterText: v => (v == null ? "Unavailable" : `${v.toFixed(2)}%`) },
    ],
    noFoot: true,
  });
  const input = host.querySelector('[data-gsearch="instant-multi"]');
  const shown = () => [...host.querySelectorAll("tbody tr[data-k]")].map(tr => tr.dataset.k);
  expect(input.value).toBe("  grey rope ");
  expect(shown()).toEqual(["2"]);
  expect([...host.querySelectorAll("thead th")].map(th => th.firstChild.textContent.trim())).toEqual(["Product", "State"]);

  input.value = "45.00%";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(shown()).toEqual(["2"]);

  input.value = "Unavailable";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(shown()).toEqual([]);
  host.remove();
});

it("marks expanded detail rows with .open and limits instant search with searchFields", async () => {
  const SP = await openApp("/");
  const host = document.createElement("div");
  document.body.appendChild(host);
  host.innerHTML = SP.grid({
    id: "pd-search-open",
    searchFields: ["name"],
    details: r => `<div class="det-box">Detail for ${r.id}</div>`,
    cols: [
      { key: "_det", label: "Details", sort: false, det: true },
      { key: "name", label: "Name" },
      { key: "hiddenCol", label: "Note" },
    ],
    rows: [
      { _k: "R1", id: "R1", name: "Cordless Rope", hiddenCol: "Top secret" },
      { _k: "R2", id: "R2", name: "Weighted Mat", hiddenCol: "Blue" },
    ],
  });
  SP.wireCommon(host);

  host.querySelector('[data-gdet="R1"]').click();
  expect(host.querySelector('tr[data-k="R1"]').classList.contains("open")).toBe(true);
  expect(host.querySelector(".det-box").textContent).toBe("Detail for R1");

  const search = host.querySelector('[data-gsearch="pd-search-open"]');
  search.value = "secret";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(host.querySelectorAll("tbody tr[data-k]")).toHaveLength(0);

  search.value = "Cordless";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect([...host.querySelectorAll("tbody tr[data-k]")].map(tr => tr.dataset.k)).toEqual(["R1"]);
  host.remove();
});
