// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const rows = () => [...document.querySelectorAll('[data-grid="pkg"] > tbody > tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="pkg"] > thead tr:last-child th')];
const labels = () => headers().map(th => th.firstChild.textContent.replace(/\s+/g, " ").trim());

describe("/Products/Package", () => {
  it("renders sample data reusing SP.grid with grouped headers, filters, search, carton modal, and CSV download", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    openApp("/Products/Package", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelector("#page-title-text").textContent).toBe("Package & carton");
    expect([...document.querySelectorAll(".actions .act")].map(b => b.textContent.trim())).toEqual([
      "Refresh products",
      "Download as CSV",
    ]);

    const groupHeads = [...document.querySelectorAll('[data-grid="pkg"] thead tr.ghead th')];
    expect(groupHeads.map(th => [th.textContent.trim(), th.colSpan])).toEqual([
      ["", 3],
      ["Package", 4],
      ["Carton", 5],
      ["", 1],
    ]);
    expect(document.querySelector('[data-grid="pkg"] thead tr.ghead th .pkg-info')).not.toBeNull();
    expect(labels()).toEqual([
      "Product", "Parent", "ASIN",
      "Length", "Width", "Height", "Weight",
      "Length", "Width", "Height", "Weight", "Units per",
      "Action",
    ]);

    // Only Parent and ASIN have column filter funnels; numeric Package/Carton columns do not.
    expect(document.querySelector('[data-gfilter="parent"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="asin"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="l"]')).toBeNull();
    expect(document.querySelector('[data-gfilter="cl"]')).toBeNull();
    expect(document.querySelector('[data-gcols="pkg"]')).toBeNull();
    expect(document.querySelector('[data-gfoot="pkg"]').textContent).toBe("Items 1 to 3 of 3");

    expect(rows()[0].textContent).toContain("DEMO1001AA");
    expect(rows()[0].textContent).toContain("2.874");
    expect(rows()[0].textContent).toContain("...");

    // Instant search matches SKU/title via r.p without matching internal URL strings.
    const search = document.querySelector('[data-gsearch="pkg"]');
    search.value = "DEMO-02-GRY";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].dataset.k).toBe("DEMO1002BB");

    // Edit carton modal validates and updates the row in memory.
    document.querySelector('[data-pkg-edit="DEMO1002BB"]').click();
    const modal = document.querySelector(".modal");
    expect(modal.textContent).toContain("Edit carton — DEMO1002BB");
    expect(modal.textContent).toContain("2.835 × 8.07 × 17.795 in");

    modal.querySelector('[name="units"]').value = "0";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-pkg-error]").textContent).toContain("whole number");
    expect(document.querySelector(".modal")).not.toBeNull();

    modal.querySelector('[name="cl"]').value = "18";
    modal.querySelector('[name="cw"]').value = "12";
    modal.querySelector('[name="ch"]').value = "10";
    modal.querySelector('[name="cwt"]').value = "24.5";
    modal.querySelector('[name="units"]').value = "10";
    modal.querySelector("[data-ok]").click();
    expect(document.querySelector(".modal")).toBeNull();
    expect(rows()[0].textContent).toContain("24.5");
    expect(rows()[0].textContent).toContain("10");

    // CSV download exports filtered rows instead of fallback export.csv.
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let blob = null;
    let downloadName = "";
    URL.createObjectURL = vi.fn(b => { blob = b; return "blob:pkg"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { downloadName = this.download; });
    try {
      document.querySelector('[data-act="pkgcsv"]').click();
      expect(downloadName).toBe("package-and-carton.csv");
      const text = await new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsText(blob);
      });
      expect(text).toContain("Package Length (inch)");
      expect(text).toContain("Units per carton");
      expect(text).toContain("DEMO1002BB");
      expect(text).not.toContain("DEMO1001AA");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    document.querySelector('[data-act="refresh"]').click();
    expect(document.querySelector("#toast").textContent).toBe("Products refreshed.");
  });

  it("loads live products, renders real images, saves cartons via PUT, and refreshes via POST", async () => {
    const assign = stubNavigation();
    const initial = {
      products: [
        {
          asin: "B0GWFSPMYQ",
          parent: null,
          title: "Black/Pink Rope",
          sku: "SLX-BLK",
          image: "/api/ads/product-image?asin=B0GWFSPMYQ",
          package: { length: 2.874, width: 8.11, height: 17.874, weight: 4.3439 },
          carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        },
        {
          asin: "B0GV9B5Z8H",
          parent: "B0PARENT01",
          title: "Pink/Pink Rope",
          sku: "SLX-PNK",
          image: null,
          package: { length: 2.835, width: 8.071, height: 17.795, weight: 4.4982 },
          carton: { length: 18, width: 12, height: 14, weight: 25, unitsPerCarton: 8 },
        },
      ],
    };
    let rejectSave = true;
    let refreshes = 0;
    const fetch = stubFetch({
      "GET /api/products": initial,
      "PUT /api/products": init => {
        if (rejectSave) return { status: 400, json: { error: "Carton length (inch) must be greater than 0." } };
        const body = JSON.parse(init.body);
        return { asin: body.asin, carton: body.carton, updatedAt: "2026-12-06T00:00:00Z" };
      },
      "POST /api/products": () => ({
        products: [
          {
            ...initial.products[0],
            package: { length: 3, width: 8.2, height: 18, weight: 4.4 },
            carton: { length: 20, width: 14, height: 12, weight: 30, unitsPerCarton: 12 },
          },
          initial.products[1],
        ],
        refreshed: true,
        ...(++refreshes > 1 ? { complete: false, nextAsin: "B0GWFSPMYQ", warning: "Catalog refresh paused before finishing all products. Click Refresh products again to resume." } : {}),
      }),
    });

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(assign).not.toHaveBeenCalled();

    const firstRow = rows().find(r => r.dataset.k === "B0GWFSPMYQ");
    expect(firstRow.querySelector("img.zero-thumb").getAttribute("src")).toBe("/api/ads/product-image?asin=B0GWFSPMYQ");
    expect(rows().find(r => r.dataset.k === "B0GV9B5Z8H").querySelector(".zero-none")).not.toBeNull();

    // Parent column filter shows Unavailable and B0PARENT01.
    document.querySelector('[data-gfilter="parent"]').click();
    const pop = document.querySelector(".grid-filter-pop");
    expect(pop.textContent).toContain("B0PARENT01");
    expect(pop.textContent).toContain("Unavailable");
    document.querySelector('[data-gfilter="parent"]').click();

    // Failed PUT keeps modal open with server error message; retry succeeds and updates row.
    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".modal");
    modal.querySelector('[name="cl"]').value = "20";
    modal.querySelector('[name="units"]').value = "12";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-pkg-error]").textContent).toContain("Carton length (inch)"));
    expect(document.querySelector(".modal")).not.toBeNull();

    rejectSave = false;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull());
    expect(rows().find(r => r.dataset.k === "B0GWFSPMYQ").textContent).toContain("20");
    expect(rows().find(r => r.dataset.k === "B0GWFSPMYQ").textContent).toContain("12");

    // Refresh products posts to /api/products?view=package and re-renders rows.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(rows().find(r => r.dataset.k === "B0GWFSPMYQ").textContent).toContain("30"));
    expect(fetch).toHaveBeenCalledWith("/api/products?view=package", expect.objectContaining({ method: "POST" }));
    // Loading and saving go to the same package view as the refresh.
    expect(fetch).toHaveBeenCalledWith("/api/products?view=package", expect.objectContaining({ method: "GET" }));
    expect(fetch).toHaveBeenCalledWith("/api/products?view=package", expect.objectContaining({ method: "PUT" }));
    expect(fetch.mock.calls.every(([url]) => url === "/api/products?view=package")).toBe(true);

    // A refresh that pauses says so, and the button stays available to resume it.
    const refreshBtn = document.querySelector('[data-act="refresh"]');
    await vi.waitFor(() => expect(refreshBtn.disabled).toBe(false));
    refreshBtn.click();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Catalog refresh paused before finishing all products. Click Refresh products again to resume."));
    await vi.waitFor(() => expect(refreshBtn.disabled).toBe(false));
  });

  it("preserves carton edits saved while a refresh request is in flight", async () => {
    stubNavigation();
    const initial = {
      products: [
        {
          asin: "B0GWFSPMYQ",
          parent: null,
          title: "Black/Pink Rope",
          sku: "SLX-BLK",
          image: "/api/ads/product-image?asin=B0GWFSPMYQ",
          package: { length: 2.874, width: 8.11, height: 17.874, weight: 4.3439 },
          carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        },
      ],
    };
    let resolveRefresh;
    stubFetch({
      "GET /api/products": initial,
      "PUT /api/products": init => {
        const body = JSON.parse(init.body);
        return { asin: body.asin, carton: body.carton, updatedAt: "2026-12-06T00:00:00Z" };
      },
      "POST /api/products": () => new Promise(resolve => { resolveRefresh = resolve; }),
    });

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Start refresh first (stale snapshot before the carton edit), then save carton while refresh is pending.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(typeof resolveRefresh).toBe("function"));

    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".modal");
    modal.querySelector('[name="cl"]').value = "22";
    modal.querySelector('[name="cw"]').value = "14";
    modal.querySelector('[name="ch"]').value = "11";
    modal.querySelector('[name="cwt"]').value = "29";
    modal.querySelector('[name="units"]').value = "14";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull());
    expect(rows()[0].textContent).toContain("29");
    expect(rows()[0].textContent).toContain("14");

    // Resolve the delayed refresh with stale null carton values; newer carton save must remain in the grid.
    resolveRefresh({
      products: [
        {
          ...initial.products[0],
          package: { length: 3.25, width: 8.2, height: 18, weight: 4.5 },
        },
      ],
      refreshed: true,
    });
    await vi.waitFor(() => expect(rows()[0].textContent).toContain("3.25"));
    expect(rows()[0].textContent).toContain("22");
    expect(rows()[0].textContent).toContain("29");
    expect(rows()[0].textContent).toContain("14");
  });

  it("sends one ASIN's carton saves in submission order across closing and reopening the modal, and quotes carriage returns in the CSV", async () => {
    stubNavigation();
    const initial = {
      products: [{
        asin: "B0GWFSPMYQ",
        parent: null,
        title: "Rope\rTwo",
        sku: "SLX-BLK",
        image: null,
        package: { length: 3, width: 8, height: 18, weight: 4 },
        carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
      }],
    };
    const puts = [];
    stubFetch({
      "GET /api/products": initial,
      "PUT /api/products": init => new Promise(resolve => puts.push({ body: JSON.parse(init.body), resolve })),
    });
    const reply = put => put.resolve({ asin: put.body.asin, carton: put.body.carton, updatedAt: "2026-12-06T00:00:00Z" });
    const cartonLength = () => rows()[0].querySelectorAll("td")[7].textContent;

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // A positive length that rounds to 0 at 4 decimals, or overflows, is refused before any request.
    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    let modal = document.querySelector(".modal");
    modal.querySelector('[name="cl"]').value = "0.00001";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-pkg-error]").textContent).toBe("Carton length (inch) must be at least 0.0001.");
    modal.querySelector('[name="cl"]').value = "1e305";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-pkg-error]").textContent).toBe("Carton length (inch) is too large.");
    modal.querySelector('[name="cl"]').value = "20";
    modal.querySelector('[name="units"]').value = "9007199254740993";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-pkg-error]").textContent).toBe("Units per carton must be a whole number of 1 or more.");
    expect(puts).toHaveLength(0);

    // The first save goes out, and the modal is closed while it is in flight.
    modal.querySelector('[name="cl"]').value = "20";
    modal.querySelector('[name="units"]').value = "10";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    modal.querySelector("[data-close]").click();
    expect(document.querySelector(".modal")).toBeNull();

    // Reopened, the form starts from the save in flight, and a second save waits for the first.
    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".modal");
    expect(modal.querySelector('[name="cl"]').value).toBe("20");
    expect(modal.querySelector('[name="units"]').value).toBe("10");
    modal.querySelector('[name="cl"]').value = "25";
    modal.querySelector("[data-ok]").click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(puts).toHaveLength(1);

    // The first commits to the grid before the second is sent; the second then commits its own result.
    reply(puts[0]);
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    expect(cartonLength()).toBe("20");
    expect(document.querySelector(".modal")).not.toBeNull();
    reply(puts[1]);
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull());
    expect(puts.map(p => p.body.carton.length)).toEqual([20, 25]);
    expect(cartonLength()).toBe("25");

    // The CSV has the committed carton, and the title's carriage return stays inside one quoted field.
    let blob = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(b => { blob = b; return "blob:pkg"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector('[data-act="pkgcsv"]').click();
      const text = await blob.text();
      expect(text.split("\n")[1]).toBe(',B0GWFSPMYQ,SLX-BLK,"Rope\rTwo",3,8,18,4,25,,,,10');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("keeps a carton save that finishes while the page's data is loading again", async () => {
    stubNavigation();
    const product = {
      asin: "B0GWFSPMYQ",
      parent: null,
      title: "Black/Pink Rope",
      sku: "SLX-BLK",
      image: null,
      package: { length: 3, width: 8, height: 18, weight: 4 },
      carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    };
    let gets = 0;
    let resolveGet;
    let put;
    stubFetch({
      "GET /api/products": () => (++gets === 1 ? { products: [product] } : new Promise(resolve => { resolveGet = resolve; })),
      "PUT /api/products": init => new Promise(resolve => { put = { body: JSON.parse(init.body), resolve }; }),
    });
    const cartonLength = () => rows()[0].querySelectorAll("td")[7].textContent;

    openApp("/Products/Package", { env: "preview", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".modal");
    modal.querySelector('[name="cl"]').value = "20";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(put).toBeDefined());
    modal.querySelector("[data-close]").click();

    // Turning Real data off and on loads the page again; that GET reads the carton from before the save.
    const realData = document.querySelector(".data-switch input");
    realData.checked = false;
    realData.dispatchEvent(new Event("change"));
    realData.checked = true;
    realData.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(typeof resolveGet).toBe("function"));

    // The save finishes before the page renders the stale answer, and is kept.
    put.resolve({ asin: put.body.asin, carton: put.body.carton, updatedAt: "2026-12-06T00:00:00Z" });
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Carton details saved."));
    resolveGet({ products: [product] });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(cartonLength()).toBe("20");
  });

  it("redirects signed-out users to login when real data is enabled", async () => {
    stubFetch({ "GET /api/products": { status: 401, json: { error: "Sign in required." } } });
    const assign = stubNavigation();
    openApp("/Products/Package", { env: "preview", realData: true });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FProducts%2FPackage"));
  });
});
