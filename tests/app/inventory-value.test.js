// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="inv"] tbody tr[data-k]')];
const sumRow = () => document.querySelector('[data-grid="inv"] tbody tr.sumrow');
const headers = () => [...document.querySelectorAll('[data-grid="inv"] thead tr:last-child th')].map(th =>
  [...th.childNodes].filter(n => !n.classList?.contains("th-tools")).map(n => n.textContent).join("").trim());
const groupHeaders = () => [...document.querySelectorAll('[data-grid="inv"] thead tr.ghead th')].map(th => [th.textContent.trim(), Number(th.getAttribute("colspan") || 1)]);

describe("/Products/InventoryValue", () => {
  it("renders sample inventory value using the shared grid with grouped headers, tooltips, filter funnels, and totals", async () => {
    const fetch = stubFetch({});
    openApp("/Products/InventoryValue", { env: "preview", realData: false });

    await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
    expect(fetch).not.toHaveBeenCalled();

    expect(groupHeaders()).toEqual([
      ["", 4],
      ["Stock location", 12],
      ["Payout value", 3],
      ["", 1],
    ]);
    expect(headers()).toEqual([
      "Product", "ASIN", "Price", "Payout",
      "Production", "Freight", "To 3PL", "To AWD", "3PL", "3PL to FBA", "Inbound", "Available", "Transfer", "AWD to FBA", "AWD", "Total",
      "Incoming", "In Amazon", "Total",
      "Action",
    ]);

    // Filter funnels match reference: ASIN, AWD to FBA, AWD, and Stock location Total only.
    const funnels = [...document.querySelectorAll('[data-grid="inv"] [data-gfilter]')].map(b => b.dataset.gfilter);
    expect(funnels).toEqual(["asin", "awdToFba", "awd", "totalStock"]);
    expect(document.querySelector('[data-grid="inv"] thead [data-gsort="asin"]')).toBeNull();
    expect(document.querySelector('[data-grid="inv"] thead [data-gsort="totalStock"]')).not.toBeNull();

    // Info icon tooltips match reference descriptions.
    const tips = [...document.querySelectorAll('[data-grid="inv"] thead th .i')].map(el => el.getAttribute("title"));
    expect(tips).toEqual([
      "Stocks in 3PL warehouse.",
      "FBA inbound shipments shipped to or being received at Amazon.",
      "Stocks being internally transferred between Amazon warehouses.",
      "Stocks in AWD warehouse.",
      "Estimated value of stocks across Production, Freight, To 3PL, To AWD, 3PL, and 3PL to FBA based on payout from Amazon.",
      "Estimated value of stocks currently in Amazon based on payout from Amazon.",
    ]);

    // Total row at top with blue Payout value totals.
    expect(sumRow().children[0].textContent).toBe("▾ Total");
    expect(sumRow().children[10].textContent).toBe("10");
    expect(sumRow().children[11].textContent).toBe("228");
    expect(sumRow().children[12].textContent).toBe("4");
    expect(sumRow().children[15].textContent).toBe("242");
    expect(sumRow().children[17].textContent).toBe("$3,138.74");
    expect(sumRow().children[17].classList.contains("inv-sum-blue")).toBe(true);
    expect(sumRow().children[18].textContent).toBe("$3,138.74");
    expect(sumRow().children[18].classList.contains("inv-sum-blue")).toBe(true);

    // Zero-stock row sorts last and keeps location/value cells blank.
    expect(gridRows().map(r => r.dataset.k)).toEqual(["DEMO1001AA", "DEMO1002BB", "DEMO1003CC"]);
    expect(gridRows()[2].children[10].textContent).toBe("");
    expect(gridRows()[2].children[11].textContent).toBe("");
    expect(gridRows()[2].children[15].textContent).toBe("");
    expect(gridRows()[2].children[17].textContent).toBe("");
    expect(document.querySelector(".grid-foot").textContent).toContain("Items 1 to 3 of 3");
  });

  it("loads live data, supports price simulation, inline/modal pipeline persistence, filtering, refresh, and CSV export", async () => {
    const livePayload = {
      snapshotDate: "2026-12-07",
      syncedAt: "2026-12-07T14:00:00Z",
      hasSpCreds: true,
      rows: [
        {
          asin: "B0GWFSPMYQ", sku: "SLX-BLK-01", title: "Black Jump Rope",
          image: "/api/ads/product-image?asin=B0GWFSPMYQ",
          price: 26.99, referralRate: 4.05 / 26.99, fbaFee: 8.27, otherFees: 0, hasFees: true,
          prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0,
          inbound: 5, avail: 130, transfer: 1, awdToFba: 0, awd: 0,
        },
        {
          asin: "B0GV9B5Z8H", sku: "SLX-PNK-01", title: "Pink Jump Rope",
          image: "/api/ads/product-image?asin=B0GV9B5Z8H",
          price: 26.99, referralRate: 4.05 / 26.99, fbaFee: 8.27, otherFees: 0, hasFees: true,
          prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0,
          inbound: 0, avail: 45, transfer: 2, awdToFba: 0, awd: 0,
        },
        {
          asin: "B0HMPR79CZ", sku: "SLX-CNT-01", title: "Counter Jump Rope",
          image: "/api/ads/product-image?asin=B0HMPR79CZ",
          price: 14.99, referralRate: 2.25 / 14.99, fbaFee: 5.53, otherFees: 0, hasFees: true,
          prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0,
          inbound: 0, avail: 0, transfer: 0, awdToFba: 0, awd: 0,
        },
      ],
    };
    const fetch = vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0GV9B5Z8H")) {
        return new Response(JSON.stringify({
          product: {
            asin: "B0GV9B5Z8H",
            title: "Pink Jump Rope",
            preferredSku: "SLX-PNK-01",
            skus: ["SLX-PNK-01"],
            stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            hidden: false,
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        return new Response(JSON.stringify(livePayload), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = init.body ? JSON.parse(init.body) : {};
      if (m === "PUT") {
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "POST" && body.action === "update") {
        return new Response(JSON.stringify({
          saved: true,
          product: {
            asin: body.asin,
            stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0, ...body.stocks },
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        ...livePayload,
        rows: livePayload.rows.map(r => (r.asin === "B0GWFSPMYQ" ? { ...r, avail: 140 } : r)),
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    stubNavigation();

    openApp("/Products/InventoryValue", { env: "production" });
    await vi.waitFor(() => expect(gridRows()).toHaveLength(3));

    // Verify exact reference totals and product image URL.
    expect(gridRows()[0].querySelector("img.zero-thumb").getAttribute("src")).toBe("/api/ads/product-image?asin=B0GWFSPMYQ");
    expect(gridRows()[0].children[3].textContent).toBe("$14.67");
    expect(gridRows()[0].children[10].textContent).toBe("5");
    expect(gridRows()[0].children[17].textContent).toBe("$1,995.12");
    expect(sumRow().children[10].textContent).toBe("5");
    expect(sumRow().children[15].textContent).toBe("183");
    expect(sumRow().children[17].textContent).toBe("$2,684.61");

    // Simulate price change on B0GWFSPMYQ: 26.99 -> 24.99 (no PUT/POST call).
    const callsBeforeSim = fetch.mock.calls.length;
    document.querySelector('[data-inv-price][data-asin="B0GWFSPMYQ"]').click();
    const priceInput = document.querySelector("[data-inv-input]");
    expect(priceInput).not.toBeNull();
    priceInput.value = "24.99";
    priceInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(fetch.mock.calls.length).toBe(callsBeforeSim);
    expect(gridRows()[0].children[3].textContent).toBe("$12.97");
    expect(gridRows()[0].children[17].textContent).toBe("$1,763.92");
    expect(sumRow().children[17].textContent).toBe("$2,453.41");

    // Edit Production inline on B0GWFSPMYQ -> 20, persists via PUT /api/products?view=inventory-value.
    const putCalls = () => fetch.mock.calls.filter(([, i]) => i?.method === "PUT");
    const putCountBeforeInline = putCalls().length;
    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    const prodInput = document.querySelector("[data-inv-input]");
    prodInput.value = "20";
    prodInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(putCalls()).toHaveLength(putCountBeforeInline + 1));
    expect(putCalls()[putCountBeforeInline][0]).toBe("/api/products?view=inventory-value");
    expect(JSON.parse(putCalls()[putCountBeforeInline][1].body)).toMatchObject({ asin: "B0GWFSPMYQ", prod: 20 });
    expect(gridRows()[0].children[15].textContent).toBe("156");
    expect(gridRows()[0].children[16].textContent).toBe("$259.40");
    expect(gridRows()[0].children[18].textContent).toBe("$2,023.32");
    expect(sumRow().children[16].textContent).toBe("$259.40");
    expect(sumRow().children[18].textContent).toBe("$2,712.81");

    // Action button opens the unified Edit product modal to edit pipeline stock for B0GV9B5Z8H.
    const postCountBeforeModal = fetch.mock.calls.filter(([, i]) => i?.method === "POST").length;
    document.querySelector('[data-inv-edit="B0GV9B5Z8H"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    expect(modal).not.toBeNull();
    expect(modal.querySelector(".modal-head h3").textContent).toBe("Edit product B0GV9B5Z8H");
    expect(modal.querySelector('[name="productionCost"]')).not.toBeNull();
    expect(modal.querySelector('[name="cartonLength"]')).not.toBeNull();
    await vi.waitFor(() => {
      modal.querySelector('[name="stockInbound"]').value = "10";
    });
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([, i]) => i?.method === "POST")).toHaveLength(postCountBeforeModal + 1));
    const modalPost = fetch.mock.calls.filter(([, i]) => i?.method === "POST")[postCountBeforeModal];
    expect(modalPost[0]).toBe("/api/products");
    expect(JSON.parse(modalPost[1].body)).toEqual({ action: "update", asin: "B0GV9B5Z8H", stocks: { inbound: 10 } });
    await vi.waitFor(() => expect(gridRows()[1].children[16].textContent).toBe("$146.70"));

    // Escape cancels price edit without changing values; switching directly between inline editors commits the first.
    document.querySelector('[data-inv-price][data-asin="B0GWFSPMYQ"]').click();
    const escInput = document.querySelector("[data-inv-input]");
    escInput.value = "99.99";
    escInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(gridRows()[0].children[3].textContent).toBe("$12.97");

    document.querySelector('[data-inv-price][data-asin="B0GWFSPMYQ"]').click();
    document.querySelector("[data-inv-input]").value = "26.99";
    const nextTrigger = document.querySelector('[data-inv-loc="to3pl"][data-asin="B0GWFSPMYQ"]');
    nextTrigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    nextTrigger.click();
    expect(gridRows()[0].children[3].textContent).toBe("$14.67");
    const to3plInput = document.querySelector("[data-inv-input]");
    expect(to3plInput.dataset.field).toBe("to3pl");
    to3plInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // Instant search matches title/ASIN/SKU, not hidden fee parameters, and updates Total row.
    const search = document.querySelector('[data-gsearch="inv"]');
    search.value = "8.27";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(gridRows()).toHaveLength(0);
    search.value = "Pink Jump";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(gridRows().map(r => r.dataset.k)).toEqual(["B0GV9B5Z8H"]);
    expect(sumRow().children[15].textContent).toBe("57");
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(gridRows()).toHaveLength(3);

    // Filter with numeric column filter on Total (>= 100) and verify Total row updates to matching row only.
    document.querySelector('[data-gfilter="totalStock"]').click();
    const op0 = document.querySelector('.grid-num-filter-pop [data-gfilter-op="0"]');
    const val0 = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    op0.value = "gte";
    val0.value = "100";
    val0.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('.grid-num-filter-pop [data-gfilter-apply]').click();

    expect(gridRows().map(r => r.dataset.k)).toEqual(["B0GWFSPMYQ"]);
    expect(sumRow().children[15].textContent).toBe("156");
    expect(document.querySelector(".grid-foot").textContent).toContain("Items 1 to 1 of 1");

    // CSV export includes only the filtered row and the Inbound column.
    const save = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:inv-csv");
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector('[data-act="invcsv"]').click();
      const reader = new FileReader();
      reader.readAsText(save.mock.calls[0][0]);
      await vi.waitFor(() => {
        expect(reader.result).toContain("Inbound,Available");
        expect(reader.result).toContain("B0GWFSPMYQ");
        expect(reader.result).toContain(",5,130,1,");
        expect(reader.result).not.toContain("B0GV9B5Z8H");
      });
    } finally {
      save.mockRestore();
      anchor.mockRestore();
    }

    // Refresh products posts to /api/products and updates the grid.
    document.querySelector('[data-gfilter="totalStock"]').click();
    document.querySelector('.grid-num-filter-pop [data-gfilter-remove]').click();
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(gridRows()[0].children[11].textContent).toBe("140"));
    expect(document.querySelector("#toast").textContent).toContain("Products refreshed.");
  });

  it("redirects signed-out users to login and reverts failed pipeline saves", async () => {
    stubFetch({
      "GET /api/products": { status: 401, json: { error: "Sign in required." } },
    });
    const assign = stubNavigation();
    openApp("/Products/InventoryValue", { env: "production" });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FProducts%2FInventoryValue"));

    stubFetch({
      "GET /api/products": {
        rows: [{
          asin: "B0GWFSPMYQ", sku: "SLX-1", title: "Black Rope",
          price: 26.99, referralRate: 0.15, fbaFee: 8.27, otherFees: 0, hasFees: true,
          avail: 10, transfer: 0,
        }],
      },
      "PUT /api/products": { status: 500, json: { error: "Save failed." } },
    });
    openApp("/Products/InventoryValue", { env: "production" });
    await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    const input = document.querySelector("[data-inv-input]");
    input.value = "5";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Save failed."));
    expect(gridRows()[0].children[15].textContent).toBe("10");
  });

  it("serializes per-ASIN saves, isolates partial rollbacks, and preserves edits across refresh", async () => {
    function deferred() {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    const baseRow = {
      asin: "B0GWFSPMYQ", sku: "SLX-1", title: "Black Rope",
      price: 26.99, referralRate: 0.15, fbaFee: 8.27, otherFees: 0, hasFees: true,
      avail: 10, transfer: 0, prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0,
    };
    const putQueue = [];
    const postQueue = [];
    const fetch = vi.fn((url, init = {}) => {
      const method = init.method || "GET";
      if (method === "GET" && String(url).includes("asin=B0GWFSPMYQ")) {
        return Promise.resolve(new Response(JSON.stringify({
          product: {
            asin: "B0GWFSPMYQ",
            title: "Black Rope",
            stocks: { production: 15, inbound: 25, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            hidden: false,
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (method === "GET") {
        return Promise.resolve(new Response(JSON.stringify({ rows: [baseRow] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      }
      if (method === "PUT") {
        const d = deferred();
        putQueue.push({ url, body: JSON.parse(init.body), ...d });
        return d.promise;
      }
      if (method === "POST") {
        const d = deferred();
        postQueue.push({ url, body: JSON.parse(init.body), ...d });
        return d.promise;
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetch);
    stubNavigation();

    openApp("/Products/InventoryValue", { env: "production" });
    await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

    // Edit 1 (prod = 10) and Edit 2 (freight = 20) while Edit 1 is still in flight: second PUT must wait.
    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    let input = document.querySelector("[data-inv-input]");
    input.value = "10";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(putQueue).toHaveLength(1));

    document.querySelector('[data-inv-loc="freight"][data-asin="B0GWFSPMYQ"]').click();
    input = document.querySelector("[data-inv-input]");
    input.value = "20";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await Promise.resolve();
    expect(putQueue).toHaveLength(1);

    // Edit 1 fails: only prod rolls back, freight stays 20, and queued Edit 2 sends only changed field (freight=20).
    putQueue[0].resolve(new Response(JSON.stringify({ error: "Save A failed." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(2));
    expect(putQueue[1].body).toEqual({ asin: "B0GWFSPMYQ", freight: 20 });
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("..");
    expect(document.querySelector('[data-inv-loc="freight"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("20");
    expect(gridRows()[0].children[15].textContent).toBe("30");

    putQueue[1].resolve(new Response(JSON.stringify({ asin: "B0GWFSPMYQ", prod: 0, freight: 20 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Save A failed."));

    // Refresh waits for a prior pending save before POSTing, and preserves edits saved while POST is in flight.
    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    input = document.querySelector("[data-inv-input]");
    input.value = "5";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(3));

    document.querySelector('[data-act="refresh"]').click();
    await Promise.resolve();
    expect(postQueue).toHaveLength(0);

    putQueue[2].resolve(new Response(JSON.stringify({ asin: "B0GWFSPMYQ", prod: 5, freight: 20 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await vi.waitFor(() => expect(postQueue).toHaveLength(1));

    // Edit made while refresh POST is in flight completes first; delayed stale refresh (prod=5) must not overwrite it.
    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    input = document.querySelector("[data-inv-input]");
    input.value = "15";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(4));
    expect(putQueue[3].body).toEqual({ asin: "B0GWFSPMYQ", prod: 15 });
    putQueue[3].resolve(new Response(JSON.stringify({ asin: "B0GWFSPMYQ", prod: 15, freight: 20 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await Promise.resolve();

    // Another edit left pending (PUT still in flight) when stale refresh returns must also survive.
    document.querySelector('[data-inv-loc="freight"][data-asin="B0GWFSPMYQ"]').click();
    input = document.querySelector("[data-inv-input]");
    input.value = "25";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(5));

    // Start an uncommitted inline draft while POST is in flight; refresh redraw must preserve it without auto-saving.
    document.querySelector('[data-inv-loc="to3pl"][data-asin="B0GWFSPMYQ"]').click();
    const draftInput = document.querySelector("[data-inv-input]");
    draftInput.value = "18";

    postQueue[0].resolve(new Response(JSON.stringify({
      rows: [{ ...baseRow, avail: 12, prod: 5, freight: 20 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    await vi.waitFor(() => expect(gridRows()[0].children[11].textContent).toBe("12"));
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("15");
    expect(document.querySelector('[data-inv-loc="freight"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("25");
    expect(gridRows()[0].children[15].textContent).toBe("52");
    expect(putQueue).toHaveLength(5);
    const preservedDraft = document.querySelector('[data-inv-input][data-field="to3pl"]');
    expect(preservedDraft).not.toBeNull();
    expect(preservedDraft.value).toBe("18");
    preservedDraft.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(putQueue).toHaveLength(5);

    putQueue[4].resolve(new Response(JSON.stringify({ asin: "B0GWFSPMYQ", prod: 15, freight: 25 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await Promise.resolve();

    // Invalid number input (badInput with empty value) rejects without clearing existing stock.
    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    const badEl = document.querySelector("[data-inv-input]");
    badEl.value = "";
    Object.defineProperty(badEl, "validity", { value: { badInput: true }, configurable: true });
    badEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(putQueue).toHaveLength(5);
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("15");
    expect(document.querySelector("#toast").textContent).toContain("Enter a whole number of 0 or more.");

    // Edit modal opened before a refresh finishes still writes against the live row after g.rows is replaced.
    document.querySelector('[data-inv-edit="B0GWFSPMYQ"]').click();
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(postQueue).toHaveLength(2));
    postQueue[1].resolve(new Response(JSON.stringify({
      rows: [{ ...baseRow, avail: 14, prod: 15, freight: 25 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await vi.waitFor(() => expect(gridRows()[0].children[11].textContent).toBe("14"));

    const openModal = document.querySelector(".prod-edit-modal");
    expect(openModal).not.toBeNull();
    openModal.querySelector('[name="stockProduction"]').value = "19";
    openModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(postQueue).toHaveLength(3));
    expect(postQueue[2].body).toEqual({ action: "update", asin: "B0GWFSPMYQ", stocks: { production: 19 } });
    postQueue[2].resolve(new Response(JSON.stringify({
      saved: true,
      product: { asin: "B0GWFSPMYQ", stocks: { production: 19, inbound: 25, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 } },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("19");
    expect(gridRows()[0].children[15].textContent).toBe("58");

    // Inline prod=21 is in flight when unified modal opens, then rolls back; editing only Inbound omits Production and preserves 30 across pending Refresh.
    document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').click();
    input = document.querySelector("[data-inv-input]");
    input.value = "21";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(6));
    document.querySelector('[data-act="refresh"]').click();
    document.querySelector('[data-inv-edit="B0GWFSPMYQ"]').click();
    const modalPartial = document.querySelector(".prod-edit-modal");
    expect(modalPartial.querySelector('[name="stockProduction"]').value).toBe("21");
    putQueue[5].resolve(new Response(JSON.stringify({ error: "Inline failed." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    }));
    await vi.waitFor(() => expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("19"));
    modalPartial.querySelector('[name="stockInbound"]').value = "30";
    modalPartial.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(postQueue).toHaveLength(5));
    expect(postQueue[4].body).toEqual({ action: "update", asin: "B0GWFSPMYQ", stocks: { inbound: 30 } });
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("19");
    postQueue[4].resolve(new Response(JSON.stringify({
      saved: true,
      product: { asin: "B0GWFSPMYQ", stocks: { production: 19, inbound: 30, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 } },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());

    // Pending refresh POST (postQueue[3], sent once inline PUT settled) must preserve the newer modal freight=30 saved in flight.
    postQueue[3].resolve(new Response(JSON.stringify({
      rows: [{ ...baseRow, avail: 16, prod: 19, freight: 40 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await vi.waitFor(() => expect(gridRows()[0].children[11].textContent).toBe("16"));
    expect(document.querySelector('[data-inv-loc="freight"][data-asin="B0GWFSPMYQ"]').textContent.trim()).toBe("30");

    // Simulated price that overflows invRound (1e308 -> Infinity) is rejected cleanly.
    document.querySelector('[data-inv-price][data-asin="B0GWFSPMYQ"]').click();
    const bigPrice = document.querySelector("[data-inv-input]");
    bigPrice.value = "1e308";
    bigPrice.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.querySelector("#toast").textContent).toContain("Enter a valid non-negative price.");
    expect(gridRows()[0].children[3].textContent).toBe("$14.67");
  });

  it("ignores unrelated fields from delayed PUT responses, drops invalid refresh drafts, and keeps recreated stock-only rows", async () => {
    function deferred() {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }
    const stockOnly = {
      asin: "B0STOCK001", sku: "STK-1", title: "Stock Only",
      price: 20, referralRate: 0.15, fbaFee: 5, otherFees: 0, hasFees: true,
      prod: 5, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 0, transfer: 0,
    };
    const putQueue = [];
    const postQueue = [];
    const fetch = vi.fn((url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET") return Promise.resolve(new Response(JSON.stringify({ rows: [stockOnly] }), { status: 200, headers: { "Content-Type": "application/json" } }));
      const d = deferred();
      if (m === "PUT") putQueue.push({ body: JSON.parse(init.body), ...d });
      else if (m === "POST") postQueue.push(d);
      return d.promise;
    });
    vi.stubGlobal("fetch", fetch);
    stubNavigation();
    openApp("/Products/InventoryValue", { env: "production" });
    await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

    // Start refresh while badInput draft is open on prod; redraw cancels invalid draft instead of clearing prod=5.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(postQueue).toHaveLength(1));
    document.querySelector('[data-inv-loc="prod"][data-asin="B0STOCK001"]').click();
    const badDraft = document.querySelector("[data-inv-input]");
    badDraft.value = "";
    Object.defineProperty(badDraft, "validity", { value: { badInput: true }, configurable: true });
    postQueue[0].resolve(new Response(JSON.stringify({
      rows: [{ ...stockOnly, prod: 5, freight: 10 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await vi.waitFor(() => expect(document.querySelector('[data-inv-loc="freight"][data-asin="B0STOCK001"]').textContent.trim()).toBe("10"));
    expect(document.querySelector("[data-inv-input]")).toBeNull();
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0STOCK001"]').textContent.trim()).toBe("5");

    // Recreating a stock-only row during an in-flight refresh keeps the row when res.rows omits it.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(postQueue).toHaveLength(2));
    document.querySelector('[data-inv-loc="prod"][data-asin="B0STOCK001"]').click();
    const recreateInput = document.querySelector("[data-inv-input]");
    recreateInput.value = "9";
    recreateInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(1));

    // Queue another edit while keeping refresh deferred; PUT[1] only starts after PUT[0] finishes applying JSON.
    document.querySelector('[data-inv-loc="to3pl"][data-asin="B0STOCK001"]').click();
    const nextEditInput = document.querySelector("[data-inv-input]");
    nextEditInput.value = "4";
    nextEditInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    // Resolve PUT[0] with stale freight=2 alongside prod=9, wait for PUT[1] to start (proving PUT[0] finished), and check freight stays 10.
    putQueue[0].resolve(new Response(JSON.stringify({ asin: "B0STOCK001", prod: 9, freight: 2 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await vi.waitFor(() => expect(putQueue).toHaveLength(2));
    expect(document.querySelector('[data-inv-loc="freight"][data-asin="B0STOCK001"]').textContent.trim()).toBe("10");
    putQueue[1].resolve(new Response(JSON.stringify({ error: "Revert to3pl" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    }));
    await vi.waitFor(() => expect(document.querySelector('[data-inv-loc="to3pl"][data-asin="B0STOCK001"]').textContent.trim()).toBe(".."));

    postQueue[1].resolve(new Response(JSON.stringify({ rows: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await vi.waitFor(() => expect(document.querySelector('[data-inv-loc="freight"][data-asin="B0STOCK001"]').textContent.trim()).toBe(".."));
    expect(gridRows()).toHaveLength(1);
    expect(document.querySelector('[data-inv-loc="prod"][data-asin="B0STOCK001"]').textContent.trim()).toBe("9");
  });

  describe("when a refresh drops a stock-only product", () => {
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const failed = message => new Response(JSON.stringify({ error: message }), { status: 500, headers: { "Content-Type": "application/json" } });
    const stockOnly = {
      asin: "B0STOCK001", sku: "STK-1", title: "Stock Only",
      price: 20, referralRate: 0.15, fbaFee: 5, otherFees: 0, hasFees: true,
      prod: 5, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 0, transfer: 0,
    };
    let putQueue;
    let postQueue;
    const deferred = () => {
      let resolve;
      const promise = new Promise(res => { resolve = res; });
      return { promise, resolve };
    };
    const openStockOnly = async () => {
      putQueue = [];
      postQueue = [];
      const updateQueue = [];
      vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
        const m = init.method || "GET";
        if (m === "GET" && String(url).includes("asin=B0STOCK001")) {
          return Promise.resolve(json({
            product: {
              asin: "B0STOCK001",
              stocks: { production: 5, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
              hidden: false,
            },
          }));
        }
        if (m === "GET") return Promise.resolve(json({ rows: [stockOnly] }));
        const d = deferred();
        const body = init.body ? JSON.parse(init.body) : null;
        if (m === "PUT") putQueue.push({ body, ...d });
        else if (m === "POST" && body?.action === "update") updateQueue.push({ body, ...d });
        else if (m === "POST") postQueue.push(d);
        return d.promise;
      }));
      stubNavigation();
      openApp("/Products/InventoryValue", { env: "production" });
      await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
      return { getUpdateQueue: () => updateQueue };
    };
    const prodCell = () => document.querySelector('[data-inv-loc="prod"][data-asin="B0STOCK001"]');

    it("still saves a count confirmed in a modal opened before the refresh, and keeps modal open without resurrecting if save fails", async () => {
      const { getUpdateQueue } = await openStockOnly();
      document.querySelector('[data-inv-edit="B0STOCK001"]').click();
      const modal = document.querySelector(".prod-edit-modal");
      expect(modal.querySelector('[name="stockProduction"]').value).toBe("5");

      // Another session cleared the count, so the refresh no longer returns the product.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(1));
      postQueue[0].resolve(json({ rows: [] }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));

      modal.querySelector('[name="stockProduction"]').value = "7";
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(getUpdateQueue()).toHaveLength(1));
      expect(getUpdateQueue()[0].body).toEqual({ action: "update", asin: "B0STOCK001", stocks: { production: 7 } });

      // Failed save keeps modal open with error without recreating the row.
      getUpdateQueue()[0].resolve(failed("Save failed."));
      await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Save failed."));
      expect(gridRows()).toHaveLength(0);

      // Retry succeeds and recreates the stock-only row with 7.
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(getUpdateQueue()).toHaveLength(2));
      getUpdateQueue()[1].resolve(json({ saved: true, product: { asin: "B0STOCK001", stocks: { production: 7 } } }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
      expect(prodCell().textContent.trim()).toBe("7");
    });

    it("rolls a failed in-flight save back to no stock instead of the count from before the refresh", async () => {
      await openStockOnly();
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(1));

      prodCell().click();
      const input = document.querySelector("[data-inv-input]");
      input.value = "9";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await vi.waitFor(() => expect(putQueue).toHaveLength(1));

      // The refresh omits the product; the pending 9 keeps it on the grid.
      postQueue[0].resolve(json({ rows: [] }));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Products refreshed."));
      expect(gridRows()).toHaveLength(1);
      expect(prodCell().textContent.trim()).toBe("9");

      putQueue[0].resolve(failed("Save failed."));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Save failed."));
      expect(gridRows()).toHaveLength(0);
    });

    it("preserves an open uncommitted inline draft when a different field's save fails", async () => {
      await openStockOnly();
      prodCell().click();
      const prodInput = document.querySelector("[data-inv-input]");
      prodInput.value = "9";
      prodInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await vi.waitFor(() => expect(putQueue).toHaveLength(1));

      document.querySelector('[data-inv-loc="freight"][data-asin="B0STOCK001"]').click();
      const freightInput = document.querySelector("[data-inv-input]");
      freightInput.focus();
      freightInput.value = "12";

      putQueue[0].resolve(failed("Save failed."));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Save failed."));
      const preserved = document.querySelector("[data-inv-input]");
      expect(preserved).not.toBeNull();
      expect(preserved.dataset.field).toBe("freight");
      expect(preserved.value).toBe("12");
      expect(document.activeElement).toBe(preserved);
      expect(prodCell().textContent.trim()).toBe("5");
    });

    it("keeps a stock-only row recreated from an open modal while a second refresh is pending", async () => {
      const { getUpdateQueue } = await openStockOnly();
      document.querySelector('[data-inv-edit="B0STOCK001"]').click();
      const modal = document.querySelector(".prod-edit-modal");

      // Refresh #1 omits the row; Refresh #2 starts before the user saves from the modal.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(1));
      postQueue[0].resolve(json({ rows: [] }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));

      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(2));

      modal.querySelector('[name="stockProduction"]').value = "7";
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(getUpdateQueue()).toHaveLength(1));
      getUpdateQueue()[0].resolve(json({ saved: true, product: { asin: "B0STOCK001", stocks: { production: 7 } } }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

      // Refresh #2 still omits B0STOCK001; the recreated live row must remain visible.
      postQueue[1].resolve(json({ rows: [] }));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Products refreshed."));
      expect(gridRows()).toHaveLength(1);
      expect(prodCell().textContent.trim()).toBe("7");
    });

    it("rejects a simulated price too large to value and keeps the previous price", async () => {
      await openStockOnly();
      const priceCell = () => document.querySelector('[data-inv-price][data-asin="B0STOCK001"]');
      const before = priceCell().textContent;
      const payoutBefore = gridRows()[0].children[3].textContent;

      priceCell().click();
      const input = document.querySelector("[data-inv-input]");
      input.value = "5000000";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(document.querySelector("#toast").textContent).toContain("Enter a price of $1,000,000 or less.");
      expect(priceCell().textContent).toBe(before);
      expect(gridRows()[0].children[3].textContent).toBe(payoutBefore);

      priceCell().click();
      const ok = document.querySelector("[data-inv-input]");
      ok.value = "1000000";
      ok.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(priceCell().textContent).not.toBe(before);
      expect(gridRows()[0].children[3].textContent).not.toContain("Infinity");
    });

    it("keeps a simulated price (including cleared) committed while Refresh is in flight", async () => {
      await openStockOnly();
      const priceCell = () => document.querySelector('[data-inv-price][data-asin="B0STOCK001"]');

      // A price simulated before Refresh starts yields to the refreshed catalog price.
      priceCell().click();
      let input = document.querySelector("[data-inv-input]");
      input.value = "18.00";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(priceCell().textContent.trim()).toBe("$18.00");

      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(1));
      postQueue[0].resolve(json({ rows: [{ ...stockOnly, price: 26.99 }] }));
      await vi.waitFor(() => expect(priceCell().textContent.trim()).toBe("$26.99"));
      await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));

      // A price committed while Refresh is in flight stays applied after the response lands.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(2));
      priceCell().click();
      input = document.querySelector("[data-inv-input]");
      input.value = "24.99";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      postQueue[1].resolve(json({ rows: [{ ...stockOnly, price: 26.99 }] }));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Products refreshed."));
      expect(priceCell().textContent.trim()).toBe("$24.99");
      expect(gridRows()[0].children[3].textContent.trim()).toBe("$16.24");
      await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));

      // Clearing the simulated price during an in-flight Refresh also stays cleared.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(3));
      priceCell().click();
      input = document.querySelector("[data-inv-input]");
      input.value = "";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      postQueue[2].resolve(json({ rows: [{ ...stockOnly, price: 26.99 }] }));
      await vi.waitFor(() => expect(priceCell().textContent.trim()).toBe("Set"));
      expect(gridRows()[0].children[3].textContent.trim()).toBe("");
    });

    it("restores an omitted stock-only row when a committed save is followed by a failed queued clear", async () => {
      await openStockOnly();
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(1));

      prodCell().click();
      let input = document.querySelector("[data-inv-input]");
      input.value = "9";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await vi.waitFor(() => expect(putQueue).toHaveLength(1));

      // Clear before PUT #1 (prod=9) settles, then Refresh omits the row cleanly.
      prodCell().click();
      input = document.querySelector("[data-inv-input]");
      input.value = "";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      postQueue[0].resolve(json({ rows: [] }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));

      // PUT #1 commits 9 to DB, then the queued clear fails and must recreate the row with 9.
      putQueue[0].resolve(json({ asin: "B0STOCK001", prod: 9 }));
      await vi.waitFor(() => expect(putQueue).toHaveLength(2));
      expect(putQueue[1].body).toEqual({ asin: "B0STOCK001", prod: 0 });
      putQueue[1].resolve(failed("Clear failed."));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Clear failed."));
      expect(gridRows()).toHaveLength(1);
      expect(prodCell().textContent.trim()).toBe("9");
    });

    it("does not recreate a hidden product after overlapping stock edits, failed PUT rollback, or stale edit modal submission", async () => {
      const { getUpdateQueue } = await openStockOnly();
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(postQueue).toHaveLength(1));

      // Edit stock while Refresh is in flight, then Refresh returns the ASIN in hiddenAsins.
      prodCell().click();
      const input = document.querySelector("[data-inv-input]");
      input.value = "9";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await vi.waitFor(() => expect(putQueue).toHaveLength(1));

      // Also open the Edit modal before Refresh resolves so the modal remains mounted after the row disappears.
      document.querySelector('[data-inv-edit="B0STOCK001"]').click();
      const openModal = document.querySelector(".prod-edit-modal");
      expect(openModal).not.toBeNull();
      openModal.querySelector('[name="stockInbound"]').value = "4";

      postQueue[0].resolve(json({ rows: [], hiddenAsins: ["B0STOCK001"] }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));

      // Submitting the still-open modal refuses to resurrect the hidden row and failing the in-flight PUT keeps the grid empty.
      openModal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(openModal.querySelector("[data-prod-edit-err]").textContent).toContain("hidden"));
      expect(getUpdateQueue()).toHaveLength(0);
      expect(gridRows()).toHaveLength(0);

      putQueue[0].resolve(failed("Save failed."));
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Save failed."));
      expect(gridRows()).toHaveLength(0);
    });

    it("removes a product immediately when Discontinued / hide is saved from the unified modal", async () => {
      const { getUpdateQueue } = await openStockOnly();
      document.querySelector('[data-inv-edit="B0STOCK001"]').click();
      const modal = document.querySelector(".prod-edit-modal");
      modal.querySelector('[name="hidden"]').checked = true;
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(getUpdateQueue()).toHaveLength(1));
      expect(getUpdateQueue()[0].body).toEqual({ action: "update", asin: "B0STOCK001", hidden: true });

      getUpdateQueue()[0].resolve(json({ saved: true, products: [], product: null }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));
    });

    it("waits for a pending inline stock save before reading modal settingsVersion and keeps a confirmed hide when an earlier refresh finishes", async () => {
      const visibleRow = {
        asin: "B0INVHID01", sku: "SKU-H", title: "Hide Inventory Row",
        price: 20, referralRate: 0.15, fbaFee: 5, otherFees: 0, hasFees: true,
        prod: 5, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 0, transfer: 0,
      };
      const keptRow = {
        asin: "B0INVSHW02", sku: "SKU-K", title: "Visible Inventory Row",
        price: 20, referralRate: 0.15, fbaFee: 5, otherFees: 0, hasFees: true,
        prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 10, transfer: 0,
      };
      const putQueue = [];
      const refreshQueue = [];
      const detailGets = [];
      const updatePosts = [];
      let putCommitted = false;
      const dfr = () => {
        let resolve;
        return { promise: new Promise(res => { resolve = res; }), resolve };
      };
      vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
        const m = init.method || "GET";
        if (m === "GET" && String(url).includes("asin=B0INVHID01")) {
          detailGets.push(String(url));
          return Promise.resolve(json({
            product: {
              asin: "B0INVHID01",
              title: "Hide Inventory Row",
              preferredSku: "SKU-H",
              preferredSkuSetting: "",
              skus: ["SKU-H"],
              stocks: { production: putCommitted ? 12 : 5, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
              hidden: false,
              settingsVersion: putCommitted ? "2:2026-12-11" : "1:2026-12-11",
            },
          }));
        }
        if (m === "GET" && String(url).includes("asin=B0INVSHW02")) {
          detailGets.push(String(url));
          return Promise.resolve(json({
            product: {
              asin: "B0INVSHW02",
              title: "Visible Inventory Row",
              preferredSku: "SKU-K",
              preferredSkuSetting: "",
              skus: ["SKU-K"],
              stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
              hidden: false,
              settingsVersion: "2:2026-12-11",
            },
          }));
        }
        if (m === "GET") {
          return Promise.resolve(json({
            snapshotDate: "2026-12-07",
            syncedAt: "2026-12-07T14:00:00Z",
            rows: [visibleRow, keptRow],
            hiddenAsins: [],
          }));
        }
        const body = init.body ? JSON.parse(init.body) : {};
        const d = dfr();
        if (m === "PUT") putQueue.push({ body, ...d });
        else if (body.action === "update") updatePosts.push({ body, ...d });
        else refreshQueue.push(d);
        return d.promise;
      }));
      stubNavigation();
      openApp("/Products/InventoryValue", { env: "production" });
      await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

      // Inline PUT is in flight when modal opens: modal must wait for PUT to finish before fetching settingsVersion.
      document.querySelector('[data-inv-loc="prod"][data-asin="B0INVHID01"]').click();
      const invIn = document.querySelector("[data-inv-input]");
      invIn.value = "12";
      invIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await vi.waitFor(() => expect(putQueue).toHaveLength(1));

      document.querySelector('[data-inv-edit="B0INVHID01"]').click();
      await Promise.resolve();
      expect(detailGets).toHaveLength(0);

      putCommitted = true;
      putQueue[0].resolve(json({ asin: "B0INVHID01", prod: 12 }));
      await vi.waitFor(() => expect(detailGets).toHaveLength(1));
      const modal = document.querySelector(".prod-edit-modal");
      modal.querySelector('[name="stockInbound"]').value = "7";
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(updatePosts).toHaveLength(1));
      expect(updatePosts[0].body).toEqual({
        action: "update",
        asin: "B0INVHID01",
        expectedVersion: "2:2026-12-11",
        stocks: { inbound: 7 },
      });
      updatePosts[0].resolve(json({
        saved: true,
        product: {
          asin: "B0INVHID01",
          stocks: { production: 12, inbound: 7, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
          hidden: false,
          settingsVersion: "3:2026-12-11",
        },
      }));
      await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());

      // Stale Refresh started before hiding via modal must not resurrect the hidden row or add it back to totals.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(refreshQueue).toHaveLength(1));
      document.querySelector('[data-inv-edit="B0INVHID01"]').click();
      const hideModal = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(hideModal.querySelector('[name="stockInbound"]').value).toBe("7"));
      hideModal.querySelector('[name="hidden"]').checked = true;
      hideModal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(updatePosts).toHaveLength(2));
      updatePosts[1].resolve(json({ saved: true, products: [], product: null }));
      await vi.waitFor(() => expect(gridRows().map(r => r.dataset.k)).toEqual(["B0INVSHW02"]));

      refreshQueue[0].resolve(json({ rows: [visibleRow, keptRow], hiddenAsins: [] }));
      await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));
      expect(gridRows().map(r => r.dataset.k)).toEqual(["B0INVSHW02"]);
      expect(sumRow().children[15].textContent).toBe("10");

      // Hiding the last remaining row with a stored snapshot keeps the existing syncedAt timestamp in .meta
      // and shows the Hide/show guidance instead of missing snapshots.
      expect(document.querySelector(".meta").textContent).toContain("Updated");
      document.querySelector('[data-inv-edit="B0INVSHW02"]').click();
      const hideLast = document.querySelector(".prod-edit-modal");
      hideLast.querySelector('[name="hidden"]').checked = true;
      hideLast.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(updatePosts).toHaveLength(3));
      updatePosts[2].resolve(json({ saved: true, products: [], product: null }));
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));
      expect(document.querySelector(".meta").textContent).toContain("Updated");

      // Re-open on a store where all stored inventory is already hidden on initial GET vs only Ads-only hidden rows.
      vi.stubGlobal("fetch", vi.fn(async () => json({ snapshotDate: "2026-12-07", rows: [], hiddenAsins: ["B0ADSONLY"], hiddenInventoryCount: 0 })));
      openApp("/Products/InventoryValue", { env: "production" });
      await vi.waitFor(() => expect(document.querySelector("[data-inv-status]").hidden).toBe(false));
      expect(document.querySelector("[data-inv-status]").innerHTML).toContain("No products or inventory snapshots stored yet");

      vi.stubGlobal("fetch", vi.fn(async () => json({ snapshotDate: "2026-12-07", rows: [], hiddenAsins: ["B0INVHID01"], hiddenInventoryCount: 1 })));
      openApp("/Products/InventoryValue", { env: "production" });
      await vi.waitFor(() => expect(document.querySelector("[data-inv-status]").hidden).toBe(false));
      const statusHtml = document.querySelector("[data-inv-status]").innerHTML;
      expect(statusHtml).toContain("/Products/HideShow");
      expect(statusHtml).not.toContain("No products or inventory snapshots stored yet");
    });

    it("blocks modal Save when detail GET returns { product: null } until a retry succeeds, keeps versioned unhide state, and ignores non-visibility edits as unhides", async () => {
      const row = {
        asin: "B0UNHIDINV", sku: "SKU-OLD", title: "Unhide Inventory Item",
        price: 20, referralRate: 0.15, fbaFee: 5, otherFees: 0, hasFees: true,
        prod: 3, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 4, transfer: 0,
      };
      let returnNullDetail = true;
      let currentHidden = false;
      let currentVer = 8;
      let currentSku = "SKU-OLD";
      const updatePosts = [];
      const refreshResolvers = [];
      vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
        const m = init.method || "GET";
        if (m === "GET" && String(url).includes("asin=B0UNHIDINV")) {
          if (returnNullDetail) return Promise.resolve(json({ product: null, updatedAt: null }));
          return Promise.resolve(json({
            product: {
              asin: "B0UNHIDINV",
              title: "Unhide Inventory Item",
              preferredSku: currentSku,
              preferredSkuSetting: currentSku === "SKU-OLD" ? "" : currentSku,
              skus: currentSku === "SKU-OLD" ? ["SKU-OLD"] : [currentSku, "SKU-OLD"],
              stocks: { production: 3, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
              hidden: currentHidden,
              settingsVersion: `${currentVer}:2026-12-11`,
            },
          }));
        }
        if (m === "GET") return Promise.resolve(json({ snapshotDate: "2026-12-07", syncedAt: "2026-12-07T14:00:00Z", rows: [row], hiddenAsins: [], hiddenInventoryCount: 0 }));
        const body = JSON.parse(init.body);
        if (body.action === "refresh") {
          return new Promise(resolve => {
            refreshResolvers.push(() => resolve(json({ rows: [{ ...row, hidden: true }], hiddenAsins: ["B0UNHIDINV"], hiddenInventoryCount: 1 })));
          });
        }
        updatePosts.push(body);
        if (body.expectedVersion !== `${currentVer}:2026-12-11`) {
          return Promise.resolve(failed(`Stale version ${body.expectedVersion} != ${currentVer}:2026-12-11`, 409));
        }
        if ("hidden" in body) currentHidden = Boolean(body.hidden);
        if ("preferredSku" in body) currentSku = body.preferredSku || "SKU-OLD";
        currentVer += 1;
        return Promise.resolve(json({
          saved: true,
          product: {
            asin: "B0UNHIDINV",
            preferredSku: currentSku,
            preferredSkuSetting: currentSku === "SKU-OLD" ? "" : currentSku,
            skus: currentSku === "SKU-OLD" ? ["SKU-OLD"] : [currentSku, "SKU-OLD"],
            stocks: { production: 3, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            hidden: currentHidden,
            settingsVersion: `${currentVer}:2026-12-11`,
          },
        }));
      }));
      stubNavigation();
      openApp("/Products/InventoryValue", { env: "production" });
      await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

      // Missing product ({ product: null }) blocks unversioned POST until retry recovers.
      document.querySelector('[data-inv-edit="B0UNHIDINV"]').click();
      const modal = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Couldn't load current product details."));
      modal.querySelector('[name="preferredSku"]').value = "SKU-NEW";
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(modal.querySelector("[data-ok]").disabled).toBe(false));
      expect(updatePosts).toHaveLength(0);

      // Recover detail GET (ver 8, hidden:false); preferredSku-only save advances ver to 9 while staying visible.
      returnNullDetail = false;
      modal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(updatePosts).toHaveLength(1));
      expect(updatePosts[0]).toEqual({
        action: "update",
        asin: "B0UNHIDINV",
        expectedVersion: "8:2026-12-11",
        preferredSku: "SKU-NEW",
      });
      await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());

      // Another tab hides B0UNHIDINV and starts an Inventory refresh before this tab reloads; opening modal2 sees ver 9, hidden:true.
      currentHidden = true;
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(refreshResolvers).toHaveLength(1));

      document.querySelector('[data-inv-edit="B0UNHIDINV"]').click();
      const modal2 = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(modal2.querySelector('[name="hidden"]').checked).toBe(true));
      modal2.querySelector('[name="hidden"]').checked = false;
      modal2.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(updatePosts).toHaveLength(2));
      expect(updatePosts[1]).toEqual({
        action: "update",
        asin: "B0UNHIDINV",
        expectedVersion: "9:2026-12-11",
        hidden: false,
      });
      await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());

      refreshResolvers.shift()();
      await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));
      expect(gridRows().map(r => r.dataset.k)).toEqual(["B0UNHIDINV"]);

      // An ordinary preferredSku-only save (hidden already false, ver 10 -> 11) must NOT record an unhide op that blocks another session's hide on refresh.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(refreshResolvers).toHaveLength(1));
      document.querySelector('[data-inv-edit="B0UNHIDINV"]').click();
      const modal3 = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(modal3.querySelector('[name="preferredSku"]').value).toBe("SKU-NEW"));
      modal3.querySelector('[name="preferredSku"]').value = "SKU-THIRD";
      modal3.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(updatePosts).toHaveLength(3));
      expect(updatePosts[2]).toEqual({
        action: "update",
        asin: "B0UNHIDINV",
        expectedVersion: "10:2026-12-11",
        preferredSku: "SKU-THIRD",
      });
      refreshResolvers.shift()();
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));
    });

    it("preserves Inventory SKU across non-SKU saves, falls back to Inventory defaultSku on clear, and keeps Hide/show empty status across stale refresh hides", async () => {
      const invRow = {
        asin: "B0INVSKU01", sku: "INV-CUR", defaultSku: "INV-CUR", title: "Inventory SKU Item",
        price: 20, referralRate: 0.15, fbaFee: 5, otherFees: 0, hasFees: true,
        prod: 4, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 2, transfer: 0,
      };
      let currentPref = "";
      let resolveRefresh;
      const csvClicks = [];
      const origCreateElement = document.createElement.bind(document);
      vi.spyOn(URL, "createObjectURL").mockImplementation(blob => { csvClicks.push(blob); return "blob:inv-csv"; });
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      vi.spyOn(document, "createElement").mockImplementation((tag, opts) => {
        const el = origCreateElement(tag, opts);
        if (String(tag).toLowerCase() === "a") el.click = () => {};
        return el;
      });
      vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
        const m = init.method || "GET";
        if (m === "GET" && String(url).includes("asin=B0INVSKU01")) {
          // Simulate /api/products?view=hide-show returning a retired catalog fallback SKU ("RET-CAT") when no override is saved.
          return json({
            product: {
              asin: "B0INVSKU01",
              title: "Inventory SKU Item",
              preferredSku: currentPref || "RET-CAT",
              preferredSkuSetting: currentPref,
              defaultSku: "RET-CAT",
              skus: currentPref ? [currentPref, "RET-CAT", "INV-CUR"] : ["RET-CAT", "INV-CUR"],
              stocks: { production: 4, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
              hidden: false,
              settingsVersion: "1:2026-12-11",
            },
          });
        }
        if (m === "GET") return json({ snapshotDate: "2026-12-10", syncedAt: "2026-12-10T10:00:00Z", rows: [invRow], hiddenAsins: [], hiddenInventoryCount: 0 });
        const body = JSON.parse(init.body);
        if (body.action === "refresh") {
          return await new Promise(resolve => {
            resolveRefresh = () => resolve(json({ snapshotDate: "2026-12-10", rows: [invRow], hiddenAsins: [], hiddenInventoryCount: 0 }));
          });
        }
        if ("preferredSku" in body) currentPref = body.preferredSku || "";
        return json({
          saved: true,
          product: {
            asin: "B0INVSKU01",
            preferredSku: currentPref || "RET-CAT",
            preferredSkuSetting: currentPref,
            defaultSku: "RET-CAT",
            skus: currentPref ? [currentPref, "RET-CAT", "INV-CUR"] : ["RET-CAT", "INV-CUR"],
            stocks: { production: 4, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            hidden: Boolean(body.hidden),
            settingsVersion: "2:2026-12-11",
          },
        });
      }));
      stubNavigation();
      const sp = openApp("/Products/InventoryValue", { env: "production" });
      await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

      // Carton-only save must NOT replace INV-CUR with Products' RET-CAT fallback (row state or CSV).
      document.querySelector('[data-inv-edit="B0INVSKU01"]').click();
      const cartonModal = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(cartonModal.querySelector('[name="cartonLength"]')).not.toBeNull());
      cartonModal.querySelector('[name="cartonLength"]').value = "18";
      cartonModal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
      expect(sp._grids.inv.rows[0].p.sku).toBe("INV-CUR");
      document.querySelector('[data-act="invcsv"]').click();
      const cartonCsv = await csvClicks[0].text();
      expect(cartonCsv).toContain("INV-CUR");
      expect(cartonCsv).not.toContain("RET-CAT");

      // Set an override then clear it: clearing falls back to Inventory's INV-CUR, not Products' RET-CAT.
      document.querySelector('[data-inv-edit="B0INVSKU01"]').click();
      const setModal = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(setModal.querySelector('[name="preferredSku"]')).not.toBeNull());
      setModal.querySelector('[name="preferredSku"]').value = "OVR-SKU";
      setModal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
      expect(sp._grids.inv.rows[0].p.sku).toBe("OVR-SKU");

      document.querySelector('[data-inv-edit="B0INVSKU01"]').click();
      const clrModal = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(clrModal.querySelector('[name="preferredSku"]').value).toBe("OVR-SKU"));
      clrModal.querySelector('[name="preferredSku"]').value = "";
      clrModal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
      expect(sp._grids.inv.rows[0].p.sku).toBe("INV-CUR");
      document.querySelector('[data-act="invcsv"]').click();
      const csvText = await csvClicks[1].text();
      expect(csvText).toContain("INV-CUR");
      expect(csvText).not.toContain("RET-CAT");

      // Starting refresh while B0INVSKU01 is visible, then hiding it before refresh resolves, keeps Hide/show empty status.
      document.querySelector('[data-act="refresh"]').click();
      await vi.waitFor(() => expect(typeof resolveRefresh).toBe("function"));
      document.querySelector('[data-inv-edit="B0INVSKU01"]').click();
      const hideModal = document.querySelector(".prod-edit-modal");
      await vi.waitFor(() => expect(hideModal.querySelector('[name="hidden"]')).not.toBeNull());
      hideModal.querySelector('[name="hidden"]').checked = true;
      hideModal.querySelector("[data-ok]").click();
      await vi.waitFor(() => expect(gridRows()).toHaveLength(0));

      resolveRefresh();
      await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));
      const statusHtml = document.querySelector("[data-inv-status]").innerHTML;
      expect(statusHtml).toContain("/Products/HideShow");
      expect(statusHtml).not.toContain("No products or inventory snapshots stored yet");
    });
  });
});
