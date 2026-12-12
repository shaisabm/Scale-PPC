// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const grid = () => document.querySelector('[data-grid="roi"]');
const rows = () => [...document.querySelectorAll('[data-grid="roi"] > tbody > tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="roi"] > thead th')];
const headerText = th => {
  const clone = th.cloneNode(true);
  clone.querySelectorAll(".th-tools, .col-resizer").forEach(el => el.remove());
  clone.innerHTML = clone.innerHTML.replace(/<br\s*\/?>/gi, " ");
  return clone.textContent.replace(/\s+/g, " ").trim();
};
const labels = () => headers().map(headerText);
const rowByAsin = asin => rows().find(tr => tr.dataset.k === asin);

describe("/Products/ROI", () => {
  it("renders sample products reusing SP.grid, exact columns, tooltips, and footer without API calls", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    openApp("/Products/ROI", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    expect(document.querySelector("#page-title-text").textContent).toBe("ROI");
    expect([...document.querySelectorAll(".actions .act")].map(b => b.textContent.trim())).toEqual([
      "Refresh products",
      "Download as CSV",
      "Update Expected Fulfillment Fee",
    ]);
    expect(document.querySelector(".note").textContent).toContain("Tip: You can change the Price to simulate");
    expect(document.querySelector("[data-gsearch=roi]")).not.toBeNull();
    expect(document.querySelector("[data-gcols=roi]")).toBeNull();
    expect(labels()).toEqual([
      "Product", "Parent", "ASIN", "SKU", "Selling price", "Production cost", "Freight cost",
      "Expected fulfillment fee", "Fulfillment fee", "Referral fee", "Payout", "Profit",
      "ROI", "Margin", "Break even price", "Days to double ROI", "Action",
    ]);

    // Filter funnels match the reference columns only.
    expect([...document.querySelectorAll('[data-grid="roi"] [data-gfilter]')].map(b => b.dataset.gfilter)).toEqual([
      "parent", "asin", "sku", "price", "fee",
    ]);
    expect(headers().find(th => headerText(th) === "Margin").querySelector(".i").getAttribute("title")).toBe(
      "Margin is the same as the product breakeven ACOS.",
    );
    expect(headers().find(th => headerText(th) === "Days to double ROI").querySelector(".i").getAttribute("title")).toContain(
      "Calculates how long it takes to double investment",
    );
    expect(document.querySelector("[data-gfoot=roi]").textContent).toBe("Items 1 to 3 of 3");
    expect(fetch).not.toHaveBeenCalled();

    // First sample product shows calculated payout, profit, 2-decimal ROI & Margin, and break-even price.
    const r1 = rowByAsin("DEMO1001AA");
    expect(r1.children[4].textContent).toBe("$24.99");
    expect(r1.children[5].textContent).toBe("$8.50");
    expect(r1.children[6].textContent).toBe("Add cost");
    expect(r1.children[7].textContent).toBe("...");
    expect(r1.children[8].textContent).toBe("$8.27");
    expect(r1.children[9].textContent).toBe("$3.75");
    expect(r1.children[10].textContent).toBe("$12.97");
    expect(r1.children[11].textContent).toBe("$4.47");
    expect(r1.children[12].textContent).toBe("52.59%");
    expect(r1.children[13].textContent).toBe("17.89%");
    expect(r1.children[14].textContent).toBe("$19.73");
    expect(r1.children[15].textContent).toBe("");
    expect(r1.querySelector("[data-edit-product=DEMO1001AA]")).not.toBeNull();

    // Uncosted sample product shows Add cost links and blank computed economics.
    const r3 = rowByAsin("DEMO1003CC");
    expect(r3.children[5].textContent).toBe("Add cost");
    expect(r3.children[6].textContent).toBe("Add cost");
    expect(r3.children[10].textContent).toBe("");
    expect(r3.children[11].textContent).toBe("");
    expect(r3.children[14].textContent).toBe("");
  });

  it("simulates selling price inline, updates costs/expected fee via modals, and supports search, filters, and CSV export", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    const blobs = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(blob => {
      blobs.push(blob);
      return "blob:roi-test";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    openApp("/Products/ROI/Index", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    // Inline selling-price simulation on DEMO1001AA: $26.99 matches screenshot numbers.
    rowByAsin("DEMO1001AA").querySelector('[data-sim-price="DEMO1001AA"]').click();
    const priceInput = document.querySelector('[data-sim-input="DEMO1001AA"]');
    expect(priceInput).not.toBeNull();
    priceInput.value = "26.99";
    priceInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    // Escape cancels without changing simulated price; blur commits in-place without detaching other rows.
    rowByAsin("DEMO1001AA").querySelector('[data-sim-price="DEMO1001AA"]').click();
    const cancelInput = document.querySelector('[data-sim-input="DEMO1001AA"]');
    cancelInput.value = "99.00";
    cancelInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(rowByAsin("DEMO1001AA").children[4].textContent).toBe("$26.99");

    rowByAsin("DEMO1001AA").querySelector('[data-sim-price="DEMO1001AA"]').click();
    const blurInput = document.querySelector('[data-sim-input="DEMO1001AA"]');
    blurInput.value = "28.00";
    blurInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(rowByAsin("DEMO1001AA").children[4].textContent).toBe("$28.00");

    rowByAsin("DEMO1001AA").querySelector('[data-sim-price="DEMO1001AA"]').click();
    const restoreInput = document.querySelector('[data-sim-input="DEMO1001AA"]');
    restoreInput.value = "26.99";
    restoreInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    const r1 = rowByAsin("DEMO1001AA");
    expect(r1.children[4].textContent).toBe("$26.99");
    expect(r1.children[9].textContent).toBe("$4.05");
    expect(r1.children[10].textContent).toBe("$14.67");
    expect(r1.children[11].textContent).toBe("$6.17");
    expect(r1.children[12].textContent).toBe("72.59%");
    expect(r1.children[13].textContent).toBe("22.86%");
    expect(r1.children[14].textContent).toBe("$19.73");

    // Edit DEMO1003CC via unified Edit product modal (Production cost $2.30) and inline Expected fulfillment fee ($5.53).
    rowByAsin("DEMO1003CC").querySelector('[data-edit-product="DEMO1003CC"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    expect(modal).not.toBeNull();
    expect(modal.querySelector(".modal-head h3").textContent).toBe("Edit product DEMO1003CC");
    expect(modal.querySelector('[name="stockProduction"]')).not.toBeNull();
    expect(modal.querySelector('[name="cartonLength"]')).not.toBeNull();
    modal.querySelector('[name="productionCost"]').value = "2.30";
    modal.querySelector("[data-ok]").click();
    rowByAsin("DEMO1003CC").querySelector('[data-edit-expfee="DEMO1003CC"]').click();
    document.querySelector('.modal [name="expFee"]').value = "5.53";
    document.querySelector(".modal [data-ok]").click();

    const r3 = rowByAsin("DEMO1003CC");
    expect(r3.children[5].textContent).toBe("$2.30");
    expect(r3.children[7].textContent).toBe("$5.53");
    expect(r3.children[10].textContent).toBe("$7.21");
    expect(r3.children[11].textContent).toBe("$4.91");
    expect(r3.children[12].textContent).toBe("213.48%");
    expect(r3.children[13].textContent).toBe("32.76%");
    expect(r3.children[14].textContent).toBe("$9.21");

    // Add freight cost via inline Add cost modal and verify negative profit renders with .neg.
    rowByAsin("DEMO1002BB").querySelector('[data-edit-cost="freight"]').click();
    document.querySelector('.modal [name="c"]').value = "10.00";
    document.querySelector(".modal [data-ok]").click();
    expect(rowByAsin("DEMO1002BB").children[11].querySelector(".neg").textContent).toBe("($5.53)");

    // Instant search + CSV export of filtered rows.
    const search = document.querySelector("[data-gsearch=roi]");
    search.value = "DEMO1001AA";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows()).toHaveLength(1);
    expect(document.querySelector("[data-gfoot=roi]").textContent).toBe("Items 1 to 1 of 1");

    document.querySelector('[data-act="roi-csv"]').click();
    expect(blobs).toHaveLength(1);
    const csv = await blobs[0].text();
    expect(csv).toContain("Parent,ASIN,SKU,Selling price");
    expect(csv).toContain("DEMO1001AA,DEMO-01-BLU,26.99,8.50");
    expect(csv).not.toContain("DEMO1002BB");

    // Numeric column filter works via SP.grid.
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows()).toHaveLength(3);
    grid().querySelector('[data-gfilter="price"]').click();
    document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]').value = "26";
    document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]').dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector(".grid-num-filter-pop [data-gfilter-apply]").click();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].dataset.k).toBe("DEMO1001AA");
    grid().querySelector('[data-gfilter="price"]').click();
    document.querySelector(".grid-num-filter-pop [data-gfilter-remove]").click();
    expect(rows()).toHaveLength(3);

    // Sample Refresh products restores initial prices and preserves product thumbnails.
    document.querySelector('[data-act="refresh"]').click();
    expect(rows()).toHaveLength(3);
    expect(rowByAsin("DEMO1001AA").children[4].textContent).toBe("$24.99");
    expect(rowByAsin("DEMO1001AA").querySelector(".thumb")).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelector("#toast").textContent).toContain("Products refreshed.");

    // It keeps the costs and expected fee edited above, and recomputes from them.
    const kept = rowByAsin("DEMO1003CC");
    expect(kept.children[5].textContent).toBe("$2.30");
    expect(kept.children[7].textContent).toBe("$5.53");
    expect(kept.children[12].textContent).toBe("213.48%");
    expect(rowByAsin("DEMO1002BB").children[6].textContent).toBe("$10.00");
  });

  it("loads live data from /api/products, redirects on 401, persists saves, and preserves simulated price", async () => {
    const initial = [
      {
        asin: "B0GWFSPMYQ", sku: "SLX-HGS-01-New", parent: "", title: "Weighted Jump Rope",
        image: "/api/ads/product-image?asin=B0GWFSPMYQ", price: 26.99, cost: 8.5, freight: null,
        expFee: null, fee: 8.27, referral: 4.05, feesPrice: 26.99, referralRate: 4.05 / 26.99, otherFees: 0,
        payout: 14.67, profit: 6.17, roi: 72.59, margin: 22.86, breakEvenPrice: 19.73, daysToDouble: null,
      },
      {
        asin: "B0HMPR79CZ", sku: "SLX-CJR-01", parent: "", title: "Counter Jump Rope",
        image: "/api/ads/product-image?asin=B0HMPR79CZ", price: 14.99, cost: 2.3, freight: null,
        expFee: null, fee: 5.53, referral: 2.25, feesPrice: 14.99, referralRate: 2.25 / 14.99, otherFees: 0,
        payout: 7.21, profit: 4.91, roi: 213.48, margin: 32.76, breakEvenPrice: 9.21, daysToDouble: null,
      },
    ];
    let current = structuredClone(initial);
    const assign = stubNavigation();
    const fetch = stubFetch({
      "GET /api/products": () => ({ products: current, hasSpCredentials: true }),
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        if (body.action === "save") {
          current = current.map(p => (p.asin === body.asin ? {
            ...p,
            ...("productionCost" in body ? { cost: body.productionCost } : {}),
            ...("freightCost" in body ? { freight: body.freightCost } : {}),
            ...("expectedFee" in body ? { expFee: body.expectedFee } : {}),
          } : p));
          return { ok: true, products: current };
        }
        if (body.action === "refresh") {
          return { ok: true, refreshed: 2, errors: [], products: initial };
        }
        if (body.action === "updateExpectedFees") {
          current = current.map(p => ({ ...p, expFee: p.fee }));
          return { ok: true, updatedCount: 2, errors: [], products: current };
        }
        return { status: 400, json: { error: "Bad action" } };
      },
    });

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(fetch.mock.calls[0][0]).toBe("/api/products?view=roi");
    expect(rowByAsin("B0GWFSPMYQ").querySelector(".zero-thumb").getAttribute("src")).toBe("/api/ads/product-image?asin=B0GWFSPMYQ");
    expect(rowByAsin("B0GWFSPMYQ").children[12].textContent).toBe("72.59%");
    expect(rowByAsin("B0HMPR79CZ").children[14].textContent).toBe("$9.21");

    // Simulate selling price locally (must not call POST /api/products), and preserve it across saving freight cost.
    rowByAsin("B0GWFSPMYQ").querySelector('[data-sim-price="B0GWFSPMYQ"]').click();
    const simInput = document.querySelector('[data-sim-input="B0GWFSPMYQ"]');
    simInput.value = "30.00";
    simInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(fetch).toHaveBeenCalledTimes(1);

    rowByAsin("B0GWFSPMYQ").querySelector('[data-edit-cost="freight"]').click();
    document.querySelector('.modal [name="c"]').value = "1.50";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[6].textContent).toBe("$1.50"));
    expect(rowByAsin("B0GWFSPMYQ").children[4].textContent).toBe("$30.00");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      action: "save", asin: "B0GWFSPMYQ", freightCost: 1.5,
    });

    // Update Expected Fulfillment Fee and Refresh products actions.
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[7].textContent).toBe("$8.27"));
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[4].textContent).toBe("$26.99"));

    // Signed-out live request redirects to login.
    stubFetch({ "GET /api/products": { status: 401, json: { error: "Sign in required." } } });
    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FProducts%2FROI"));
  });

  it("reapplies active price filter on blur without losing click target, rejects out-of-range inputs, and checks tooltip/warnings", async () => {
    stubNavigation();
    stubFetch({});
    openApp("/Products/ROI", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    expect(rowByAsin("DEMO1001AA").querySelector('[data-edit-expfee="DEMO1001AA"]').getAttribute("title")).toContain(
      "when Amazon's fulfillment fee is unavailable",
    );

    // Reject 1e19 in modal instead of sending null and clearing the saved cost.
    rowByAsin("DEMO1001AA").querySelector('[data-edit-cost="cost"]').click();
    document.querySelector('.modal [name="c"]').value = "1e19";
    document.querySelector(".modal [data-ok]").click();
    expect(document.querySelector(".modal [data-modal-err]").hidden).toBe(false);
    expect(document.querySelector(".modal")).not.toBeNull();
    document.querySelector(".modal [data-close]").click();
    expect(rowByAsin("DEMO1001AA").children[5].textContent).toBe("$8.50");

    // Raise DEMO1001AA price to $28 so price >= $24 shows DEMO1001AA ($28) and DEMO1002BB ($24.99).
    rowByAsin("DEMO1001AA").querySelector('[data-sim-price="DEMO1001AA"]').click();
    const bumpInput = document.querySelector('[data-sim-input="DEMO1001AA"]');
    bumpInput.value = "28";
    bumpInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    grid().querySelector('[data-gfilter="price"]').click();
    const minBox = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    minBox.value = "24";
    minBox.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector(".grid-num-filter-pop [data-gfilter-apply]").click();
    expect(rows()).toHaveLength(2);

    // Edit DEMO1001AA to $20 and simulate clicking DEMO1002BB's Add freight button across mousedown -> focusout -> mouseup -> click.
    rowByAsin("DEMO1001AA").querySelector('[data-sim-price="DEMO1001AA"]').click();
    const input = document.querySelector('[data-sim-input="DEMO1001AA"]');
    input.value = "20";
    const targetBtn = rowByAsin("DEMO1002BB").querySelector('[data-edit-cost="freight"]');
    targetBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: targetBtn }));
    targetBtn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    targetBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Next click target still opened its modal, and DEMO1001AA ($20) was filtered out cleanly.
    expect(document.querySelector(".modal h3").textContent).toContain("DEMO-02-GRY");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].dataset.k).toBe("DEMO1002BB");
    document.querySelector(".modal [data-close]").click();
  });

  it("orders server snapshots by rev, accepts newer overlapping refresh after save, and shows expected-fee warnings", async () => {
    const initialRow = {
      asin: "B0GWFSPMYQ", sku: "SLX-HGS-01-New", parent: "", title: "Weighted Jump Rope",
      image: null, price: 30, cost: 4, freight: 1,
      expFee: null, fee: 5, referral: 4.5, feesPrice: 20, referralRate: 0.15, otherFees: 0,
      payout: 20.5, profit: 15.5, roi: 310, margin: 51.67, breakEvenPrice: 10.59, daysToDouble: null,
    };
    const refreshQueue = [];
    stubNavigation();
    stubFetch({
      "GET /api/products": () => ({ products: [initialRow], rev: 1, hasSpCredentials: true }),
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        if (body.action === "refresh") {
          return new Promise(resolve => { refreshQueue.push(resolve); });
        }
        if (body.action === "save") {
          return {
            ok: true,
            rev: body.freightCost === 2 ? 2 : 3,
            products: [{ ...initialRow, freight: body.freightCost }],
          };
        }
        if (body.action === "updateExpectedFees") {
          return {
            ok: true,
            rev: 5,
            updatedCount: 1,
            complete: true,
            errors: ["B0FAIL: HTTP 404"],
            products: [{ ...initialRow, freight: 3, fee: 7, expFee: 7 }],
          };
        }
        return { status: 400, json: { error: "Unexpected action" } };
      },
    });

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Simulating price = feesPrice (20) must use 3.00 referral (20 * 0.15), not 4.50 from price = 30.
    rowByAsin("B0GWFSPMYQ").querySelector('[data-sim-price="B0GWFSPMYQ"]').click();
    const simInput = document.querySelector('[data-sim-input="B0GWFSPMYQ"]');
    simInput.value = "20";
    simInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(rowByAsin("B0GWFSPMYQ").children[9].textContent).toBe("$3.00");
    expect(rowByAsin("B0GWFSPMYQ").children[10].textContent).toBe("$12.00");
    expect(rowByAsin("B0GWFSPMYQ").children[11].textContent).toBe("$7.00");
    expect(rowByAsin("B0GWFSPMYQ").children[12].textContent).toBe("140.00%");
    expect(rowByAsin("B0GWFSPMYQ").children[13].textContent).toBe("35.00%");

    // 1. Stale refresh (rev 1) arrives after save (rev 2) and must NOT replace freight=2.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(refreshQueue).toHaveLength(1));

    rowByAsin("B0GWFSPMYQ").querySelector('[data-edit-cost="freight"]').click();
    document.querySelector('.modal [name="c"]').value = "2.00";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[6].textContent).toBe("$2.00"));

    refreshQueue.shift()({ ok: true, rev: 1, refreshed: 1, complete: true, errors: [], products: [initialRow] });
    await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));
    expect(rowByAsin("B0GWFSPMYQ").children[6].textContent).toBe("$2.00");
    expect(rowByAsin("B0GWFSPMYQ").children[4].textContent).toBe("$20.00");

    // 2. Refresh started before save (rev 3) commits new fee AFTER save and returns rev 4 (>= 3): MUST apply both!
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(refreshQueue).toHaveLength(1));

    rowByAsin("B0GWFSPMYQ").querySelector('[data-edit-cost="freight"]').click();
    document.querySelector('.modal [name="c"]').value = "3.00";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[6].textContent).toBe("$3.00"));

    refreshQueue.shift()({ ok: true, rev: 4, refreshed: 1, complete: true, errors: [], products: [{ ...initialRow, freight: 3, fee: 7 }] });
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[8].textContent).toBe("$7.00"));
    expect(rowByAsin("B0GWFSPMYQ").children[6].textContent).toBe("$3.00");

    // 3. Expected-fee warnings appear in toast even when complete: true.
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(rowByAsin("B0GWFSPMYQ").children[7].textContent).toBe("$7.00"));
    expect(document.querySelector("#toast").textContent).toContain("1 warnings");
  });

  it("keeps same-row action buttons mounted across price blur, rejects badInput numbers, and matches server cent rounding", async () => {
    let rowState = {
      asin: "B0ROUND001", sku: "SLX-RND", parent: "", title: "Rounding Test",
      image: null, price: 1.004, cost: 0.4, freight: null,
      expFee: null, fee: 0.2, referral: 0.15, feesPrice: 1, referralRate: 0.15, otherFees: 0,
      payout: 0.65, profit: 0.25, roi: 62.5, margin: 25, breakEvenPrice: 0.71, daysToDouble: null,
    };
    stubNavigation();
    stubFetch({
      "GET /api/products": () => ({ rev: 1, hasSpCredentials: true, products: [rowState] }),
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        rowState = { ...rowState, cost: body.productionCost ?? rowState.cost };
        return { ok: true, rev: 2, products: [rowState] };
      },
    });

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Displays rounded price ($1.00) and computes margin from the displayed rounded price (25.00%).
    const r0 = rowByAsin("B0ROUND001");
    expect(r0.children[4].textContent).toBe("$1.00");
    expect(r0.children[13].textContent).toBe("25.00%");

    // Clicking another cell on the SAME row while editing selling price must keep that button mounted on blur.
    r0.querySelector('[data-sim-price="B0ROUND001"]').click();
    const sim = document.querySelector('[data-sim-input="B0ROUND001"]');
    sim.value = "2.00";
    const sameRowCostBtn = r0.querySelector('[data-edit-cost="cost"]');
    const sameRowEditBtn = r0.querySelector('[data-edit-product="B0ROUND001"]');
    sim.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: sameRowCostBtn }));
    expect(sameRowCostBtn.isConnected).toBe(true);
    expect(sameRowEditBtn.isConnected).toBe(true);
    expect(r0.children[4].textContent).toBe("$2.00");

    // Same-row cost button remains clickable immediately after blur and rejects badInput (e.g. "1e") instead of clearing cost.
    sameRowCostBtn.click();
    const costInput = document.querySelector('.modal [name="c"]');
    expect(costInput).not.toBeNull();
    Object.defineProperty(costInput, "validity", { value: { badInput: true }, configurable: true });
    costInput.value = "";
    document.querySelector(".modal [data-ok]").click();
    expect(document.querySelector(".modal [data-modal-err]").hidden).toBe(false);
    expect(document.querySelector(".modal [data-modal-err]").textContent).toContain("valid number");
    document.querySelector(".modal [data-close]").click();
    expect(r0.children[5].textContent).toBe("$0.40");

    // Client-side margin tie-rounding (0.57 / 8.00 = 7.125% -> 7.13%) matches server pctFromCents logic.
    r0.querySelector('[data-sim-price="B0ROUND001"]').click();
    const simTie = document.querySelector('[data-sim-input="B0ROUND001"]');
    simTie.value = "8.00";
    simTie.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    rowByAsin("B0ROUND001").querySelector('[data-edit-cost="cost"]').click();
    document.querySelector('.modal [name="c"]').value = "6.03";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(rowByAsin("B0ROUND001").children[5].textContent).toBe("$6.03"));
    expect(rowByAsin("B0ROUND001").children[11].textContent).toBe("$0.57");
    expect(rowByAsin("B0ROUND001").children[13].textContent).toBe("7.13%");
  });

  it("submits only changed Edit Product fields and keeps a clicked second row's price editor open across filtered blur", async () => {
    let posts = [];
    let state = [
      {
        asin: "B0EDT00001", sku: "SLX-1", parent: "", title: "Row One",
        image: null, price: 28, cost: 4, freight: 2,
        expFee: 5, fee: null, referral: 4.2, feesPrice: 28, referralRate: 0.15, otherFees: 0,
        payout: 18.8, profit: 12.8, roi: 213.33, margin: 45.71, breakEvenPrice: 12.94, daysToDouble: null,
      },
      {
        asin: "B0EDT00002", sku: "SLX-2", parent: "", title: "Row Two",
        image: null, price: 25, cost: 3, freight: 1,
        expFee: 4, fee: null, referral: 3.75, feesPrice: 25, referralRate: 0.15, otherFees: 0,
        payout: 17.25, profit: 13.25, roi: 331.25, margin: 53, breakEvenPrice: 9.41, daysToDouble: null,
      },
    ];
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0EDT00001")) {
        const cur = state.find(r => r.asin === "B0EDT00001");
        return new Response(JSON.stringify({
          product: {
            asin: "B0EDT00001",
            title: cur.title,
            preferredSku: cur.sku,
            preferredSkuSetting: "",
            skus: [cur.sku],
            productionCost: cur.cost,
            freightCost: cur.freight,
            stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            hidden: false,
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        return new Response(JSON.stringify({ rev: 1, hasSpCredentials: true, products: state }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = JSON.parse(init.body);
      posts.push(body);
      state = state.map(r => (r.asin === body.asin ? {
        ...r,
        ...("productionCost" in body ? { cost: body.productionCost } : {}),
        ...("freightCost" in body ? { freight: body.freightCost } : {}),
        ...("expectedFee" in body ? { expFee: body.expectedFee } : {}),
      } : r));
      return new Response(JSON.stringify({ ok: true, rev: 1 + posts.length, products: state }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    // Edit product via unified modal sends only changed fields; clearing expFee inline uses action: "save".
    rowByAsin("B0EDT00001").querySelector('[data-edit-product="B0EDT00001"]').click();
    const roiModal = document.querySelector(".prod-edit-modal");
    expect(roiModal).not.toBeNull();
    await vi.waitFor(() => {
      roiModal.querySelector('[name="productionCost"]').value = "5.50";
      roiModal.querySelector('[name="stockProduction"]').value = "8";
    });
    roiModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    rowByAsin("B0EDT00001").querySelector('[data-edit-expfee="B0EDT00001"]').click();
    document.querySelector('.modal [name="expFee"]').value = "";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull());
    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual({ action: "update", asin: "B0EDT00001", productionCost: 5.5, stocks: { production: 8 } });
    expect("freightCost" in posts[0]).toBe(false);
    expect(posts[1]).toEqual({ action: "save", asin: "B0EDT00001", expectedFee: null });

    // Filter price >= 24, lower Row One below 24 while clicking Row Two's Selling price: Row One leaves, Row Two input stays open & focused.
    grid().querySelector('[data-gfilter="price"]').click();
    const minBox = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    minBox.value = "24";
    minBox.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector(".grid-num-filter-pop [data-gfilter-apply]").click();
    expect(rows()).toHaveLength(2);

    rowByAsin("B0EDT00001").querySelector('[data-sim-price="B0EDT00001"]').click();
    const simOne = document.querySelector('[data-sim-input="B0EDT00001"]');
    simOne.value = "20";
    const rowTwoPriceBtn = rowByAsin("B0EDT00002").querySelector('[data-sim-price="B0EDT00002"]');
    rowTwoPriceBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    simOne.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: rowTwoPriceBtn }));
    rowTwoPriceBtn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    rowTwoPriceBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(rows()).toHaveLength(1);
    expect(rows()[0].dataset.k).toBe("B0EDT00002");
    const rowTwoInput = document.querySelector('[data-sim-input="B0EDT00002"]');
    expect(rowTwoInput).not.toBeNull();
    expect(document.activeElement).toBe(rowTwoInput);
  });

  it("rejects older asOf on equal rev and preserves active inline simulation draft during live fee updates", async () => {
    let resolveFee;
    let state = [{
      asin: "B0DRAFT001", sku: "SLX-D1", parent: "", title: "Draft Row",
      image: null, price: 20, cost: 4, freight: 1,
      expFee: null, fee: 5, referral: 3, feesPrice: 20, referralRate: 0.15, otherFees: 0,
      payout: 12, profit: 7, roi: 140, margin: 35, breakEvenPrice: 11.76, daysToDouble: null,
    }];
    stubNavigation();
    stubFetch({
      "GET /api/products": () => ({ rev: 5, asOf: "2026-12-11", hasSpCredentials: true, products: state }),
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        if (body.action === "updateExpectedFees") {
          return new Promise(resolve => { resolveFee = resolve; });
        }
        return { rev: 5, asOf: "2026-12-10", products: [{ ...state[0], cost: 99 }] };
      },
    });

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Equal rev (5 === 5) with older asOf ("2026-12-10" < "2026-12-11") must NOT overwrite current costs.
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(typeof resolveFee).toBe("function"));

    // Start typing a simulated price without committing; release fee update with preserveSim: true.
    rowByAsin("B0DRAFT001").querySelector('[data-sim-price="B0DRAFT001"]').click();
    const draftInput = document.querySelector('[data-sim-input="B0DRAFT001"]');
    draftInput.value = "31.5";
    draftInput.focus();

    resolveFee({ ok: true, rev: 5, asOf: "2026-12-10", updatedCount: 0, errors: [], products: [{ ...state[0], cost: 99 }] });
    await vi.waitFor(() => expect(document.querySelector('[data-act="fee"]').disabled).toBe(false));
    expect(rowByAsin("B0DRAFT001").children[5].textContent).toBe("$4.00");
    const keptDraft = document.querySelector('[data-sim-input="B0DRAFT001"]');
    expect(keptDraft).not.toBeNull();
    expect(keptDraft.value).toBe("31.5");
    expect(document.activeElement).toBe(keptDraft);

    // Higher rev (6 > 5) applies even with older asOf and still keeps the active draft mounted.
    let resolveNextFee;
    stubFetch({
      "POST /api/products": () => new Promise(resolve => { resolveNextFee = resolve; }),
    });
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(typeof resolveNextFee).toBe("function"));
    keptDraft.focus();
    resolveNextFee({ ok: true, rev: 6, asOf: "2026-12-10", updatedCount: 1, errors: [], products: [{ ...state[0], expFee: 5 }] });
    await vi.waitFor(() => expect(rowByAsin("B0DRAFT001").children[7].textContent).toBe("$5.00"));
    expect(document.querySelector('[data-sim-input="B0DRAFT001"]')?.value).toBe("31.5");
    document.querySelector('[data-sim-input="B0DRAFT001"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    // Draft survives when an active price filter removes the row mid-edit and restores once cleared.
    let resolveHideNow;
    stubFetch({
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        if (body.action === "save") return { ok: true, reloadRequired: true, rev: 8, asOf: "2026-12-12", products: null };
        return new Promise(resolve => { resolveHideNow = resolve; });
      },
    });
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(typeof resolveHideNow).toBe("function"));
    resolveHideNow({ ok: true, rev: 7, asOf: "2026-12-11", updatedCount: 0, errors: [], products: [{ ...state[0], price: 28, expFee: 5 }] });
    await vi.waitFor(() => expect(rowByAsin("B0DRAFT001").children[4].textContent).toBe("$28.00"));

    grid().querySelector('[data-gfilter="price"]').click();
    const minFilter = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    minFilter.value = "24";
    minFilter.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector(".grid-num-filter-pop [data-gfilter-apply]").click();
    expect(rows()).toHaveLength(1);

    resolveHideNow = null;
    rowByAsin("B0DRAFT001").querySelector('[data-sim-price="B0DRAFT001"]').click();
    const visibleDraft = document.querySelector('[data-sim-input="B0DRAFT001"]');
    visibleDraft.value = "33.75";
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(typeof resolveHideNow).toBe("function"));
    visibleDraft.focus();
    resolveHideNow({ ok: true, rev: 8, asOf: "2026-12-11", updatedCount: 1, errors: [], products: [{ ...state[0], price: 20, expFee: 5 }] });
    await vi.waitFor(() => expect(rows()).toHaveLength(0));

    // Remove the price filter: B0DRAFT001 reappears with the "33.75" draft restored!
    grid().querySelector('[data-gfilter="price"]').click();
    document.querySelector(".grid-num-filter-pop [data-gfilter-remove]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-sim-input="B0DRAFT001"]')?.value).toBe("33.75"));
    document.querySelector('[data-sim-input="B0DRAFT001"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    // Post-commit read error (`reloadRequired: true`) closes Save modal, keeps optimistic local row, and warns clearly.
    rowByAsin("B0DRAFT001").querySelector('[data-edit-cost="cost"]').click();
    document.querySelector('.modal [name="c"]').value = "6.50";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(rowByAsin("B0DRAFT001").children[5].textContent).toBe("$6.50"));
    expect(document.querySelector(".modal")).toBeNull();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Saved, but could not reload all rows"));
  });
  it("puts a reload-required save on the row now in the grid, skips it for an older revision, and escapes SKUs in modal titles", async () => {
    const row = {
      asin: "B0RELOAD01", sku: "<b>SKU&1</b>", parent: "", title: "Reload Row", image: null,
      price: 20, cost: 4, freight: 1, expFee: null, fee: 5, referral: 3, feesPrice: 20, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    let saveReply = null;
    // Ensure product detail endpoint mock is present for modal edit as well.
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0RELOAD01")) {
        return new Response(JSON.stringify({
          product: { asin: "B0RELOAD01", title: "Reload Row", preferredSku: "<b>SKU&1</b>", skus: ["<b>SKU&1</b>"], productionCost: 4, freightCost: 1, hidden: false },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") return new Response(JSON.stringify({ rev: 5, asOf: "2026-12-11", products: [row] }), { status: 200, headers: { "Content-Type": "application/json" } });
      const body = JSON.parse(init.body);
      if (body.action === "save") return await new Promise(resolve => { saveReply = p => resolve(new Response(JSON.stringify(p), { status: 200, headers: { "Content-Type": "application/json" } })); });
      return new Response(JSON.stringify({ ok: true, rev: 6, asOf: "2026-12-11", updatedCount: 1, errors: [], products: [{ ...row, expFee: 5 }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    rowByAsin("B0RELOAD01").querySelector('[data-sim-price="B0RELOAD01"]').click();
    const sim = document.querySelector('[data-sim-input="B0RELOAD01"]');
    sim.value = "30";
    sim.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(rowByAsin("B0RELOAD01").children[4].textContent).toBe("$30.00");

    // The SKU shows as text in the modal title, not as markup.
    rowByAsin("B0RELOAD01").querySelector('[data-edit-cost="cost"]').click();
    const costTitle = document.querySelector(".modal h3");
    expect(costTitle.querySelector("b")).toBeNull();
    expect(costTitle.textContent).toBe("Production cost — <b>SKU&1</b>");

    // An expected-fee update replaces the row objects while the save is in flight.
    document.querySelector('.modal [name="c"]').value = "6.50";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(saveReply).toBeTypeOf("function"));
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(rowByAsin("B0RELOAD01").children[7].textContent).toBe("$5.00"));

    // The reload-required answer lands on the row now shown, keeping its simulated price.
    saveReply({ ok: true, reloadRequired: true, rev: 7, asOf: "2026-12-11", products: null });
    await vi.waitFor(() => expect(rowByAsin("B0RELOAD01").children[5].textContent).toBe("$6.50"));
    expect(rowByAsin("B0RELOAD01").children[4].textContent).toBe("$30.00");
    expect(rowByAsin("B0RELOAD01").children[11].textContent).toBe("$13.00");
    expect(document.querySelector(".modal")).toBeNull();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Saved, but could not reload all rows"));

    // Action button opens the unified Edit product modal cleanly.
    rowByAsin("B0RELOAD01").querySelector('[data-edit-product="B0RELOAD01"]').click();
    const editTitle = document.querySelector(".prod-edit-modal h3");
    expect(editTitle.textContent).toBe("Edit product B0RELOAD01");
    document.querySelector(".prod-edit-modal [data-close]").click();

    // A reload-required answer older than the revision shown doesn't apply what was submitted.
    saveReply = null;
    rowByAsin("B0RELOAD01").querySelector('[data-edit-cost="freight"]').click();
    document.querySelector('.modal [name="c"]').value = "2";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(saveReply).toBeTypeOf("function"));
    saveReply({ ok: true, reloadRequired: true, rev: 6, asOf: "2026-12-11", products: null });
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull());
    expect(rowByAsin("B0RELOAD01").children[6].textContent).toBe("$1.00");
    expect(document.querySelector("#toast").textContent).toContain("Saved on server; kept newer changes.");
  });

  it("reloads the list after a reload-required save, so an expected-fee update still in flight isn't lost", async () => {
    const row = {
      asin: "B0RELOAD02", sku: "SLX-R2", parent: "", title: "Reload Two", image: null,
      price: 20, cost: 4, freight: 1, expFee: null, fee: null, referral: 3, feesPrice: 20, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    let server = { rev: 5, products: [row] };
    let feeReply = null;
    stubNavigation();
    stubFetch({
      "GET /api/products": () => ({ rev: server.rev, asOf: "2026-12-11", products: server.products }),
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        if (body.action === "updateExpectedFees") return new Promise(resolve => { feeReply = resolve; });
        // The fee update committed as rev 6, then the cost save as rev 7, but its list couldn't be read.
        server = { rev: 7, products: [{ ...row, expFee: 6, cost: body.productionCost }] };
        return { ok: true, reloadRequired: true, rev: 7, asOf: "2026-12-11", products: null };
      },
    });
    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(feeReply).toBeTypeOf("function"));
    rowByAsin("B0RELOAD02").querySelector('[data-edit-cost="cost"]').click();
    document.querySelector('.modal [name="c"]').value = "7";
    document.querySelector(".modal [data-ok]").click();

    await vi.waitFor(() => expect(rowByAsin("B0RELOAD02").children[7].textContent).toBe("$6.00"));
    expect(rowByAsin("B0RELOAD02").children[5].textContent).toBe("$7.00");
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Product changes saved."));

    // The fee update's own answer (rev 6) arrives last and changes nothing.
    feeReply({ ok: true, rev: 6, asOf: "2026-12-11", updatedCount: 1, errors: [], products: [{ ...row, expFee: 6 }] });
    await vi.waitFor(() => expect(document.querySelector('[data-act="fee"]').disabled).toBe(false));
    expect(rowByAsin("B0RELOAD02").children[5].textContent).toBe("$7.00");
    expect(rowByAsin("B0RELOAD02").children[7].textContent).toBe("$6.00");

    // If a newer full snapshot overtakes a reload-required save's follow-up GET, don't tell the user to refresh.
    let resolveLateGet = null;
    stubFetch({
      "GET /api/products": () => new Promise(resolve => { resolveLateGet = resolve; }),
      "POST /api/products": init => {
        const body = JSON.parse(init.body);
        if (body.action === "updateExpectedFees") return { ok: true, rev: 9, asOf: "2026-12-11", updatedCount: 1, errors: [], products: [{ ...row, cost: 8, expFee: 6.25 }] };
        return { ok: true, reloadRequired: true, rev: 8, asOf: "2026-12-11", products: null };
      },
    });
    rowByAsin("B0RELOAD02").querySelector('[data-edit-cost="cost"]').click();
    document.querySelector('.modal [name="c"]').value = "8";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(resolveLateGet).toBeTypeOf("function"));
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(rowByAsin("B0RELOAD02").children[7].textContent).toBe("$6.25"));
    resolveLateGet({ rev: 8, asOf: "2026-12-11", products: [{ ...row, cost: 8, expFee: 6 }] });
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Saved on server; kept newer changes."));
    expect(rowByAsin("B0RELOAD02").children[7].textContent).toBe("$6.25");
  });

  it("works the referral at a simulated price out in cents, as the server does", async () => {
    stubNavigation();
    stubFetch({
      "GET /api/products": () => ({
        rev: 1, asOf: "2026-12-11",
        products: [
          { asin: "B0CENTS001", sku: "C-1", parent: "", title: "Cents", image: null, price: 20, cost: 1, freight: null, expFee: null, fee: 1, referral: 3, feesPrice: 20, referralRate: 0.15, otherFees: 0, daysToDouble: null },
          { asin: "B0CENTS002", sku: "C-2", parent: "", title: "Rate Only", image: null, price: 20, cost: 1, freight: null, expFee: null, fee: 1, referral: null, feesPrice: null, referralRate: 0.15, otherFees: 0, daysToDouble: null },
          { asin: "B0CENTS003", sku: "C-3", parent: "", title: "BreakEven", image: null, price: 3, cost: 1, freight: null, expFee: null, fee: 0.43, referral: 1, feesPrice: 3, referralRate: 1 / 3, otherFees: 0, daysToDouble: null },
          { asin: "B0NOOTH001", sku: "C-4", parent: "", title: "UnknownOther", image: null, price: 20, cost: 4, freight: null, expFee: null, fee: 5, referral: 3, feesPrice: 20, referralRate: 0.15, otherFees: null, daysToDouble: 60 },
        ],
      }),
    });
    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(4));
    expect(rowByAsin("B0CENTS003").children[14].textContent).toBe("$2.15");
    for (const colIdx of [10, 11, 12, 13, 14, 15]) expect(rowByAsin("B0NOOTH001").children[colIdx].textContent).toBe("");
    rowByAsin("B0NOOTH001").querySelector('[data-sim-price="B0NOOTH001"]').click();
    const simNoOther = document.querySelector('[data-sim-input="B0NOOTH001"]');
    simNoOther.value = "25.00";
    simNoOther.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    for (const colIdx of [10, 11, 12, 13, 14, 15]) expect(rowByAsin("B0NOOTH001").children[colIdx].textContent).toBe("");
    for (const asin of ["B0CENTS001", "B0CENTS002"]) {
      rowByAsin(asin).querySelector(`[data-sim-price="${asin}"]`).click();
      const sim = document.querySelector(`[data-sim-input="${asin}"]`);
      sim.value = "4.10";
      sim.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      expect(rowByAsin(asin).children[9].textContent).toBe("$0.62");
      expect(rowByAsin(asin).children[10].textContent).toBe("$2.48");
    }
  });

  it("hydrates unified modal fields and drops a hidden product even if an earlier refresh finishes afterwards", async () => {
    const row = {
      asin: "B0ROIHID01", sku: "SKU-H", parent: "", title: "Hide From ROI", image: null,
      price: 25, cost: 5, freight: 1, expFee: null, fee: 6, referral: 3.75, feesPrice: 25, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    let resolveRefresh;
    const posts = [];
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0ROIHID01")) {
        return new Response(JSON.stringify({
          product: {
            asin: "B0ROIHID01",
            title: "Hide From ROI",
            preferredSku: "SKU-H",
            preferredSkuSetting: "",
            skus: ["SKU-H"],
            productionCost: 5,
            freightCost: 1,
            productionLeadTime: 18,
            freightLeadTime: 10,
            stocks: { production: 12, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            carton: { length: 16, width: 10, height: 8, weight: 20, unitsPerCarton: 12 },
            packageDimensions: null,
            unitWeight: null,
            hidden: false,
            settingsVersion: "4:2026-12-10",
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        return new Response(JSON.stringify({ rev: 5, asOf: "2026-12-11", products: [row] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = JSON.parse(init.body);
      posts.push(body);
      if (body.action === "refresh") {
        return await new Promise(resolve => { resolveRefresh = () => resolve(new Response(JSON.stringify({ ok: true, rev: 6, asOf: "2026-12-11", refreshed: 1, products: [row] }), { status: 200, headers: { "Content-Type": "application/json" } })); });
      }
      return new Response(JSON.stringify({ saved: true, products: [], product: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Start refresh before hiding the listing through the unified modal.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(typeof resolveRefresh).toBe("function"));

    rowByAsin("B0ROIHID01").querySelector('[data-edit-product="B0ROIHID01"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal.querySelector('[name="productionTime"]').value).toBe("18"));
    expect(modal.querySelector('[name="stockProduction"]').value).toBe("12");
    expect(modal.querySelector('[name="unitsPerCarton"]').value).toBe("12");
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    expect(posts.at(-1)).toEqual({ action: "update", asin: "B0ROIHID01", expectedVersion: "4:2026-12-10", hidden: true });

    // Stale refresh resolving after hiding must not re-add the hidden row.
    resolveRefresh();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toContain("Refreshed"));
    expect(rows()).toHaveLength(0);
  });

  it("matches sample ROI fees by ASIN after hide and preserves dirty costs, dated null freight, and overlapping fee-update hides", async () => {
    stubNavigation();
    stubFetch({});

    // Sample mode: hiding DEMO1002BB leaves DEMO1003CC at index 1 with its own blank fee instead of P[1]'s $8.27.
    openApp("/Products/ROI", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    rowByAsin("DEMO1002BB").querySelector('[data-edit-product="DEMO1002BB"]').click();
    const sampleModal = document.querySelector(".prod-edit-modal");
    sampleModal.querySelector('[name="hidden"]').checked = true;
    sampleModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(rowByAsin("DEMO1003CC").children[8].textContent).toBe("");

    // Real mode: dirty cost edited back to 10 before load resolves, dated row with null freight, and fee update overlapping hide.
    const rowDated = {
      asin: "B0ROIDRT01", sku: "SKU-D", parent: "", title: "Dated ROI Item", image: null,
      price: 25, cost: 10, freight: 2, costStartDate: "", expFee: null, fee: 6, referral: 3.75, feesPrice: 25, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    const rowHide = {
      asin: "B0ROIHIJ01", sku: "SKU-H", parent: "", title: "Hide Overlap Item", image: null,
      price: 25, cost: 4, freight: 1, expFee: null, fee: 6, referral: 3.75, feesPrice: 25, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    let resolveDetail;
    let resolveHide;
    let resolveFee;
    const posts = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0ROIDRT01")) {
        return await new Promise(resolve => {
          resolveDetail = () => resolve(new Response(JSON.stringify({
            product: {
              asin: "B0ROIDRT01",
              title: "Dated ROI Item",
              preferredSku: "SKU-D",
              preferredSkuSetting: "",
              skus: ["SKU-D"],
              productionCost: 20,
              freightCost: 2,
              customProductionCost: 5,
              customFreightCost: null,
              landingCosts: [{ startDate: "2026-12-01", endDate: "", productionCost: 5, freightCost: null }],
              hidden: false,
              settingsVersion: "7:2026-12-10",
            },
          }), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      }
      if (m === "GET" && String(url).includes("asin=B0ROIHIJ01")) {
        return new Response(JSON.stringify({
          product: { asin: "B0ROIHIJ01", title: "Hide Overlap Item", preferredSku: "SKU-H", skus: ["SKU-H"], hidden: false, settingsVersion: "2:2026-12-10" },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        return new Response(JSON.stringify({ rev: 1, asOf: "2026-12-11", products: [rowDated, rowHide] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = JSON.parse(init.body);
      posts.push(body);
      if (body.action === "updateExpectedFees") {
        return await new Promise(resolve => {
          resolveFee = () => resolve(new Response(JSON.stringify({ ok: true, rev: 2, asOf: "2026-12-11", updatedCount: 1, products: [rowHide] }), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      }
      if (body.hidden) {
        return await new Promise(resolve => {
          resolveHide = () => resolve(new Response(JSON.stringify({ saved: true, products: [], product: null }), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      }
      return new Response(JSON.stringify({
        saved: true,
        product: {
          asin: "B0ROIDRT01",
          preferredSku: "SKU-D",
          productionCost: 10,
          freightCost: 2,
          customProductionCost: 5,
          customFreightCost: null,
          landingCosts: [{ startDate: "2026-12-01", endDate: "", productionCost: 5, freightCost: null }],
          hidden: false,
          settingsVersion: "8:2026-12-11",
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    // Dirty productionCost typed back to "10.00" before detail GET returns server value 20 must still send 10,
    // and saving with an active dated landing cost (prod 5, freight null) must keep ROI freight blank instead of leaking default $2.00.
    rowByAsin("B0ROIDRT01").querySelector('[data-edit-product="B0ROIDRT01"]').click();
    const costModal = document.querySelector(".prod-edit-modal");
    const prodCostIn = costModal.querySelector('[name="productionCost"]');
    prodCostIn.value = "12.00";
    prodCostIn.dispatchEvent(new Event("input", { bubbles: true }));
    prodCostIn.value = "10.00";
    prodCostIn.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(typeof resolveDetail).toBe("function"));
    resolveDetail();
    await Promise.resolve();
    await Promise.resolve();
    expect(prodCostIn.value).toBe("10.00");
    costModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(posts[0]).toEqual({ action: "update", asin: "B0ROIDRT01", expectedVersion: "7:2026-12-10", productionCost: 10 });
    expect(rowByAsin("B0ROIDRT01").children[5].textContent).toBe("$5.00");
    expect(rowByAsin("B0ROIDRT01").children[6].textContent).toBe("Add cost");

    // Overlapping fee update started while hide is pending cannot re-add the hidden row after hide finishes.
    rowByAsin("B0ROIHIJ01").querySelector('[data-edit-product="B0ROIHIJ01"]').click();
    const hideModal = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(hideModal.querySelector("[data-prod-edit-form]")).not.toBeNull());
    hideModal.querySelector('[name="hidden"]').checked = true;
    hideModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(typeof resolveHide).toBe("function"));

    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(typeof resolveFee).toBe("function"));

    resolveHide();
    await vi.waitFor(() => expect(rowByAsin("B0ROIHIJ01")).toBeUndefined());
    resolveFee();
    await vi.waitFor(() => expect(document.querySelector('[data-act="fee"]').disabled).toBe(false));
    expect(rowByAsin("B0ROIHIJ01")).toBeUndefined();
  });

  it("prevents an older Refresh or Update Expected Fees snapshot from reverting costs saved via the ROI modal", async () => {
    const rowA = {
      asin: "B0ROICST01", sku: "SKU-C1", parent: "", title: "Cost Concurrent Item", image: null,
      price: 25, cost: 4, freight: 1, costStartDate: "", expFee: null, fee: 6, referral: 3.75, feesPrice: 25, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    const rowB = {
      asin: "B0ROICST02", sku: "SKU-C2", parent: "", title: "Other ROI Item", image: null,
      price: 25, cost: 3, freight: 1, costStartDate: "", expFee: null, fee: 6, referral: 3.75, feesPrice: 25, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    let serverRev = 1;
    let serverRows = [{ ...rowA }, { ...rowB }];
    const bulkQueue = [];
    const reconcileQueue = [];
    const updateQueue = [];
    let deferUpdate = false;
    let deferReconcile = false;
    let returnRev = true;
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0ROICST01")) {
        const cur = serverRows.find(r => r.asin === "B0ROICST01");
        return new Response(JSON.stringify({
          product: {
            asin: "B0ROICST01", title: "Cost Concurrent Item", preferredSku: "SKU-C1", skus: ["SKU-C1"],
            productionCost: cur.cost, freightCost: cur.freight, hidden: false, settingsVersion: `${serverRev}:2026-12-10`,
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        if (deferReconcile) {
          return await new Promise(resolve => {
            reconcileQueue.push(() => resolve(new Response(JSON.stringify({ rev: serverRev, asOf: "2026-12-11", products: serverRows }), { status: 200, headers: { "Content-Type": "application/json" } })));
          });
        }
        return new Response(JSON.stringify({ rev: serverRev, asOf: "2026-12-11", products: serverRows }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = JSON.parse(init.body);
      if (body.action === "refresh" || body.action === "updateExpectedFees") {
        return await new Promise(resolve => {
          bulkQueue.push(payload => resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })));
        });
      }
      if (deferUpdate) {
        return await new Promise(resolve => {
          updateQueue.push(payload => resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })));
        });
      }
      if (returnRev) {
        serverRev += 1;
        serverRows = serverRows.map(r => (r.asin === body.asin ? { ...r, cost: body.productionCost ?? r.cost, freight: body.freightCost ?? r.freight } : r));
      }
      return new Response(JSON.stringify({
        saved: true,
        ...(returnRev ? { rev: serverRev } : {}),
        product: {
          asin: "B0ROICST01",
          preferredSku: "SKU-C1",
          productionCost: body.productionCost ?? serverRows[0].cost,
          freightCost: body.freightCost ?? serverRows[0].freight,
          landingCosts: [],
          hidden: false,
          settingsVersion: `${serverRev}:2026-12-11`,
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    // Case 1: Refresh starts before modal save commits (older rev 1), save gets bumped rev 2, stale Refresh must not overwrite $12.00.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(bulkQueue).toHaveLength(1));

    rowByAsin("B0ROICST01").querySelector('[data-edit-product="B0ROICST01"]').click();
    const modal1 = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal1.querySelector('[name="productionCost"]').value).toBe("4.00"));
    modal1.querySelector('[name="productionCost"]').value = "12.00";
    modal1.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$12.00");

    bulkQueue.shift()({ ok: true, rev: 1, refreshed: 1, complete: true, errors: [], asOf: "2026-12-11", products: [rowA, rowB] });
    await vi.waitFor(() => expect(document.querySelector('[data-act="refresh"]').disabled).toBe(false));
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$12.00");

    // Case 2: Update Expected Fees starts before a rev-less modal update (cost 14, freight 3); fee update returns higher rev with expFee 6.50
    // and stale cost 4 -> must apply new expFee 6.50 while keeping modal's newer $14.00 / $3.00 costs until a post-save refresh.
    returnRev = false;
    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(bulkQueue).toHaveLength(1));

    rowByAsin("B0ROICST01").querySelector('[data-edit-product="B0ROICST01"]').click();
    const modal2 = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal2.querySelector('[name="productionCost"]').value).toBe("12.00"));
    modal2.querySelector('[name="productionCost"]').value = "14.00";
    modal2.querySelector('[name="freightCost"]').value = "3.00";
    modal2.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$14.00");
    expect(rowByAsin("B0ROICST01").children[6].textContent).toBe("$3.00");

    bulkQueue.shift()({ ok: true, rev: 10, updatedCount: 1, complete: true, errors: [], asOf: "2026-12-11", products: [{ ...rowA, expFee: 6.5 }, { ...rowB, expFee: 7.25 }] });
    await vi.waitFor(() => expect(document.querySelector('[data-act="fee"]').disabled).toBe(false));
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$14.00");
    expect(rowByAsin("B0ROICST01").children[6].textContent).toBe("$3.00");
    expect(rowByAsin("B0ROICST01").children[7].textContent).toBe("$6.50");

    // Case 3: Partial modal save (rev 12) must NOT advance appliedRev past 10 before reconcile GET finishes,
    // so an overlapping fee update at rev 11 updating B0ROICST02's expFee still applies (preserving simulated price).
    returnRev = true;
    serverRev = 10;
    serverRows = [{ ...rowA, cost: 14, freight: 3 }, { ...rowB, expFee: 7.25 }];
    rowByAsin("B0ROICST02").querySelector('[data-sim-price="B0ROICST02"]').click();
    const simB = document.querySelector('[data-sim-input="B0ROICST02"]');
    simB.value = "30.00";
    simB.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    document.querySelector('[data-act="fee"]').click();
    await vi.waitFor(() => expect(bulkQueue).toHaveLength(1));

    deferReconcile = true;
    serverRev = 11;
    rowByAsin("B0ROICST01").querySelector('[data-edit-product="B0ROICST01"]').click();
    const modal3 = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal3.querySelector('[name="productionCost"]').value).toBe("14.00"));
    modal3.querySelector('[name="productionCost"]').value = "16.00";
    modal3.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    await vi.waitFor(() => expect(reconcileQueue).toHaveLength(1));
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$16.00");

    bulkQueue.shift()({
      ok: true,
      rev: 11,
      updatedCount: 1,
      complete: true,
      errors: [],
      asOf: "2026-12-11",
      products: [{ ...rowA, cost: 14, freight: 3 }, { ...rowB, expFee: 8.5 }],
    });
    await vi.waitFor(() => expect(document.querySelector('[data-act="fee"]').disabled).toBe(false));
    expect(rowByAsin("B0ROICST02").children[7].textContent).toBe("$8.50");
    expect(rowByAsin("B0ROICST02").children[4].textContent).toBe("$30.00");
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$16.00");

    serverRows = [{ ...rowA, cost: 16, freight: 3 }, { ...rowB, expFee: 8.5 }];
    reconcileQueue.shift()();
    await Promise.resolve();
    await Promise.resolve();
    expect(rowByAsin("B0ROICST02").children[4].textContent).toBe("$30.00");

    // Case 4: Delayed modal result (rev 11) finishing after a newer Refresh (rev 13, active dated cost $5.00) must not overwrite $5.00.
    deferReconcile = false;
    deferUpdate = true;
    rowByAsin("B0ROICST01").querySelector('[data-edit-product="B0ROICST01"]').click();
    const modal4 = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal4.querySelector('[name="productionCost"]').value).toBe("16.00"));
    modal4.querySelector('[name="productionCost"]').value = "9.00";
    modal4.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(updateQueue).toHaveLength(1));

    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(bulkQueue).toHaveLength(1));
    bulkQueue.shift()({
      ok: true,
      rev: 13,
      refreshed: 1,
      complete: true,
      errors: [],
      asOf: "2026-12-11",
      products: [{ ...rowA, cost: 5, freight: null, costStartDate: "2026-12-01" }, { ...rowB, expFee: 8.5 }],
    });
    await vi.waitFor(() => expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$5.00"));

    updateQueue.shift()({
      saved: true,
      rev: 11,
      product: { asin: "B0ROICST01", productionCost: 9, freightCost: 3, landingCosts: [], hidden: false },
    });
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(rowByAsin("B0ROICST01").children[5].textContent).toBe("$5.00");
    expect(rowByAsin("B0ROICST01").children[6].textContent).toBe("Add cost");
  });

  it("uses active dated landing costs saved on sample Products and keeps them effective after default-cost edits", async () => {
    stubNavigation();
    stubFetch({});
    openApp("/Products", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelector('[data-grid="pd"] tbody tr[data-k="DEMO1001AA"]')).not.toBeNull());

    document.querySelector('[data-gdet="DEMO1001AA"]').click();
    document.querySelector('[data-pd-add-cost="DEMO1001AA"]').click();
    const lcModal = document.querySelector(".pd-edit-modal");
    lcModal.querySelector('[name="startDate"]').value = "2020-01-01";
    lcModal.querySelector('[name="productionCost"]').value = "8.00";
    lcModal.querySelector('[name="freightCost"]').value = "";
    lcModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".pd-edit-modal")).toBeNull());

    history.pushState(null, "", "/Products/ROI");
    const sw = document.querySelector(".data-switch input");
    sw.checked = false;
    sw.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    expect(rowByAsin("DEMO1001AA").children[5].textContent).toBe("$8.00");
    expect(rowByAsin("DEMO1001AA").children[6].textContent).toBe("Add cost");

    // Sample Edit Product modal initializes with sample defaults ("8.50") instead of blank and keeps active dated $8.00 effective after saving default $5.00.
    rowByAsin("DEMO1001AA").querySelector('[data-edit-product="DEMO1001AA"]').click();
    const roiModal = document.querySelector(".prod-edit-modal");
    expect(roiModal.querySelector('[name="productionCost"]').value).toBe("8.50");
    roiModal.querySelector('[name="productionCost"]').value = "5.00";
    roiModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(rowByAsin("DEMO1001AA").children[5].textContent).toBe("$8.00");
    expect(rowByAsin("DEMO1001AA").children[6].textContent).toBe("Add cost");

    // Quick-editing the ROI cost cell on sample persists to the displayed dated record across route reloads.
    rowByAsin("DEMO1001AA").querySelector('[data-edit-cost="cost"]').click();
    document.querySelector('.modal [name="c"]').value = "12.00";
    document.querySelector(".modal [data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull());
    expect(rowByAsin("DEMO1001AA").children[5].textContent).toBe("$12.00");

    history.pushState(null, "", "/Products/Package");
    sw.checked = false;
    sw.dispatchEvent(new Event("change"));
    history.pushState(null, "", "/Products/ROI");
    sw.checked = false;
    sw.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    expect(rowByAsin("DEMO1001AA").children[5].textContent).toBe("$12.00");
  });

  it("keeps active dated ROI costs when modal save returns refreshFailed and reconcile GET fails", async () => {
    const datedRow = {
      asin: "B0DATED001", sku: "SKU-DT", parent: "", title: "Dated Active Row", image: null,
      price: 30, cost: 8, freight: null, costStartDate: "2026-12-01", expFee: null, fee: 6, referral: 4.5, feesPrice: 30, referralRate: 0.15, otherFees: 0, daysToDouble: null,
    };
    let getCount = 0;
    let rejectReconcile = null;
    let reconcileDone = false;
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0DATED001")) {
        return new Response(JSON.stringify({
          product: {
            asin: "B0DATED001", title: "Dated Active Row", preferredSku: "SKU-DT", skus: ["SKU-DT"],
            productionCost: 4, freightCost: null, customProductionCost: 8, customFreightCost: null,
            landingCosts: [{ startDate: "2026-12-01", endDate: "", productionCost: 8, freightCost: null }],
            hidden: false, settingsVersion: "1:2026-12-10",
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        getCount += 1;
        if (getCount === 1) {
          return new Response(JSON.stringify({ rev: 10, asOf: "2026-12-11", products: [datedRow] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return await new Promise(resolve => {
          rejectReconcile = () => {
            resolve(new Response(JSON.stringify({ error: "reconcile failed" }), { status: 500, headers: { "Content-Type": "application/json" } }));
            queueMicrotask(() => queueMicrotask(() => { reconcileDone = true; }));
          };
        });
      }
      return new Response(JSON.stringify({ saved: true, rev: 11, refreshFailed: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/ROI", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    rowByAsin("B0DATED001").querySelector('[data-edit-product="B0DATED001"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal.querySelector('[name="productionCost"]').value).toBe("4.00"));
    modal.querySelector('[name="productionCost"]').value = "5.00";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(typeof rejectReconcile).toBe("function"));
    rejectReconcile();
    await vi.waitFor(() => expect(reconcileDone).toBe(true));

    expect(rowByAsin("B0DATED001").children[5].textContent).toBe("$8.00");
    expect(rowByAsin("B0DATED001").children[6].textContent).toBe("Add cost");
  });

  it("enforces the 3650-day lead time max in the shared modal and persists sample Days to double and bulk expected fees across reloads", async () => {
    stubNavigation();
    stubFetch({});
    openApp("/Products/ROI", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    rowByAsin("DEMO1001AA").querySelector('[data-edit-product="DEMO1001AA"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="productionTime"]').value = "3651";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("3650"));

    modal.querySelector('[name="productionTime"]').value = "20";
    modal.querySelector('[name="freightTime"]').value = "15";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    // ROI is 52.59%, total lead time = 35d -> Math.round(35 * 100 / 52.59) = 67.
    expect(rowByAsin("DEMO1001AA").children[15].textContent).toBe("67");

    document.querySelector('[data-act="fee"]').click();
    expect(rowByAsin("DEMO1001AA").children[7].textContent).toBe("$8.27");

    const sw = document.querySelector(".data-switch input");
    history.pushState(null, "", "/Products/Package");
    sw.checked = false;
    sw.dispatchEvent(new Event("change"));
    history.pushState(null, "", "/Products/ROI");
    sw.checked = false;
    sw.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    expect(rowByAsin("DEMO1001AA").children[7].textContent).toBe("$8.27");
    expect(rowByAsin("DEMO1001AA").children[15].textContent).toBe("67");
  });
});
