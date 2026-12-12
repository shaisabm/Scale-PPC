// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
});

const LIVE_PRODUCTS = [
  {
    asin: "B0GWFSPMYQ",
    skus: ["SLX-HGS-01-New"],
    title: "Cordless Battle Ropes for Home Gym, Weighted Ropeless Jump Rope for Women",
    price: 26.99,
    status: "Active",
    hidden: false,
    image: "/api/ads/product-image?asin=B0GWFSPMYQ",
    packageDimensions: { length: 17.874, width: 8.11, height: 2.874 },
    unitWeight: 4.3439,
    productionCost: 8.5,
    freightCost: null,
    productionLeadTime: null,
    freightLeadTime: null,
    stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    preferredSku: "",
  },
  {
    asin: "B0GV9B5Z8H",
    skus: ["SLX-HGS-02"],
    title: "Cordless Battle Ropes for Home Gym, Weighted Ropeless Jump Rope for Women",
    price: 26.99,
    status: "Active",
    hidden: false,
    image: "/api/ads/product-image?asin=B0GV9B5Z8H",
    packageDimensions: { length: 17.795, width: 8.07, height: 2.835 },
    unitWeight: 4.5,
    productionCost: null,
    freightCost: null,
    productionLeadTime: null,
    freightLeadTime: null,
    stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    preferredSku: "",
  },
  {
    asin: "B0HMPR79CZ",
    skus: ["SLX-CJR-01"],
    title: "Ropeless Jump Rope with Counter, Weighted Cordless for Women",
    price: 14.99,
    status: "Active",
    hidden: true,
    image: "/api/ads/product-image?asin=B0HMPR79CZ",
    packageDimensions: null,
    unitWeight: null,
    productionCost: null,
    freightCost: null,
    productionLeadTime: null,
    freightLeadTime: null,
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
    // Sample-mode save focuses the newly rendered Edit button for the saved product.
    expect(document.activeElement).toBe(document.querySelector('[data-edit-product="DEMO1001AA"]'));

    // If a column filter hides the saved product row, focus moves to a stable page control instead.
    document.querySelector('[data-edit-product="DEMO1002BB"]').click();
    const hideModal = document.querySelector(".prod-edit-modal");
    hideModal.querySelector('[name="hidden"]').checked = true;
    // Activate filter for Hide=No first, or search for DEMO1003CC before saving via search fallback:
    hideModal.querySelector("[data-ok]").click();
    document.querySelector('[data-gfilter="hide"]').click();
    [...document.querySelectorAll(".grid-filter-list label")].find(l => l.textContent.trim() === "No").querySelector("input").click();
    document.querySelector("[data-gfilter-apply]").click();
    document.querySelector('[data-edit-product="DEMO1003CC"]').click();
    const filteredModal = document.querySelector(".prod-edit-modal");
    filteredModal.querySelector('[name="hidden"]').checked = true;
    filteredModal.querySelector("[data-ok]").click();
    expect(document.querySelector('[data-edit-product="DEMO1003CC"]')).toBeNull();
    expect(document.activeElement).toBe(document.querySelector('[data-gsearch="hs"]'));

    // Re-opening displays the saved values (clear filter first).
    document.querySelector('[data-gfilter="hide"]').click();
    document.querySelector("[data-gfilter-remove]").click();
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
    let resolveSlowSave;
    const postBodies = [];
    const fetch = stubFetch({
      "GET /api/products": () => ({ products: rowsState }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        postBodies.push(body);
        if (body.action === "bulkHide") {
          const set = new Set(body.asins);
          rowsState = rowsState.map(p => (set.has(p.asin) ? { ...p, hidden: body.hidden } : p));
          return { saved: true, updated: set.size, products: rowsState };
        }
        if (body.action === "update") {
          if (body.preferredSku === "FAIL") return { status: 500, json: { error: "Save failed on server" } };
          if (body.preferredSku === "SLOW-FAIL") {
            return new Promise(resolve => {
              resolveSlowSave = () => resolve({ status: 500, json: { error: "Delayed failure" } });
            });
          }
          rowsState = rowsState.map(p => (p.asin === body.asin ? { ...p, ...body } : p));
          return { saved: true, product: rowsState.find(p => p.asin === body.asin), products: rowsState };
        }
        if (body.action === "refresh") {
          return new Promise(resolve => { resolveRefresh = resolve; });
        }
        return { status: 400, json: { error: "Unexpected" } };
      },
    });
    stubNavigation();
    rowsState[0].productionCost = 8.514;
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

    // Hidden-only edit omits untouched multi-decimal cost (loaded as 8.514, rendered as 8.51).
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    let modal = document.querySelector(".prod-edit-modal");
    expect(modal.querySelector('[name="productionCost"]').value).toBe("8.51");
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(postBodies.at(-1)).toEqual({ action: "update", asin: "B0GWFSPMYQ", expectedVersion: "", hidden: true });
    rowsState[0].hidden = false;

    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="productionCost"]').value = "9.25";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(postBodies.at(-1)).toEqual({ action: "update", asin: "B0GWFSPMYQ", expectedVersion: "", productionCost: 9.25 });
    expect(document.activeElement).toBe(document.querySelector('[data-edit-product="B0GWFSPMYQ"]'));

    // Lead times go out, and come back, under the Products API's names; the SKU shown is the first known one.
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"]').textContent).toContain("SLX-HGS-01-New");
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="productionTime"]').value = "21";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(postBodies.at(-1)).toEqual({ action: "update", asin: "B0GWFSPMYQ", expectedVersion: "", productionLeadTime: 21 });
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    expect(document.querySelector('.prod-edit-modal [name="productionTime"]').value).toBe("21");
    document.querySelector(".prod-edit-modal [data-close]").click();

    // While save is in flight, inputs & backdrop dismissal are locked; once settled, values stay and backdrop works.
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".prod-edit-modal");
    const okBtn = modal.querySelector("[data-ok]");
    expect(okBtn.type).toBe("submit");
    expect(okBtn.getAttribute("form")).toBe("prod-edit-form-B0GWFSPMYQ");
    modal.querySelector('[name="preferredSku"]').value = "SLOW-FAIL";
    modal.querySelector("[data-prod-edit-form]").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(modal.querySelector('[name="productionCost"]').disabled).toBe(true);
    modal.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();
    resolveSlowSave();
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Delayed failure"));
    expect(modal.querySelector('[name="productionCost"]').disabled).toBe(false);
    expect(modal.querySelector('[name="preferredSku"]').value).toBe("SLOW-FAIL");
    modal.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(document.querySelector(".prod-edit-modal")).toBeNull();

    // Modal failure keeps dialog open and displays error; retry succeeds, focuses Edit button, and sends changed fields.
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".prod-edit-modal");
    expect(modal.querySelector('[name="productionCost"]').value).toBe("9.25");
    modal.querySelector('[name="preferredSku"]').value = "FAIL";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Save failed on server"));
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();

    modal.querySelector('[name="preferredSku"]').value = "SLX-PREF";
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"] td:nth-child(2)').textContent).toBe("Yes");
    expect(document.activeElement).toBe(document.querySelector('[data-edit-product="B0GWFSPMYQ"]'));

    // Incomplete numeric input reporting validity.badInput is rejected instead of treated as blank/0.
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".prod-edit-modal");
    const stockInput = modal.querySelector('[name="stockProduction"]');
    stockInput.value = "";
    Object.defineProperty(stockInput, "validity", { value: { badInput: true }, configurable: true });
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Production");
    modal.querySelector("[data-close]").click();

    // Refresh products blocks repeat clicks AND blocks modal Save while in flight.
    const refreshBtn = document.querySelector("[data-act=refresh]");
    refreshBtn.click();
    refreshBtn.click();
    const refreshCalls = fetch.mock.calls.filter(([, init]) => init?.body && JSON.parse(init.body).action === "refresh");
    expect(refreshCalls).toHaveLength(1);
    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    const duringRefreshModal = document.querySelector(".prod-edit-modal");
    duringRefreshModal.querySelector('[name="productionCost"]').value = "12.00";
    duringRefreshModal.querySelector("[data-ok]").click();
    expect(duringRefreshModal.querySelector("[data-prod-edit-err]").textContent).toContain("current update to finish");
    duringRefreshModal.querySelector("[data-close]").click();
    resolveRefresh({ products: rowsState, warnings: ["Pricing throttled"] });
    await vi.waitFor(() => expect(document.querySelector("[data-hs-status]").textContent).toContain("Pricing throttled"));
    expect(refreshBtn.disabled).toBe(false);
  });

  it("locks Refresh and Update during initial catalog load, allows retry after load failure, and keeps busy ownership single", async () => {
    const fresherProducts = [LIVE_PRODUCTS[0]];
    let resolveLoad;
    stubFetch({
      "GET /api/products": () => new Promise(resolve => { resolveLoad = resolve; }),
      "POST /api/products": () => ({ products: fresherProducts, warnings: ["Latest refresh note"] }),
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });

    // Refresh is disabled while initial GET is in flight.
    const refreshBtn = document.querySelector("[data-act=refresh]");
    const updateBtn = document.querySelector("[data-update]");
    expect(refreshBtn.disabled).toBe(true);
    expect(updateBtn.disabled).toBe(true);

    // When initial GET fails, buttons re-enable so Refresh can recover.
    resolveLoad({ status: 500, json: { error: "Temporary outage" } });
    await vi.waitFor(() => expect(document.querySelector("[data-hs-status]").textContent).toBe("Temporary outage"));
    expect(refreshBtn.disabled).toBe(false);

    refreshBtn.click();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(1));
    expect(document.querySelector("[data-hs-status]").textContent).toContain("Latest refresh note");
  });

  it("traps Tab/Escape in the edit modal during saves and reloads committed edits when server list read fails", async () => {
    let resolveDelayed;
    const rows = structuredClone(LIVE_PRODUCTS);
    let getCount = 0;
    const calls = [];
    stubFetch({
      "GET /api/products": () => {
        getCount++;
        return { products: rows };
      },
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        calls.push(body);
        if (body.action === "update" && body.preferredSku === "TRAP-WAIT") {
          return new Promise(resolve => { resolveDelayed = resolve; });
        }
        if (body.action === "update" && body.hidden === true) {
          rows[0].hidden = true;
          return { saved: true, refreshFailed: true, refreshError: "Temporary read failure" };
        }
        return { status: 400, json: { error: "Unexpected" } };
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(3));

    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    const closeBtn = modal.querySelector(".modal-head [data-close]");
    const okBtn = modal.querySelector("[data-ok]");
    okBtn.focus();
    const tabForward = new KeyboardEvent("keydown", { key: "Tab", cancelable: true, bubbles: true });
    modal.dispatchEvent(tabForward);
    expect(tabForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // While saving is in flight, Escape leaves the modal open and Tab stays on the dialog.
    modal.querySelector('[name="preferredSku"]').value = "TRAP-WAIT";
    okBtn.click();
    const escWhileSaving = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
    modal.dispatchEvent(escWhileSaving);
    expect(escWhileSaving.defaultPrevented).toBe(true);
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();
    const tabWhileSaving = new KeyboardEvent("keydown", { key: "Tab", cancelable: true, bubbles: true });
    modal.dispatchEvent(tabWhileSaving);
    expect(tabWhileSaving.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(modal.querySelector('[role="dialog"]'));

    // When the save commits but the list reload fails, modal closes cleanly and GET reloads once without retrying POST.
    rows[0].preferredSku = "TRAP-WAIT";
    rows[0].hidden = true;
    resolveDelayed({ saved: true, refreshFailed: true, refreshError: "Read timeout" });
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    await vi.waitFor(() => expect(getCount).toBe(2));
    expect(calls).toHaveLength(1);
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"] td:nth-child(2)').textContent).toBe("Yes");
  });

  it("redirects signed-out users to sign-in on 401", async () => {
    stubFetch({ "GET /api/products": { status: 401, json: { error: "Sign in required." } } });
    const assign = stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FProducts%2FHideShow"));
  });

  it("makes background inert while [role=dialog] is open, traps Tab/Shift+Tab inside dialog, and restores inertness on dismissal", async () => {
    stubFetch({ "GET /api/products": () => ({ products: structuredClone(LIVE_PRODUCTS) }) });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(3));

    const trigger = document.querySelector('[data-edit-product="B0GWFSPMYQ"]');
    const shell = document.querySelector(".shell");
    expect(shell.hasAttribute("inert")).toBe(false);
    trigger.click();

    const modal = document.querySelector(".prod-edit-modal");
    const dialog = modal.querySelector('[role="dialog"]');
    const closeBtn = modal.querySelector(".modal-head [data-close]");
    const okBtn = modal.querySelector("[data-ok]");
    expect(shell.hasAttribute("inert")).toBe(true);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(modal.contains(document.activeElement)).toBe(true);

    // Shift+Tab from first focusable wraps to Save; Shift+Tab from dialog wraps to Save.
    closeBtn.focus();
    const shiftTabFirst = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true, bubbles: true });
    modal.dispatchEvent(shiftTabFirst);
    expect(shiftTabFirst.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(okBtn);

    dialog.focus();
    const shiftTabDialog = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true, bubbles: true });
    modal.dispatchEvent(shiftTabDialog);
    expect(shiftTabDialog.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(okBtn);

    // Forward Tab from outside element returns focus inside dialog rather than background.
    document.body.tabIndex = -1;
    document.body.focus();
    expect(modal.contains(document.activeElement)).toBe(false);
    const tabOutside = new KeyboardEvent("keydown", { key: "Tab", cancelable: true, bubbles: true });
    document.body.dispatchEvent(tabOutside);
    expect(tabOutside.defaultPrevented).toBe(true);
    expect(modal.contains(document.activeElement)).toBe(true);
    document.body.removeAttribute("tabindex");

    modal.querySelector(".modal-head [data-close]").click();
    expect(document.querySelector(".prod-edit-modal")).toBeNull();
    expect(shell.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("restores modal controls on save timeout without losing draft, reports unknown outcome, and requires reload before retrying", async () => {
    const fetch = stubFetch({
      "GET /api/products": () => ({ products: structuredClone(LIVE_PRODUCTS) }),
      "POST /api/products": () => new Promise(() => {}),
    });
    stubNavigation();
    const sp = openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(3));
    sp.PRODUCTS_SAVE_TIMEOUT_MS = 20;

    document.querySelector('[data-edit-product="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    const costIn = modal.querySelector('[name="productionCost"]');
    const cancelBtn = modal.querySelector('.modal-foot [data-close]');
    const okBtn = modal.querySelector("[data-ok]");
    costIn.value = "12.34";
    okBtn.click();

    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toMatch(/outcome is unknown.*Reload/i));
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();
    expect(costIn.value).toBe("12.34");
    expect(costIn.disabled).toBe(false);
    expect(cancelBtn.disabled).toBe(false);
    expect(okBtn.disabled).toBe(true);

    // Submitting form directly is blocked until reload without firing another POST.
    modal.querySelector("[data-prod-edit-form]").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);

    // Restored dialog controls allow dismissing the modal via Cancel.
    cancelBtn.click();
    expect(document.querySelector(".prod-edit-modal")).toBeNull();
  });
});

describe("/Products/HideShow edit dialog focus after a refresh", () => {
  it("returns focus to the re-rendered Edit button, or a page control when the row is gone", async () => {
    let resolveRefresh;
    stubFetch({
      "GET /api/products": () => ({ products: structuredClone(LIVE_PRODUCTS) }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        if (body.action === "refresh") return new Promise(resolve => { resolveRefresh = resolve; });
        return { status: 400, json: { error: "Unexpected" } };
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(3));
    const escape = () => document.querySelector(".prod-edit-modal").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true }));
    const refreshWhileEditing = async products => {
      document.querySelector("[data-act=refresh]").click();
      const trigger = document.querySelector('[data-edit-product="B0GWFSPMYQ"]');
      trigger.click();
      resolveRefresh({ products, warnings: [] });
      await vi.waitFor(() => expect(trigger.isConnected).toBe(false));
      escape();
      expect(document.querySelector(".prod-edit-modal")).toBeNull();
    };

    // The row is still there after the refresh: its new Edit button gets focus.
    await refreshWhileEditing(structuredClone(LIVE_PRODUCTS));
    expect(document.activeElement).toBe(document.querySelector('[data-edit-product="B0GWFSPMYQ"]'));

    // The refresh dropped the row: focus goes to the grid's search field.
    await vi.waitFor(() => expect(document.querySelector("[data-act=refresh]").disabled).toBe(false));
    await refreshWhileEditing(structuredClone(LIVE_PRODUCTS).filter(p => p.asin !== "B0GWFSPMYQ"));
    expect(document.activeElement).toBe(document.querySelector('[data-gsearch="hs"]'));
  });
});

describe("/Products/HideShow follow-ups", () => {
  const product = (asin, extra = {}) => ({
    asin, skus: ["SKU-" + asin.slice(-2)], preferredSku: "SKU-" + asin.slice(-2), preferredSkuSetting: "", title: asin, price: 10, status: "Active",
    hidden: false, image: null, packageDimensions: null, unitWeight: null, productionCost: null, freightCost: null,
    productionLeadTime: null, freightLeadTime: null,
    stocks: { production: 0, inbound: 50, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: 20, width: null, height: null, weight: null, unitsPerCarton: null },
    ...extra,
  });
  const ready = () => vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]').length).toBeGreaterThan(0));
  const openEdit = asin => {
    document.querySelector(`[data-edit-product="${asin}"]`).click();
    return document.querySelector(".prod-edit-modal");
  };

  it("resumes a refresh the time limit cut short, and restarts on Shift+click", async () => {
    const bodies = [];
    const answers = [{ nextCursor: "B0RESUME01" }, { nextCursor: "B0RESUME02" }, { nextCursor: null }, { nextCursor: null }];
    stubFetch({
      "GET /api/products": () => ({ products: [product("B0AAAAAA01")] }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        return { products: [product("B0AAAAAA01")], summary: answers.shift(), warnings: [] };
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await ready();
    const refresh = document.querySelector("[data-act=refresh]");
    const click = async (init = {}) => {
      refresh.dispatchEvent(new MouseEvent("click", { bubbles: true, ...init }));
      await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    };
    await click();
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(refresh.title).toContain("resume from B0RESUME01");
    await click();
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(refresh.title).toContain("resume from B0RESUME02");
    // Shift+click restarts while a resume cursor (B0RESUME02) is still pending.
    await click({ shiftKey: true });
    await vi.waitFor(() => expect(bodies).toHaveLength(3));
    expect(refresh.title).toBe("Refresh products");
    await click();
    await vi.waitFor(() => expect(bodies).toHaveLength(4));
    expect(bodies).toEqual([
      { action: "refresh" },
      { action: "refresh", cursor: "B0RESUME01" },
      { action: "refresh", reset: true },
      { action: "refresh" },
    ]);
  });

  it("edits the stored preferred SKU, sends stock and carton changes as partial patches, and reloads when a save isn't confirmed", async () => {
    const bodies = [];
    let gets = 0;
    let answer = body => ({ saved: true, products: [product("B0AAAAAA01", { preferredSkuSetting: body.preferredSku ?? "" })] });
    stubFetch({
      "GET /api/products": () => { gets++; return { products: [product("B0AAAAAA01")] }; },
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        return answer(body);
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await ready();
    // The grid shows the fallback SKU; the editor shows the (empty) stored override.
    expect(document.querySelector('tr[data-k="B0AAAAAA01"]').textContent).toContain("SKU-01");
    let modal = openEdit("B0AAAAAA01");
    expect(modal.querySelector('[name="preferredSku"]').value).toBe("");
    // Saving the fallback SKU makes it the stored preference; stock and carton edits name only what changed.
    modal.querySelector('[name="preferredSku"]').value = "SKU-01";
    modal.querySelector('[name="stockTpl"]').value = "40";
    modal.querySelector('[name="cartonWidth"]').value = "10.5";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(bodies.at(-1)).toEqual({ action: "update", asin: "B0AAAAAA01", expectedVersion: "", preferredSku: "SKU-01", stocks: { tpl: 40 }, carton: { width: 10.5 } });

    // A 200 answer without a readable confirmation isn't shown as saved: the list is read again.
    answer = () => ({});
    const getsBefore = gets;
    modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="productionCost"]').value = "9";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(gets).toBe(getsBefore + 1));
    expect(document.querySelector("#toast").textContent).toContain("Couldn't confirm the save for B0AAAAAA01");

    document.querySelector('[data-gchk="B0AAAAAA01"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Yes").click();
    document.querySelector("[data-update]").click();
    await vi.waitFor(() => expect(gets).toBe(getsBefore + 2));
    expect(document.querySelector('tr[data-k="B0AAAAAA01"] td:nth-child(2)').textContent).toBe("No");
  });

  it("holds carton sizes and units per carton to the server's minimums in sample mode too", async () => {
    stubFetch({});
    openApp("/Products/HideShow", { env: "preview", realData: false });
    const asin = document.querySelector("[data-edit-product]").dataset.editProduct;
    for (const [field, message] of [["unitsPerCarton", "Units per carton must be a whole number of 1 or more."], ["cartonLength", "Length (Inch) must be greater than 0."]]) {
      const modal = openEdit(asin);
      modal.querySelector(`[name="${field}"]`).value = "0";
      modal.querySelector("[data-ok]").click();
      expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe(message);
      expect(document.querySelector(".prod-edit-modal")).toBe(modal);
      modal.querySelector("[data-close]").click();
    }
  });

  it("keeps the page inert until the last open dialog closes, whatever order they close in", async () => {
    stubFetch({});
    const SP = openApp("/Products/HideShow", { env: "preview", realData: false });
    // The page shell: a top-level element that is neither a dialog nor the toast.
    const page = [...document.body.children].find(el => !el.classList.contains("modal-wrap") && el.id !== "toast");
    const first = SP.modal("First", "<p>one</p>");
    const second = SP.modal("Second", "<p>two</p>");
    expect(page.hasAttribute("inert")).toBe(true);
    expect(first.hasAttribute("inert")).toBe(true);
    expect(second.hasAttribute("inert")).toBe(false);
    // Closing the newer dialog gives the older one back, with the page still inert.
    second.remove();
    expect(first.hasAttribute("inert")).toBe(false);
    expect(page.hasAttribute("inert")).toBe(true);
    first.remove();
    expect(page.hasAttribute("inert")).toBe(false);

    // Closing the older dialog first leaves the page inert while the newer one is open.
    const a = SP.modal("A", "<p>a</p>");
    const b = SP.modal("B", "<p>b</p>");
    a.remove();
    expect(page.hasAttribute("inert")).toBe(true);
    expect(b.hasAttribute("inert")).toBe(false);
    b.remove();
    expect(page.hasAttribute("inert")).toBe(false);
  });

  it("fails a request cancelled while its body is read, and still reads an unreadable body as empty", async () => {
    stubFetch({});
    const SP = openApp("/Products/HideShow", { env: "preview", realData: false });
    const ac = new AbortController();
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      status: 200,
      json: () => {
        // The signal aborts after the headers arrived, so reading the body fails.
        ac.abort();
        return Promise.reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
      },
    }));
    await expect(SP.api.post("/api/products", { action: "update" }, { signal: ac.signal })).rejects.toThrow("The operation was aborted.");
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")) }));
    await expect(SP.api.post("/api/products", { action: "update" })).resolves.toEqual({});
  });

  it("makes what the page adds behind an open dialog inert too, but not pop-ups", async () => {
    stubFetch({});
    const SP = openApp("/Products/HideShow", { env: "preview", realData: false });
    const dialog = SP.modal("Dialog", "<p>body</p>");
    const banner = document.createElement("div");
    banner.innerHTML = "<button>Act</button>";
    document.body.appendChild(banner);
    const pop = document.createElement("div");
    pop.className = "popover";
    document.body.appendChild(pop);
    await vi.waitFor(() => expect(banner.hasAttribute("inert")).toBe(true));
    expect(pop.hasAttribute("inert")).toBe(false);
    dialog.remove();
    expect(banner.hasAttribute("inert")).toBe(false);
  });

  it("moves initial focus inside generic SP.modal dialogs and restores focus to the opening button on close", () => {
    stubFetch({});
    const SP = openApp("/Products/HideShow", { env: "preview", realData: false });
    const shell = document.querySelector(".shell");
    const btn = document.createElement("button");
    btn.textContent = "Open modal";
    shell.appendChild(btn);
    btn.focus();
    expect(document.activeElement).toBe(btn);
    const modal = SP.modal("Confirm", "<p>Check</p>");
    expect(shell.hasAttribute("inert")).toBe(true);
    expect(modal.contains(document.activeElement)).toBe(true);
    modal.querySelector("[data-close]").click();
    expect(shell.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(btn);

    const formModal = SP.modal("Edit", '<input name="customField">');
    expect(document.activeElement).toBe(formModal.querySelector('[name="customField"]'));
    formModal.remove();
    expect(document.activeElement).toBe(btn);
  });

  it("updates grid SKU and CSV export on preferredSku save even when reload fails, and keeps list/cursor on unreadable HTTP 200", async () => {
    let failGet = false;
    stubFetch({
      "GET /api/products": () => (failGet ? { status: 500, json: { error: "Reload down" } } : { products: [product("B0AAAAAA01")] }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        if (body.action === "update") {
          return { saved: true, refreshFailed: true, refreshError: "Reload down" };
        }
        if (body.action === "refresh") {
          if (body.cursor === "B0RESUME01") return {};
          return { products: [product("B0AAAAAA01")], summary: { nextCursor: "B0RESUME01" }, warnings: [] };
        }
        return {};
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await ready();

    // Save preferredSku with reload failure: optimistic merge updates both grid SKU cell and CSV export.
    failGet = true;
    const modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="preferredSku"]').value = "SKU-OVR";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    await vi.waitFor(() => expect(document.querySelector('tr[data-k="B0AAAAAA01"] td:nth-child(8)').textContent).toBe("SKU-OVR"));

    const saveUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ovr-csv");
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector("[data-act=hscsv]").click();
      const reader = new FileReader();
      reader.readAsText(saveUrl.mock.calls[0][0]);
      await vi.waitFor(() => expect(reader.result).toContain("SKU-OVR"));
    } finally {
      saveUrl.mockRestore();
      anchorClick.mockRestore();
    }

    // Set pending resume cursor on refresh, then return unreadable HTTP 200 {}: grid and cursor stay intact.
    const refresh = document.querySelector("[data-act=refresh]");
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    refresh.click();
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    expect(refresh.title).toContain("resume from B0RESUME01");

    refresh.click();
    await vi.waitFor(() => expect(document.querySelector("[data-hs-status]").textContent).toContain("couldn't read the product list"));
    expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(1);
    expect(refresh.title).toContain("resume from B0RESUME01");

    // Initial GET returning HTTP 200 {} shows error rather than empty list.
    stubFetch({ "GET /api/products": () => ({}) });
    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(document.querySelector("[data-hs-status]").textContent).toBe("Couldn't read the product list."));
  });

  it("sends expectedVersion on edit saves and surfaces 409 conflicts without closing the modal", async () => {
    const sentVersions = [];
    stubFetch({
      "GET /api/products": () => ({ products: [product("B0AAAAAA01", { settingsVersion: "2026-12-10T10:00:00Z" })] }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        sentVersions.push(body.expectedVersion);
        return { status: 409, json: { error: "This product changed since the page loaded. Reload and try again." } };
      },
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await ready();

    const modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="productionCost"]').value = "11.00";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Reload and try again."));
    expect(sentVersions).toEqual(["2026-12-10T10:00:00Z"]);
    expect(document.querySelector(".prod-edit-modal")).toBe(modal);
    expect(modal.querySelector('[name="productionCost"]').value).toBe("11.00");
  });

  it("keeps dynamically added background elements inert until the last stacked dialog closes", async () => {
    stubFetch({});
    const SP = openApp("/Products/HideShow", { env: "preview", realData: false });
    const first = SP.modal("First", "<p>one</p>");
    const second = SP.modal("Second", "<p>two</p>");
    const banner = document.createElement("div");
    banner.textContent = "Notice";
    document.body.appendChild(banner);
    await vi.waitFor(() => expect(banner.hasAttribute("inert")).toBe(true));

    second.remove();
    expect(first.hasAttribute("inert")).toBe(false);
    expect(banner.hasAttribute("inert")).toBe(true);

    first.remove();
    expect(banner.hasAttribute("inert")).toBe(false);
  });

  it("restores original sample SKU in grid and CSV export when preferredSku is cleared", async () => {
    stubFetch({});
    openApp("/Products/HideShow", { env: "preview", realData: false });
    const asin = document.querySelector("[data-edit-product]").dataset.editProduct;
    const skuCell = () => document.querySelector(`tr[data-k="${asin}"] td:nth-child(8)`);
    const origSku = skuCell().textContent;

    let modal = openEdit(asin);
    modal.querySelector('[name="preferredSku"]').value = "OVR-01";
    modal.querySelector("[data-ok]").click();
    expect(skuCell().textContent).toBe("OVR-01");

    modal = openEdit(asin);
    modal.querySelector('[name="preferredSku"]').value = "";
    modal.querySelector("[data-ok]").click();
    expect(skuCell().textContent).toBe(origSku);

    const saveUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clr-csv");
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector("[data-act=hscsv]").click();
      const reader = new FileReader();
      reader.readAsText(saveUrl.mock.calls[0][0]);
      await vi.waitFor(() => expect(reader.result).toContain(origSku));
      expect(reader.result).not.toContain("OVR-01");
    } finally {
      saveUrl.mockRestore();
      anchorClick.mockRestore();
    }
  });

  it("rejects fractional rounding and unsafe whole numbers in readOptNumber", () => {
    stubFetch({});
    openApp("/Products/HideShow", { env: "preview", realData: false });
    const asin = document.querySelector("[data-edit-product]").dataset.editProduct;
    for (const bad of ["1.00000000000000001", "9007199254740993"]) {
      const modal = openEdit(asin);
      const timeIn = modal.querySelector('[name="productionTime"]');
      timeIn.type = "text";
      timeIn.value = bad;
      modal.querySelector("[data-ok]").click();
      expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Production time must be a whole number of 0 or more.");
      expect(document.querySelector(".prod-edit-modal")).toBe(modal);
      modal.querySelector("[data-close]").click();
    }
  });

  it("times out hung bulkHide updates, re-enables Refresh, and blocks retries until reload", async () => {
    const fetch = stubFetch({
      "GET /api/products": () => ({ products: [product("B0AAAAAA01")] }),
      "POST /api/products": () => new Promise(() => {}),
    });
    stubNavigation();
    const sp = openApp("/Products/HideShow", { env: "production" });
    await ready();
    sp.PRODUCTS_SAVE_TIMEOUT_MS = 20;

    document.querySelector('[data-gchk="B0AAAAAA01"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Yes").click();
    document.querySelector("[data-update]").click();

    await vi.waitFor(() => expect(document.querySelector("[data-hs-status]").textContent).toMatch(/outcome is unknown.*Reload/i));
    expect(document.querySelector("[data-act=refresh]").disabled).toBe(false);
    expect(document.querySelector("[data-update]").disabled).toBe(false);
    document.querySelector("[data-update]").click();
    expect(document.querySelector("#toast").textContent).toContain("Reload the page before retrying.");
    const modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="productionCost"]').value = "15";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Reload the page before retrying.");
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("reloads safely on HTTP 200 null or malformed products and ignores Escape when editor modal is inert", async () => {
    let gets = 0;
    let postReply = () => null;
    stubFetch({
      "GET /api/products": () => { gets++; return { products: [product("B0AAAAAA01")] }; },
      "POST /api/products": () => postReply(),
    });
    stubNavigation();
    const sp = openApp("/Products/HideShow", { env: "production" });
    await ready();

    const beforeNull = gets;
    let modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="productionCost"]').value = "10";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(gets).toBe(beforeNull + 1));
    expect(document.querySelector("#toast").textContent).toContain("Couldn't confirm the save");

    postReply = () => ({ saved: true, products: "bad" });
    const beforeMalformed = gets;
    modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="productionCost"]').value = "12";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(gets).toBe(beforeMalformed + 1));
    expect(document.querySelector('tr[data-k="B0AAAAAA01"]')).not.toBeNull();

    modal = openEdit("B0AAAAAA01");
    const top = sp.modal("Notice", "<p>Top</p>");
    expect(modal.hasAttribute("inert")).toBe(true);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true }));
    expect(document.querySelector(".prod-edit-modal")).toBe(modal);
    top.remove();
    expect(modal.hasAttribute("inert")).toBe(false);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true }));
    expect(document.querySelector(".prod-edit-modal")).toBeNull();
  });

  it("restores fallback SKU in grid, search, and CSV on real-mode optimistic save when preferredSku is cleared and reload fails", async () => {
    let gets = 0;
    stubFetch({
      "GET /api/products": () => {
        gets++;
        if (gets > 1) return { status: 500, json: { error: "Reload down" } };
        return {
          products: [product("B0AAAAAA01", {
            skus: ["SKU-01", "SKU-OVR"],
            preferredSku: "SKU-OVR",
            preferredSkuSetting: "SKU-OVR",
            defaultSku: "SKU-01",
          })],
        };
      },
      "POST /api/products": () => ({ saved: true, refreshFailed: true, refreshError: "Reload down" }),
    });
    stubNavigation();
    openApp("/Products/HideShow", { env: "production" });
    await ready();
    expect(document.querySelector('tr[data-k="B0AAAAAA01"] td:nth-child(8)').textContent).toBe("SKU-OVR");

    const modal = openEdit("B0AAAAAA01");
    modal.querySelector('[name="preferredSku"]').value = "";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    await vi.waitFor(() => expect(document.querySelector('tr[data-k="B0AAAAAA01"] td:nth-child(8)').textContent).toBe("SKU-01"));

    const search = document.querySelector('[data-gsearch="hs"]');
    search.value = "SKU-01";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(1);
    search.value = "SKU-OVR";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(0);
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));

    const saveUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:real-clr-csv");
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector("[data-act=hscsv]").click();
      const reader = new FileReader();
      reader.readAsText(saveUrl.mock.calls[0][0]);
      await vi.waitFor(() => expect(reader.result).toContain("SKU-01"));
      expect(reader.result).not.toContain("SKU-OVR");
    } finally {
      saveUrl.mockRestore();
      anchorClick.mockRestore();
    }
  });

  it("removes listings hidden on /Products/HideShow from /Products, InventoryValue, ROI, and Package in sample mode and restores when unhidden", async () => {
    stubFetch({});
    openApp("/Products/HideShow", { env: "preview", realData: false });

    // Bulk hide DEMO1001AA.
    document.querySelector('[data-gchk="DEMO1001AA"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Yes").click();
    document.querySelector("[data-update]").click();
    expect(document.querySelector('tr[data-k="DEMO1001AA"] td:nth-child(2)').textContent).toBe("Yes");

    // Modal hide DEMO1002BB.
    document.querySelector('[data-edit-product="DEMO1002BB"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();
    expect(document.querySelector('tr[data-k="DEMO1002BB"] td:nth-child(2)').textContent).toBe("Yes");

    // Navigating back to /Products/HideShow still displays all 3 listings with Hide = Yes for hidden ones.
    openApp("/Products/HideShow", { env: "preview", realData: false });
    expect([...document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')].map(r => r.dataset.k)).toEqual([
      "DEMO1001AA", "DEMO1002BB", "DEMO1003CC",
    ]);
    expect(document.querySelector('tr[data-k="DEMO1001AA"] td:nth-child(2)').textContent).toBe("Yes");
    expect(document.querySelector('tr[data-k="DEMO1002BB"] td:nth-child(2)').textContent).toBe("Yes");

    // /Products removes hidden listings.
    openApp("/Products", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelector('[data-grid="pd"]')).not.toBeNull());
    expect([...document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')].map(r => r.dataset.k)).toEqual(["DEMO1003CC"]);

    // /Products/InventoryValue removes hidden listings and excludes them from Total row.
    openApp("/Products/InventoryValue", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="inv"] tbody tr[data-k]')).toHaveLength(1));
    expect([...document.querySelectorAll('[data-grid="inv"] tbody tr[data-k]')].map(r => r.dataset.k)).toEqual(["DEMO1003CC"]);
    expect(document.querySelector('[data-grid="inv"] tbody tr.sumrow').children[15].textContent).toBe("");

    // /Products/ROI removes hidden listings.
    openApp("/Products/ROI", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="roi"] > tbody > tr[data-k]')).toHaveLength(1));
    expect([...document.querySelectorAll('[data-grid="roi"] > tbody > tr[data-k]')].map(r => r.dataset.k)).toEqual(["DEMO1003CC"]);

    // /Products/Package removes hidden listings.
    openApp("/Products/Package", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="pkg"] > tbody > tr[data-k]')).toHaveLength(1));
    expect([...document.querySelectorAll('[data-grid="pkg"] > tbody > tr[data-k]')].map(r => r.dataset.k)).toEqual(["DEMO1003CC"]);

    // Unhiding DEMO1001AA on /Products/HideShow restores it to all 4 pages.
    openApp("/Products/HideShow", { env: "preview", realData: false });
    document.querySelector('[data-gchk="DEMO1001AA"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "No").click();
    document.querySelector("[data-update]").click();

    openApp("/Products", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelector('[data-grid="pd"]')).not.toBeNull());
    expect([...document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')].map(r => r.dataset.k)).toEqual(["DEMO1001AA", "DEMO1003CC"]);

    openApp("/Products/InventoryValue", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="inv"] tbody tr[data-k]')).toHaveLength(2));
    expect(document.querySelector('[data-grid="inv"] tbody tr.sumrow').children[15].textContent).toBe("162");

    openApp("/Products/ROI", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="roi"] > tbody > tr[data-k]')).toHaveLength(2));

    openApp("/Products/Package", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="pkg"] > tbody > tr[data-k]')).toHaveLength(2));
  });

  it("handles blocked localStorage gracefully in sample mode and sends view=hide-show in live mode", async () => {
    const fetchSpy = stubFetch({
      "GET /api/products": () => ({
        products: LIVE_PRODUCTS,
        rows: LIVE_PRODUCTS.map(p => ({ ...p, prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 5, transfer: 0, awdToFba: 0, awd: 0 })),
      }),
      "POST /api/products": async init => {
        const body = JSON.parse(init.body);
        return { saved: true, products: LIVE_PRODUCTS.map(p => (body.asins?.includes(p.asin) ? { ...p, hidden: body.hidden } : p)) };
      },
    });
    stubNavigation();

    openApp("/Products/HideShow", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="hs"] tbody tr[data-k]')).toHaveLength(3));
    expect(fetchSpy.mock.calls[0][0]).toBe("/api/products?view=hide-show");
    document.querySelector('[data-gchk="B0GWFSPMYQ"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Yes").click();
    document.querySelector("[data-update]").click();
    await vi.waitFor(() => expect(fetchSpy.mock.calls.some(([url, init]) => url === "/api/products?view=hide-show" && init?.method === "POST")).toBe(true));

    // Defensive client filtering excludes any item with hidden: true on all 4 pages.
    openApp("/Products", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')).toHaveLength(2));
    expect(document.querySelector('[data-grid="pd"] tr[data-k="B0HMPR79CZ"]')).toBeNull();

    openApp("/Products/InventoryValue", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="inv"] tbody tr[data-k]')).toHaveLength(2));
    expect(document.querySelector('[data-grid="inv"] tr[data-k="B0HMPR79CZ"]')).toBeNull();

    openApp("/Products/ROI", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="roi"] > tbody > tr[data-k]')).toHaveLength(2));
    expect(document.querySelector('[data-grid="roi"] tr[data-k="B0HMPR79CZ"]')).toBeNull();

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="pkg"] > tbody > tr[data-k]')).toHaveLength(2));
    expect(document.querySelector('[data-grid="pkg"] tr[data-k="B0HMPR79CZ"]')).toBeNull();

    // Blocked localStorage in sample mode falls back to in-memory state without throwing.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("blocked"); });
    const sp = openApp("/Products/HideShow", { env: "preview", realData: false });
    document.querySelector('[data-gchk="DEMO1001AA"]').click();
    document.querySelector("[data-select]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Yes").click();
    document.querySelector("[data-update]").click();
    expect(document.querySelector('tr[data-k="DEMO1001AA"] td:nth-child(2)').textContent).toBe("Yes");
    const productsHtml = sp.pages["/Products"].render(await sp.pages["/Products"].load());
    expect(productsHtml).not.toContain("DEMO1001AA");
    expect(productsHtml).toContain("DEMO1002BB");
  });
});
