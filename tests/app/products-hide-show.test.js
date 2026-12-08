// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

const LIVE_PRODUCTS = [
  {
    asin: "B0GWFSPMYQ",
    sku: "SLX-HGS-01-New",
    title: "Cordless Battle Ropes for Home Gym, Weighted Ropeless Jump Rope for Women",
    price: 26.99,
    status: "Active",
    hidden: false,
    image: "/api/ads/product-image?asin=B0GWFSPMYQ",
    packageDimensions: { length: 17.874, width: 8.11, height: 2.874 },
    unitWeight: 4.3439,
    productionCost: 8.5,
    freightCost: null,
    productionTime: null,
    freightTime: null,
    stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    preferredSku: "",
  },
  {
    asin: "B0GV9B5Z8H",
    sku: "SLX-HGS-02",
    title: "Cordless Battle Ropes for Home Gym, Weighted Ropeless Jump Rope for Women",
    price: 26.99,
    status: "Active",
    hidden: false,
    image: "/api/ads/product-image?asin=B0GV9B5Z8H",
    packageDimensions: { length: 17.795, width: 8.07, height: 2.835 },
    unitWeight: 4.5,
    productionCost: null,
    freightCost: null,
    productionTime: null,
    freightTime: null,
    stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    preferredSku: "",
  },
  {
    asin: "B0HMPR79CZ",
    sku: "SLX-CJR-01",
    title: "Ropeless Jump Rope with Counter, Weighted Cordless for Women",
    price: 14.99,
    status: "Active",
    hidden: true,
    image: "/api/ads/product-image?asin=B0HMPR79CZ",
    packageDimensions: null,
    unitWeight: null,
    productionCost: null,
    freightCost: null,
    productionTime: null,
    freightTime: null,
    stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    preferredSku: "",
  },
];

describe("/Products/HideShow (sample mode)", () => {
  it("reuses SP.grid with expected headers, search, sorting, column filters, bulk hide/show, and CSV export", async () => {
    stubFetch({});
    openApp("/Products/HideShow", { env: "preview", realData: false });

    expect(document.querySelector("#page-title-text").textContent).toBe("Hide/show product");
    expect([...document.querySelectorAll(".act")].map(b => b.textContent.trim())).toEqual(["Refresh products", "Download as CSV"]);
    expect(document.querySelector("[data-gcols]")).toBeNull();

    const headers = [...document.querySelectorAll('[data-grid="hs"] thead th')].map(th => th.textContent.replace(/[↓↑]/g, "").trim());
    expect(headers).toEqual(["", "Hide", "Status", "Product", "Price", "Title", "ASIN", "SKU", "Action"]);
    expect(document.querySelector('[data-grid="hs"] [data-gsort="hide"]')).not.toBeNull();
    expect(document.querySelector('[data-grid="hs"] [data-gsort="status"]')).not.toBeNull();
    expect(document.querySelector('[data-grid="hs"] [data-gsort="price"]')).not.toBeNull();
    expect(document.querySelector('[data-grid="hs"] [data-gsort="title"]')).toBeNull();
    expect(document.querySelector('[data-grid="hs"] [data-gsort="asin"]')).toBeNull();
    expect(document.querySelector('[data-grid="hs"] [data-gsort="sku"]')).toBeNull();
    expect(document.querySelector('[data-gfoot="hs"]').textContent).toBe("Items 1 to 3 of 3");

    // Validation messages before selecting value/rows.
    document.querySelector("[data-update]").click();
    expect(document.querySelector("#toast").textContent).toBe("Choose Yes or No first.");

    document.querySelector("[data-select]").click();
    document.querySelector(".popover button").click(); // "Yes"
    document.querySelector("[data-update]").click();
    expect(document.querySelector("#toast").textContent).toBe("Select at least one product.");

    // Bulk hide first product.
    document.querySelector('[data-gchk="DEMO1001AA"]').click();
    document.querySelector("[data-update]").click();
    expect(document.querySelector("#toast").textContent).toBe("1 product updated.");
    expect(document.querySelector('tr[data-k="DEMO1001AA"] td:nth-child(2)').textContent).toBe("Yes");
    expect(document.querySelector('[data-gchk="DEMO1001AA"]').checked).toBe(false);

    // Column filter by Hide = Yes narrows table to 1 row.
    document.querySelector('[data-gfilter="hide"]').click();
    const yesBox = [...document.querySelectorAll(".grid-filter-list label")].find(l => l.textContent.trim() === "Yes").querySelector("input");
    yesBox.click();
    document.querySelector("[data-gfilter-apply]").click();
    expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(1);
    expect(document.querySelector('[data-gfoot="hs"]').textContent).toBe("Items 1 to 1 of 1");

    // CSV export includes only the filtered visible row.
    const save = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:hs-csv");
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector("[data-act=hscsv]").click();
      const reader = new FileReader();
      reader.readAsText(save.mock.calls[0][0]);
      await vi.waitFor(() => {
        expect(reader.result).toContain("Hide,Status,Price,Title,ASIN,SKU");
        expect(reader.result).toContain("Yes,Active,24.99");
        expect(reader.result).toContain("DEMO1001AA");
        expect(reader.result).not.toContain("DEMO1002BB");
      });
    } finally {
      save.mockRestore();
      anchor.mockRestore();
    }

    // Instant search works after removing column filter.
    document.querySelector('[data-gfilter="hide"]').click();
    document.querySelector("[data-gfilter-remove]").click();
    const search = document.querySelector('[data-gsearch="hs"]');
    search.value = "DEMO-03";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect([...document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')].map(r => r.dataset.k)).toEqual(["DEMO1003CC"]);
  });

  it("opens the Edit product modal from the green Action icon and saves fields", () => {
    stubFetch({});
    openApp("/Products/HideShow", { env: "preview", realData: false });

    document.querySelector('[data-edit-product="DEMO1001AA"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    expect(modal).not.toBeNull();
    expect(modal.querySelector(".modal-head h3").textContent).toBe("Edit product DEMO1001AA");
    expect(modal.querySelector(".prod-edit-summary").textContent).toContain("Package Dimensions: 17.874 x 8.11 x 2.874 inches");
    expect(modal.querySelector(".prod-edit-summary").textContent).toContain("Unit Weight: 4.3439 pounds");
    expect(modal.querySelector('[name="productionCost"]').value).toBe("8.50");

    // Validation keeps modal open on invalid whole-number input.
    modal.querySelector('[name="productionTime"]').value = "2.5";
    modal.querySelector("[data-ok]").click();
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Production time");

    // Valid edit persists and updates Discontinued / hide -> Hide column.
    modal.querySelector('[name="productionTime"]').value = "12";
    modal.querySelector('[name="freightCost"]').value = "1.45";
    modal.querySelector('[name="stockInbound"]').value = "30";
    modal.querySelector('[name="unitsPerCarton"]').value = "24";
    modal.querySelector('[name="preferredSku"]').value = "PREF-01";
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();

    expect(document.querySelector(".prod-edit-modal")).toBeNull();
    expect(document.querySelector('tr[data-k="DEMO1001AA"] td:nth-child(2)').textContent).toBe("Yes");

    // Re-opening displays the saved values.
    document.querySelector('[data-edit-product="DEMO1001AA"]').click();
    const reopened = document.querySelector(".prod-edit-modal");
    expect(reopened.querySelector('[name="freightCost"]').value).toBe("1.45");
    expect(reopened.querySelector('[name="productionTime"]').value).toBe("12");
    expect(reopened.querySelector('[name="stockInbound"]').value).toBe("30");
    expect(reopened.querySelector('[name="unitsPerCarton"]').value).toBe("24");
    expect(reopened.querySelector('[name="preferredSku"]').value).toBe("PREF-01");
    expect(reopened.querySelector('[name="hidden"]').checked).toBe(true);
  });
});

describe("/Products/HideShow (live mode)", () => {
  it("loads products from /api/products, renders product images, persists bulk updates, modal saves, and refreshes", async () => {
    let rowsState = structuredClone(LIVE_PRODUCTS);
    let resolveRefresh;
    const fetch = stubFetch({
      "GET /api/products": () => ({ products: rowsState }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        if (body.action === "bulkHide") {
          const set = new Set(body.asins);
          rowsState = rowsState.map(p => (set.has(p.asin) ? { ...p, hidden: body.hidden } : p));
          return { updated: set.size, products: rowsState };
        }
        if (body.action === "update") {
          if (body.preferredSku === "FAIL") return { status: 500, json: { error: "Save failed on server" } };
          rowsState = rowsState.map(p => (p.asin === body.asin ? { ...p, ...body } : p));
          return { product: rowsState.find(p => p.asin === body.asin), products: rowsState };
        }
        if (body.action === "refresh") {
          return new Promise(resolve => { resolveRefresh = resolve; });
        }
        return { status: 400, json: { error: "Unexpected" } };
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });

    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(3));
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"] img.zero-thumb').getAttribute("src")).toBe("/api/ads/product-image?asin=B0GWFSPMYQ");
    expect(document.querySelector('tr[data-k="B0HMPR79CZ"] td:nth-child(2)').textContent).toBe("Yes");
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"] td:nth-child(5)').textContent).toBe("$26.99");
    expect(document.querySelector('[data-gfoot="hs"]').textContent).toBe("Items 1 to 3 of 3");

    // Bulk Update calls POST /api/products with bulkHide.
    document.querySelector('[data-gchk="B0HMPR79CZ"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "No").click();
    document.querySelector("[data-update]").click();
    await vi.waitFor(() => expect(document.querySelector('tr[data-k="B0HMPR79CZ"] td:nth-child(2)').textContent).toBe("No"));

    // Modal failure keeps dialog open and displays error; retry succeeds and updates table.
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    expect(modal.querySelector('[name="productionCost"]').value).toBe("8.50");
    modal.querySelector('[name="preferredSku"]').value = "FAIL";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Save failed on server"));
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();

    modal.querySelector('[name="preferredSku"]').value = "SLX-PREF";
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"] td:nth-child(2)').textContent).toBe("Yes");

    // Refresh products blocks repeat clicks while in flight and shows warnings if any.
    const refreshBtn = document.querySelector("[data-act=refresh]");
    refreshBtn.click();
    refreshBtn.click();
    const refreshCalls = fetch.mock.calls.filter(([, init]) => init?.body && JSON.parse(init.body).action === "refresh");
    expect(refreshCalls).toHaveLength(1);
    resolveRefresh({ products: rowsState, warnings: ["Pricing throttled"] });
    await vi.waitFor(() => expect(document.querySelector("[data-hs-status]").textContent).toContain("Pricing throttled"));
    expect(refreshBtn.disabled).toBe(false);
  });

  it("redirects signed-out users to sign-in on 401", async () => {
    stubFetch({ "GET /api/products": { status: 401, json: { error: "Sign in required." } } });
    const assign = stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FProducts%2FHideShow"));
  });
});
