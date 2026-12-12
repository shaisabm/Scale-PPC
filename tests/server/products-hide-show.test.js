import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { refreshProducts } from "../../server/ads/products.js";
import { ProductInputError, bulkSetProductHidden, handleProductsRoute, listProducts, refreshProductCatalog, updateProduct } from "../../server/products/details.js";
import { saveProductCarton } from "../../server/products/package.js";
import { cmpTsDesc, resolveSyncedStocks } from "../../server/products/stock-sync.js";
import { createSpClient } from "../../server/spapi/client.js";
import { SALES_TRAFFIC, storeSalesTraffic, syncSellingPartner } from "../../server/spapi/sync.js";

const PROFILE = "111";
const ASIN = "B0GWFSPMYQ";
const memDb = () => migrate(createClient({ url: ":memory:" }));
const productOf = async (db, asin = ASIN) => (await listProducts(db, PROFILE, { today: "2026-12-10" })).products.find(p => p.asin === asin);
const changeLog = async db => (await db.execute({ sql: "SELECT entity_id, field, old_value, new_value FROM mcp_change_log WHERE profile_id = ? ORDER BY id", args: [PROFILE] })).rows
  .map(r => [r.entity_id, r.field, r.old_value == null ? null : JSON.parse(r.old_value), r.new_value == null ? null : JSON.parse(r.new_value)]);
const save = (db, input, at = "2026-12-10T10:00:00Z") => updateProduct(db, PROFILE, { asin: ASIN, ...input }, { today: "2026-12-10", at });

describe("Hide/show settings on the Products API", () => {
  it("lists the hide flag, stock stages, carton and unit package with each product", async () => {
    const db = await memDb();
    await db.batch([
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_updated_at, package, updated_at) VALUES (?, ?, 'SKU-1', 'Ropes', 26.99, 'Active', 't', ?, 't')",
        args: [PROFILE, ASIN, JSON.stringify({
          dimensions: { length: { value: 45.4, unit: "centimeters" }, width: { value: 20.6, unit: "centimeters" }, height: { value: 7.3, unit: "centimeters" } },
          weight: { value: 1.97036, unit: "kilograms" },
        })],
      },
      { sql: "INSERT INTO product_settings (profile_id, asin, hidden, stock_inbound, stock_3pl, updated_at) VALUES (?, ?, 1, 50, 40, 't')", args: [PROFILE, ASIN] },
      { sql: "INSERT INTO product_cartons (profile_id, asin, length_in, width_in, units_per_carton, updated_at) VALUES (?, ?, 20.5, 14.2, 12, 't')", args: [PROFILE, ASIN] },
    ], "write");
    expect(await productOf(db)).toMatchObject({
      hidden: true,
      stocks: { production: 0, inbound: 50, inboundTo3pl: 0, inboundToAwd: 0, tpl: 40, tplToFba: 0 },
      carton: { length: 20.5, width: 14.2, height: null, weight: null, unitsPerCarton: 12 },
      packageDimensions: { length: 17.874, width: 8.11, height: 2.874 },
      unitWeight: 4.3439,
    });
  });

  it("saves the hide flag, partial stock and carton edits, and logs each setting that changed", async () => {
    const db = await memDb();
    await save(db, { hidden: true, productionLeadTime: 14, stocks: { inbound: 50, tpl: "+015" }, carton: { length: 20, unitsPerCarton: 12 } });
    // A later edit names only what changed: the other stock stages and carton fields stay.
    const res = await save(db, { stocks: { tpl: 40 }, carton: { width: "10.5" }, productionCost: 8.5 }, "2026-12-10T10:05:00Z");
    expect(res.product).toMatchObject({
      hidden: true,
      productionLeadTime: 14,
      productionCost: 8.5,
      stocks: { production: 0, inbound: 50, inboundTo3pl: 0, inboundToAwd: 0, tpl: 40, tplToFba: 0 },
      carton: { length: 20, width: 10.5, height: null, weight: null, unitsPerCarton: 12 },
    });
    const zeroStocks = { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 };
    const noCarton = { length: null, width: null, height: null, weight: null, unitsPerCarton: null };
    expect(await changeLog(db)).toEqual([
      [ASIN, "hidden", false, true],
      [ASIN, "lead_times", { production: null, freight: null }, { production: 14, freight: null }],
      [ASIN, "stocks", zeroStocks, { ...zeroStocks, inbound: 50, tpl: 15 }],
      [ASIN, "carton", noCarton, { ...noCarton, length: 20, unitsPerCarton: 12 }],
      [ASIN, "stocks", { ...zeroStocks, inbound: 50, tpl: 15 }, { ...zeroStocks, inbound: 50, tpl: 40 }],
      [ASIN, "unit_costs", { production_cost: null, freight_cost: null }, { production_cost: 8.5, freight_cost: null }],
      [ASIN, "carton", { ...noCarton, length: 20, unitsPerCarton: 12 }, { ...noCarton, length: 20, width: 10.5, unitsPerCarton: 12 }],
    ]);

    // Saving the same values again changes nothing and logs nothing.
    const logged = (await changeLog(db)).length;
    await save(db, { hidden: true, productionLeadTime: 14, stocks: { tpl: 40 }, carton: { width: 10.5 }, productionCost: 8.5 }, "2026-12-10T10:10:00Z");
    expect(await changeLog(db)).toHaveLength(logged);

    // Clearing every carton field removes the carton.
    await save(db, { carton: { length: "", width: null, unitsPerCarton: "" } }, "2026-12-10T10:15:00Z");
    expect((await productOf(db)).carton).toEqual(noCarton);
    expect((await db.execute({ sql: "SELECT COUNT(*) AS n FROM product_cartons WHERE profile_id = ?", args: [PROFILE] })).rows[0].n).toBe(0);
  });

  it("rejects a non-boolean hide flag, bad stock values and bad carton values", async () => {
    const db = await memDb();
    const bad = [
      [{ hidden: "true" }, "Hide must be true or false."],
      [{ stocks: [1] }, "Stock values must be an object."],
      [{ stocks: { warehouse: 1 } }, "Unknown stock field: warehouse."],
      [{ stocks: { inbound: "2.5" } }, "Inbound stock must be a whole number of 0 or more."],
      [{ stocks: { inbound: "1.00000000000000001" } }, "Inbound stock must be a whole number of 0 or more."],
      [{ stocks: { tpl: -1 } }, "3PL stock must be a whole number of 0 or more."],
      [{ carton: { length: 0 } }, "Carton length (inch) must be greater than 0."],
      [{ carton: { depth: 3 } }, "Unknown carton field: depth."],
      [{ carton: { unitsPerCarton: 1.5 } }, "Units per carton must be a whole number of 1 or more."],
    ];
    for (const [input, message] of bad) {
      const err = await save(db, input).catch(e => e);
      expect(err).toBeInstanceOf(ProductInputError);
      expect(err.message).toBe(message);
    }
    expect(await changeLog(db)).toEqual([]);
  });

  it("bulk hides and shows products, logging only the ones that changed", async () => {
    const db = await memDb();
    const other = "B0GV9B5Z8H";
    await db.execute({ sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, ?, 1, 't')", args: [PROFILE, other] });
    const res = await bulkSetProductHidden(db, PROFILE, { asins: [ASIN, other, ASIN.toLowerCase()], hidden: true }, { today: "2026-12-10", at: "2026-12-10T10:00:00Z" });
    expect(res.updated).toBe(2);
    expect(res.products.filter(p => p.hidden).map(p => p.asin).sort()).toEqual([other, ASIN].sort());
    expect(await changeLog(db)).toEqual([[ASIN, "hidden", false, true]]);

    await bulkSetProductHidden(db, PROFILE, { asins: [other], hidden: false }, { today: "2026-12-10", at: "2026-12-10T10:05:00Z" });
    expect((await productOf(db, other)).hidden).toBe(false);

    for (const [input, message] of [
      [{ asins: [], hidden: true }, "Select at least one product."],
      [{ asins: [ASIN], hidden: "yes" }, "Choose Yes or No first."],
      [{ asins: ["nope"], hidden: true }, "Choose a valid 10-character ASIN."],
    ]) {
      await expect(bulkSetProductHidden(db, PROFILE, input)).rejects.toThrow(message);
    }
  });

  describe("route", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("serves bulkHide through POST /api/products", async () => {
      vi.stubEnv("SESSION_SECRET", "test-secret");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
      const db = await memDb();
      const req = new Request("https://app.test/api/products", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}`, origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ action: "bulkHide", asins: [ASIN], hidden: true }),
      });
      const res = await handleProductsRoute(req, { db: async () => db });
      expect(res.status).toBe(200);
      expect((await res.json()).products.find(p => p.asin === ASIN)).toMatchObject({ hidden: true });

      const badReq = new Request("https://app.test/api/products", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}`, origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ action: "bulkHide", asins: [ASIN], hidden: "yes" }),
      });
      const bad = await handleProductsRoute(badReq, { db: async () => db });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toBe("Choose Yes or No first.");
    });
  });

  it("brings a product_settings table from an earlier Hide/show build up to date", async () => {
    const db = createClient({ url: ":memory:" });
    await db.execute(`CREATE TABLE product_settings (
      profile_id TEXT NOT NULL, asin TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, preferred_sku TEXT NOT NULL DEFAULT '',
      production_time INTEGER, freight_time INTEGER,
      stock_production INTEGER NOT NULL DEFAULT 0, stock_inbound INTEGER NOT NULL DEFAULT 0,
      stock_inbound_3pl INTEGER NOT NULL DEFAULT 0, stock_inbound_awd INTEGER NOT NULL DEFAULT 0,
      stock_3pl INTEGER NOT NULL DEFAULT 0, stock_3pl_fba INTEGER NOT NULL DEFAULT 0,
      carton_length REAL, carton_width REAL, carton_height REAL, carton_weight REAL, units_per_carton INTEGER, updated_at TEXT NOT NULL,
      PRIMARY KEY (profile_id, asin))`);
    await db.execute({
      sql: `INSERT INTO product_settings (profile_id, asin, hidden, preferred_sku, production_time, freight_time, stock_inbound, carton_length, units_per_carton, updated_at)
            VALUES (?, ?, 1, 'PREF', 14, 21, 5, 20.5, 12, 't')`,
      args: [PROFILE, ASIN],
    });
    await migrate(db);
    expect(await productOf(db)).toMatchObject({
      hidden: true,
      preferredSku: "PREF",
      productionLeadTime: 14,
      freightLeadTime: 21,
      stocks: { inbound: 5 },
      carton: { length: 20.5, unitsPerCarton: 12 },
    });
    // The Products page's own settings save on it too.
    const res = await save(db, { shortName: "Ropes", obsolete: true });
    expect(res.product).toMatchObject({ shortName: "Ropes", obsolete: true, hidden: true });
  });
});

describe("SP-API collector and request fixes", () => {
  const t0 = Date.parse("2026-12-10T12:00:00Z");
  const salesDoc = JSON.stringify({ salesAndTrafficByAsin: [{ parentAsin: "B0P", childAsin: "B0C", sku: "S", salesByAsin: { orderedProductSales: { amount: 10 }, unitsOrdered: 1 }, trafficByAsin: { sessions: 5 } }] });
  const openRequest = (id, start, requestedAt = new Date(t0 - 3600_000).toISOString()) => ({
    sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'DAY', ?, ?, '{}', 'IN_QUEUE', ?, ?)",
    args: [id, PROFILE, SALES_TRAFFIC, start, start, requestedAt, requestedAt],
  });
  const collectOnly = { profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 };
  const requestStatus = async (db, id) => (await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = ?", args: [id] })).rows[0]?.status;

  it("never closes a report request before its period is stored", async () => {
    const raw = await memDb();
    await raw.batch([openRequest("st-1", "2026-12-08")], "write");
    // Between the collector's database calls (where an overlapping run could read), a request that has
    // left the pending list must have its period stored; otherwise that run would request it again.
    const exposed = [];
    const check = async () => {
      const { rows } = await raw.execute({
        sql: `SELECT r.report_id FROM sp_report_requests r WHERE r.profile_id = ? AND r.report_type = ? AND r.status = 'DONE'
              AND NOT EXISTS (SELECT 1 FROM sp_synced_periods s WHERE s.profile_id = r.profile_id AND s.report_type = r.report_type
                AND s.period = r.period AND s.start_date = r.start_date AND s.status IN ('done', 'empty'))`,
        args: [PROFILE, SALES_TRAFFIC],
      });
      exposed.push(...rows.map(r => r.report_id));
    };
    const db = new Proxy(raw, {
      get(target, key) {
        if (key === "execute" || key === "batch" || key === "transaction") return async (...args) => { await check(); return target[key](...args); };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "doc-1" }; },
      async getDocument() { return salesDoc; },
    };
    const summary = await syncSellingPartner({ db, sp, ...collectOnly });
    await check();
    expect(exposed).toEqual([]);
    expect(summary.stored).toBe(1);
    expect(await requestStatus(raw, "st-1")).toBe("DONE");
  });

  it("stores a finished report only while its request is open, and leaves the request open if storing fails", async () => {
    const db = await memDb();
    await db.batch([openRequest("st-raced", "2026-12-08"), openRequest("st-bad", "2026-12-09")], "write");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport(id) { return { processingStatus: "DONE", reportDocumentId: `doc:${id}` }; },
      async getDocument(docId) {
        if (docId === "doc:st-raced") {
          // An overlapping run fails this request while the download is in flight.
          await db.execute("UPDATE sp_report_requests SET status = 'FATAL', error = 'Amazon could not produce the report' WHERE report_id = 'st-raced'");
          return salesDoc;
        }
        return "not json";
      },
    };
    const summary = await syncSellingPartner({ db, sp, ...collectOnly });
    expect(summary.stored).toBe(0);
    expect((await db.execute({ sql: "SELECT COUNT(*) AS n FROM sp_sales_traffic WHERE profile_id = ?", args: [PROFILE] })).rows[0].n).toBe(0);
    expect(await requestStatus(db, "st-raced")).toBe("FATAL");
    expect(await requestStatus(db, "st-bad")).toBe("IN_QUEUE");
  });

  it("doesn't fail a request another run has already stored", async () => {
    const db = await memDb();
    await db.batch([openRequest("st-done", "2026-12-08", new Date(t0 - 25 * 3600_000).toISOString())], "write");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() {
        // Another run stores the report while this one, which sees it expired, is checking it.
        await db.batch([
          "UPDATE sp_report_requests SET status = 'DONE' WHERE report_id = 'st-done'",
          { sql: "INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at) VALUES (?, ?, 'DAY', '2026-12-08', '2026-12-08', 'done', 't')", args: [PROFILE, SALES_TRAFFIC] },
        ], "write");
        return { processingStatus: "IN_PROGRESS" };
      },
    };
    const summary = await syncSellingPartner({ db, sp, ...collectOnly });
    expect(summary.failed).toBe(0);
    expect(await requestStatus(db, "st-done")).toBe("DONE");
    const synced = await db.execute({ sql: "SELECT status, attempts FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] });
    expect(synced.rows).toEqual([{ status: "done", attempts: 0 }]);
  });

  it("gives a request slot a blocked reservation can't use to the next due report", async () => {
    const db = await memDb();
    // Another run reserved yesterday's report a minute ago.
    const recent = new Date(t0 - 60_000).toISOString();
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:other', ?, ?, 'DAY', '2026-12-09', '2026-12-09', ?, 'REQUESTING', ?, ?)",
      args: [PROFILE, SALES_TRAFFIC, JSON.stringify({ dateGranularity: "DAY", asinGranularity: "CHILD" }), recent, recent],
    });
    const calls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) { calls.push(arg.start); return `rep-${calls.length}`; },
    };
    const summary = await syncSellingPartner({ db, sp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 1, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 });
    expect(calls).toEqual(["2026-12-08"]);
    expect(summary.requested).toBe(1);
  });

  it("stops requesting on a numeric 429 even when the message has no HTTP status", async () => {
    const db = await memDb();
    const calls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) {
        calls.push(arg.start);
        throw Object.assign(new Error("Quota exceeded"), { httpStatus: 429 });
      },
    };
    await syncSellingPartner({ db, sp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 3, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 });
    expect(calls).toHaveLength(1);
  });
});

describe("SP-API client report requests", () => {
  it("leaves out empty report dates and gives failed requests their HTTP status", async () => {
    const bodies = [];
    let status = 202;
    const fetch = async (url, init) => {
      if (String(url).includes("auth/o2/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify(status === 202 ? { reportId: "r1" } : { errors: [{ code: "InvalidInput" }] }), { status });
    };
    const sp = createSpClient({ sandbox: false, host: "https://sp.test", clientId: "c", clientSecret: "s", refreshToken: `r-${Math.random()}`, marketplaceId: "M" }, { fetch });
    expect(await sp.createReport({ reportType: "GET_SOME_SNAPSHOT", start: "", end: "" })).toBe("r1");
    expect(bodies[0]).toEqual({ reportType: "GET_SOME_SNAPSHOT", marketplaceIds: ["M"] });
    status = 400;
    const err = await sp.createReport({ reportType: SALES_TRAFFIC, start: "2026-12-08", end: "2026-12-08" }).catch(e => e);
    expect(bodies[1]).toMatchObject({ dataStartTime: "2026-12-08", dataEndTime: "2026-12-08" });
    expect(err.httpStatus).toBe(400);
    expect(err.message).toMatch(/HTTP 400/);
  });
});

describe("Products settings and collector follow-ups", () => {
  const t0 = Date.parse("2026-12-10T12:00:00Z");
  const openRequest = (id, start, requestedAt) => ({
    sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'DAY', ?, ?, '{}', 'IN_QUEUE', ?, ?)",
    args: [id, PROFILE, SALES_TRAFFIC, start, start, requestedAt, requestedAt],
  });
  const collectOnly = { profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 };
  const requestStatus = async (db, id) => (await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = ?", args: [id] })).rows[0]?.status;

  it("leaves a failed report's request open when its failure can't be recorded", async () => {
    const db = await memDb();
    await db.batch([openRequest("st-fatal", "2026-12-08", new Date(t0 - 3600_000).toISOString())], "write");
    await db.execute("CREATE TRIGGER fail_synced_insert BEFORE INSERT ON sp_synced_periods BEGIN SELECT RAISE(ABORT, 'write failed'); END;");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "FATAL" }; },
    };
    const summary = await syncSellingPartner({ db, sp, ...collectOnly });
    expect(summary.failed).toBe(0);
    expect(summary.errors.some(e => e.includes("write failed"))).toBe(true);
    expect(await requestStatus(db, "st-fatal")).toBe("IN_QUEUE");
  });

  it("doesn't record a cancelled report as empty when another run already failed its request", async () => {
    const db = await memDb();
    await db.batch([openRequest("st-cancel", "2026-12-08", new Date(t0 - 3600_000).toISOString())], "write");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() {
        await db.execute("UPDATE sp_report_requests SET status = 'FATAL' WHERE report_id = 'st-cancel'");
        return { processingStatus: "CANCELLED" };
      },
    };
    const summary = await syncSellingPartner({ db, sp, ...collectOnly });
    expect(summary.empty).toBe(0);
    expect(await requestStatus(db, "st-cancel")).toBe("FATAL");
    expect((await db.execute({ sql: "SELECT COUNT(*) AS n FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] })).rows[0].n).toBe(0);
  });

  it("rejects carton values that aren't numbers or text, in both carton editors", async () => {
    const db = await memDb();
    await db.execute({ sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES (?, ?, 'SKU-1', 't')", args: [PROFILE, ASIN] });
    for (const carton of [{ length: [12] }, { unitsPerCarton: true }, { weight: { value: 3 } }]) {
      await expect(save(db, { carton })).rejects.toThrow(ProductInputError);
      await expect(saveProductCarton(db, { profileId: PROFILE, asin: ASIN, carton })).rejects.toThrow(/greater than 0|whole number of 1 or more/);
    }
    // Numeric text and blanks still work.
    expect((await save(db, { carton: { length: "12.5", unitsPerCarton: "6" } })).product.carton).toMatchObject({ length: 12.5, unitsPerCarton: 6 });
    expect((await saveProductCarton(db, { profileId: PROFILE, asin: ASIN, carton: { length: "", unitsPerCarton: "" } })).carton).toMatchObject({ length: null, unitsPerCarton: null });
  });

  it("logs parent short-name changes against the parent ASIN", async () => {
    const db = await memDb();
    await db.execute({ sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, updated_at) VALUES (?, ?, 'SKU-1', 'B0PARENT01', '2026-12-09T00:00:00Z')", args: [PROFILE, ASIN] });
    await save(db, { parentShortName: "Ropes" });
    await save(db, { parentShortName: "Ropes" }, "2026-12-10T10:05:00Z");
    await save(db, { parentShortName: "" }, "2026-12-10T10:10:00Z");
    expect(await changeLog(db)).toEqual([
      ["B0PARENT01", "short_name", null, "Ropes"],
      ["B0PARENT01", "short_name", "Ropes", null],
    ]);
  });

  it("lists the stored preferred SKU apart from the fallback the list shows", async () => {
    const db = await memDb();
    await db.execute({ sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES (?, ?, 'SKU-A', 't')", args: [PROFILE, ASIN] });
    expect(await productOf(db)).toMatchObject({ preferredSku: "SKU-A", preferredSkuSetting: "" });
    const res = await save(db, { preferredSku: "SKU-A" });
    expect(res.product).toMatchObject({ preferredSku: "SKU-A", preferredSkuSetting: "SKU-A" });
  });

  it("bulk hides a selection of more than 1,000 products", async () => {
    const db = await memDb();
    const asins = Array.from({ length: 1001 }, (_, i) => `B0${String(i).padStart(8, "0")}`);
    const res = await bulkSetProductHidden(db, PROFILE, { asins, hidden: true }, { today: "2026-12-10", at: "2026-12-10T10:00:00Z" });
    expect(res.updated).toBe(1001);
    expect((await db.execute({ sql: "SELECT COUNT(*) AS n FROM product_settings WHERE profile_id = ? AND hidden = 1", args: [PROFILE] })).rows[0].n).toBe(1001);
  });

  it("rejects units per carton given as text that isn't a whole number, in both carton editors", async () => {
    const db = await memDb();
    await db.execute({ sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES (?, ?, 'SKU-1', 't')", args: [PROFILE, ASIN] });
    for (const unitsPerCarton of ["1.00000000000000001", "6.0", "1e1", "0x10"]) {
      await expect(save(db, { carton: { unitsPerCarton } })).rejects.toThrow("Units per carton must be a whole number of 1 or more.");
      await expect(saveProductCarton(db, { profileId: PROFILE, asin: ASIN, carton: { unitsPerCarton } })).rejects.toThrow("Units per carton must be a whole number of 1 or more.");
    }
    expect((await save(db, { carton: { unitsPerCarton: " +6 " } })).product.carton.unitsPerCarton).toBe(6);
    expect((await saveProductCarton(db, { profileId: PROFILE, asin: ASIN, carton: { unitsPerCarton: "12" } })).carton.unitsPerCarton).toBe(12);
  });

  it("rechecks synced periods when reserving after an earlier blocked slot so concurrent stores aren't re-requested", async () => {
    const db = await memDb();
    const recent = new Date(t0 - 60_000).toISOString();
    // 2026-12-09 is already reserved by another run.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:other', ?, ?, 'DAY', '2026-12-09', '2026-12-09', ?, 'REQUESTING', ?, ?)",
      args: [PROFILE, SALES_TRAFFIC, JSON.stringify({ dateGranularity: "DAY", asinGranularity: "CHILD" }), recent, recent],
    });
    const calls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) {
        calls.push(arg.start);
        if (arg.start === "2026-12-08") {
          // Concurrent collector finishes 2026-12-07 while this run was requesting 2026-12-08.
          await db.execute({
            sql: "INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts) VALUES (?, ?, 'DAY', '2026-12-07', '2026-12-07', 'done', ?, 0)",
            args: [PROFILE, SALES_TRAFFIC, new Date(t0).toISOString()],
          });
        }
        return `rep-${calls.length}`;
      },
    };
    const summary = await syncSellingPartner({ db, sp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 2, days: 5, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 });
    expect(calls).toEqual(["2026-12-08", "2026-12-06"]);
    expect(summary.requested).toBe(2);
  });

  it("stores a finished report whose request only expired locally, without double-storing on repeat collection", async () => {
    const db = await memDb();
    await db.batch([openRequest("st-exp", "2026-12-08", new Date(t0 - 25 * 3600_000).toISOString())], "write");
    const salesDoc = JSON.stringify({ salesAndTrafficByAsin: [{ parentAsin: "B0P", childAsin: "B0C", sku: "S", salesByAsin: { orderedProductSales: { amount: 10 }, unitsOrdered: 1 }, trafficByAsin: { sessions: 5 } }] });
    const expireSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "IN_PROGRESS" }; },
    };
    const racingSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "doc-exp" }; },
      async getDocument() {
        // Overlapping run expires the open request locally while this collector is downloading it.
        const expired = await syncSellingPartner({ db, sp: expireSp, ...collectOnly });
        expect(expired.failed).toBe(1);
        expect(await requestStatus(db, "st-exp")).toBe("FATAL");
        return salesDoc;
      },
    };
    const res = await syncSellingPartner({ db, sp: racingSp, ...collectOnly });
    expect(res.stored).toBe(1);
    expect(await requestStatus(db, "st-exp")).toBe("DONE");
    const synced = await db.execute({ sql: "SELECT status, attempts, error FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] });
    expect(synced.rows).toEqual([{ status: "done", attempts: 0, error: null }]);
    // Second late collector attempting the same reportId sees DONE and does not double-store.
    expect(await storeSalesTraffic(db, {
      profileId: PROFILE,
      period: "DAY",
      start: "2026-12-08",
      end: "2026-12-08",
      text: salesDoc,
      at: new Date(t0).toISOString(),
      reportId: "st-exp",
    })).toBeNull();
  });

  it("fences late stale updates with 409 Conflict even across deleted default costs or cartons", async () => {
    vi.stubEnv("SESSION_SECRET", "test-secret");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
    const db = await memDb();
    try {
      const s1 = await save(db, { productionCost: 8.5, carton: { length: 20 } }, "2026-12-10T10:00:00Z");
      const v1 = s1.product.settingsVersion;
      const s2 = await save(db, { productionCost: "", freightCost: "", carton: { length: "" }, expectedVersion: v1 }, "2026-12-10T10:05:00Z");
      expect(s2.product.settingsVersion).toBe("2:2026-12-10T10:05:00Z");
      expect(s2.product.productionCost).toBeNull();
      expect(s2.product.carton.length).toBeNull();

      // Even empty expectedVersion (from before any edit) or stale v1 is rejected with 409 after deletion.
      await expect(save(db, { productionCost: 99, expectedVersion: "" }, "2026-12-10T10:06:00Z")).rejects.toMatchObject({ status: 409 });
      const staleReq = new Request("https://app.test/api/products", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}`, origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ action: "update", asin: ASIN, expectedVersion: v1, productionCost: 99 }),
      });
      const res = await handleProductsRoute(staleReq, { db: async () => db });
      expect(res.status).toBe(409);
      expect((await productOf(db)).productionCost).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("advances settingsVersion monotonically across equal-timestamp bulkHide and carton deletion", async () => {
    const db = await memDb();
    await db.execute({ sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES (?, ?, 'SKU-1', 't')", args: [PROFILE, ASIN] });
    const s1 = await save(db, { productionCost: 8.5, expectedVersion: "" }, "2026-12-10T10:00:00Z");
    const v1 = s1.product.settingsVersion;
    expect(v1).toBe("1:2026-12-10T10:00:00Z");

    // Same timestamp bulkHide bumps the monotonic revision so v1 becomes stale.
    await bulkSetProductHidden(db, PROFILE, { asins: [ASIN], hidden: true }, { today: "2026-12-10", at: "2026-12-10T10:00:00Z" });
    const v2 = (await productOf(db)).settingsVersion;
    expect(v2).toBe("2:2026-12-10T10:00:00Z");
    await expect(save(db, { productionCost: 12, expectedVersion: v1 }, "2026-12-10T10:00:00Z")).rejects.toMatchObject({ status: 409 });

    // Saving then clearing the only carton field via saveProductCarton advances the revision even when the carton row is deleted.
    await save(db, { carton: { length: 20 }, expectedVersion: v2 }, "2026-12-10T10:05:00Z");
    const v3 = (await productOf(db)).settingsVersion;
    await saveProductCarton(db, { profileId: PROFILE, asin: ASIN, carton: { length: "" }, at: "2026-12-10T10:05:00Z" });
    const v4 = (await productOf(db)).settingsVersion;
    expect(v4).not.toBe(v3);
    await expect(save(db, { productionCost: 15, expectedVersion: v3 }, "2026-12-10T10:06:00Z")).rejects.toMatchObject({ status: 409 });
  });

  it("records a cancelled report as empty even if another run only expired its request locally", async () => {
    const db = await memDb();
    await db.batch([openRequest("st-exp-cancel", "2026-12-08", new Date(t0 - 25 * 3600_000).toISOString())], "write");
    const expireSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "IN_PROGRESS" }; },
    };
    const racingSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() {
        const expired = await syncSellingPartner({ db, sp: expireSp, ...collectOnly });
        expect(expired.failed).toBe(1);
        expect(await requestStatus(db, "st-exp-cancel")).toBe("FATAL");
        return { processingStatus: "CANCELLED" };
      },
    };
    const res = await syncSellingPartner({ db, sp: racingSp, ...collectOnly });
    expect(res.empty).toBe(1);
    expect(await requestStatus(db, "st-exp-cancel")).toBe("CANCELLED");
    const synced = await db.execute({ sql: "SELECT status, attempts, error FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] });
    expect(synced.rows).toEqual([{ status: "empty", attempts: 0, error: null }]);
  });

  it("includes carton timestamps in listProducts().updatedAt and returns defaultSku separately from preferred_sku", async () => {
    const db = await memDb();
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES (?, ?, 'CAT-SKU', '2026-12-01T00:00:00Z')", args: [PROFILE, ASIN] },
      { sql: "INSERT INTO product_settings (profile_id, asin, preferred_sku, updated_at) VALUES (?, ?, 'OVR-SKU', '2026-12-02T00:00:00Z')", args: [PROFILE, ASIN] },
      { sql: "INSERT INTO product_cartons (profile_id, asin, length_in, updated_at) VALUES (?, ?, 18.5, '2026-12-10T15:30:00Z')", args: [PROFILE, ASIN] },
      { sql: "INSERT INTO product_cartons (profile_id, asin, length_in, updated_at) VALUES (?, 'B0CART0001', 12, '2026-12-10T16:00:00Z')", args: [PROFILE] },
    ], "write");

    const listed = await listProducts(db, PROFILE, { today: "2026-12-10" });
    expect(listed.updatedAt).toBe("2026-12-10T16:00:00Z");
    expect(listed.products.find(p => p.asin === ASIN)).toMatchObject({
      preferredSku: "OVR-SKU",
      preferredSkuSetting: "OVR-SKU",
      defaultSku: "CAT-SKU",
    });
    expect(listed.products.find(p => p.asin === "B0CART0001")).toMatchObject({
      asin: "B0CART0001",
      carton: { length: 12 },
      defaultSku: "",
    });
  });

  describe("hiding listings across Products routes", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it("removes hidden listings from /Products, InventoryValue, ROI, and Package while keeping them on HideShow, and restores them when unhidden", async () => {
      vi.stubEnv("SESSION_SECRET", "test-secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
      for (const k of [
        "SP_API_PROD_CLIENT_ID", "SP_API_PROD_CLIENT_SECRET", "SP_API_PROD_REFRESH_TOKEN",
        "AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN",
      ]) vi.stubEnv(k, "");

      const db = await migrate(getDb());
      await db.batch([
        {
          sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, status, updated_at)
                VALUES (?, 'B0HIDE0001', 'SKU-H1', 'B0PAR00001', 'Hidden One', 25.00, 3.75, 5.00, 0, 25.00, 'Active', '2026-12-10T01:00:00Z')`,
          args: [PROFILE],
        },
        {
          sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, status, updated_at)
                VALUES (?, 'B0HIDE0002', 'SKU-H2', 'B0PAR00001', 'Hidden Two', 30.00, 4.50, 6.00, 0, 30.00, 'Active', '2026-12-10T01:00:00Z')`,
          args: [PROFILE],
        },
        {
          sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, status, updated_at)
                VALUES (?, 'B0SHOW0003', 'SKU-S3', 'B0PAR00001', 'Visible Three', 20.00, 3.00, 4.00, 0, 20.00, 'Active', '2026-12-10T01:00:00Z')`,
          args: [PROFILE],
        },
        // Same ASIN in another profile must stay isolated and unaffected.
        {
          sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, status, updated_at)
                VALUES ('222', 'B0HIDE0001', 'OTHER-SKU', 'Other Store', 15.00, 2.25, 3.00, 0, 15.00, 'Active', '2026-12-10T01:00:00Z')`,
        },
        {
          sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, fulfillable, total, synced_at)
                VALUES (?, '2026-12-10', 'SKU-H1', 'B0HIDE0001', 'Hidden One', 10, 10, '2026-12-10T02:00:00Z')`,
          args: [PROFILE],
        },
        {
          sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, fulfillable, total, synced_at)
                VALUES (?, '2026-12-10', 'SKU-S3', 'B0SHOW0003', 'Visible Three', 5, 5, '2026-12-10T02:00:00Z')`,
          args: [PROFILE],
        },
        {
          sql: "INSERT INTO product_cartons (profile_id, asin, length_in, units_per_carton, updated_at) VALUES (?, 'B0HIDE0001', 12, 6, '2026-12-10T02:00:00Z')",
          args: [PROFILE],
        },
        {
          sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0HIDE0001', '', '', 6, 1, '2026-12-10T02:00:00Z')",
          args: [PROFILE],
        },
      ], "write");

      const authHeaders = {
        cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}`,
        origin: "https://app.test",
        "content-type": "application/json",
      };
      const reqGet = url => routeGet(new Request(url, { headers: { cookie: authHeaders.cookie } }));
      const reqPost = (url, body) => routePost(new Request(url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(body),
      }));

      // Bulk hide B0HIDE0001 and modal-hide B0HIDE0002 through the HideShow route.
      const bulkRes = await reqPost("https://app.test/api/products?view=hide-show", {
        action: "bulkHide",
        asins: ["B0HIDE0001"],
        hidden: true,
      });
      expect(bulkRes.status).toBe(200);
      expect((await bulkRes.json()).products.map(p => p.asin).sort()).toEqual(["B0HIDE0001", "B0HIDE0002", "B0SHOW0003"]);

      const modalRes = await reqPost("https://app.test/api/products?view=hide-show", {
        action: "update",
        asin: "B0HIDE0002",
        hidden: true,
      });
      expect(modalRes.status).toBe(200);
      expect((await modalRes.json()).products.find(p => p.asin === "B0HIDE0002")?.hidden).toBe(true);

      // Hide/show page still receives all listings with accurate hidden flags.
      const hsBody = await (await reqGet("https://app.test/api/products?view=hide-show")).json();
      expect(hsBody.products.map(p => [p.asin, p.hidden]).sort()).toEqual([
        ["B0HIDE0001", true],
        ["B0HIDE0002", true],
        ["B0SHOW0003", false],
      ]);

      // /Products, InventoryValue, ROI, and Package exclude hidden listings (and InventoryValue totals exclude their stock/value).
      const detailsBody = await (await reqGet("https://app.test/api/products")).json();
      expect(detailsBody.products.map(p => p.asin)).toEqual(["B0SHOW0003"]);

      const invBody = await (await reqGet("https://app.test/api/products?view=inventory-value")).json();
      expect(invBody.rows.map(r => r.asin)).toEqual(["B0SHOW0003"]);
      expect(invBody.totals).toMatchObject({ avail: 5, totalStock: 5, inAmazonValue: 65, totalValue: 65 });

      const roiBody = await (await reqGet("https://app.test/api/products?view=roi")).json();
      expect(roiBody.products.map(p => p.asin)).toEqual(["B0SHOW0003"]);

      const pkgBody = await (await reqGet("https://app.test/api/products?view=package")).json();
      expect(pkgBody.products.map(p => p.asin)).toEqual(["B0SHOW0003"]);

      // Profile 222 keeps B0HIDE0001 visible across all 4 endpoints.
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", "222");
      expect((await (await reqGet("https://app.test/api/products")).json()).products.map(p => p.asin)).toEqual(["B0HIDE0001"]);
      expect((await (await reqGet("https://app.test/api/products?view=inventory-value")).json()).rows.map(r => r.asin)).toEqual(["B0HIDE0001"]);
      expect((await (await reqGet("https://app.test/api/products?view=roi")).json()).products.map(p => p.asin)).toEqual(["B0HIDE0001"]);
      expect((await (await reqGet("https://app.test/api/products?view=package")).json()).products.map(p => p.asin)).toEqual(["B0HIDE0001"]);

      // Unhiding B0HIDE0001 on HideShow restores it across all 4 endpoints.
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
      await reqPost("https://app.test/api/products?view=hide-show", { action: "bulkHide", asins: ["B0HIDE0001"], hidden: false });
      expect((await (await reqGet("https://app.test/api/products")).json()).products.map(p => p.asin).sort()).toEqual(["B0HIDE0001", "B0SHOW0003"]);
      const unhiddenInv = await (await reqGet("https://app.test/api/products?view=inventory-value")).json();
      expect(unhiddenInv.rows.map(r => r.asin).sort()).toEqual(["B0HIDE0001", "B0SHOW0003"]);
      expect(unhiddenInv.totals.totalStock).toBe(15);
      expect((await (await reqGet("https://app.test/api/products?view=roi")).json()).products.map(p => p.asin).sort()).toEqual(["B0HIDE0001", "B0SHOW0003"]);
      expect((await (await reqGet("https://app.test/api/products?view=package")).json()).products.map(p => p.asin).sort()).toEqual(["B0HIDE0001", "B0SHOW0003"]);
    });

    it("skips hidden listings during /Products hydration and refresh while including them on HideShow", async () => {
      vi.stubEnv("SESSION_SECRET", "test-secret");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);

      const db = await memDb();
      await db.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0HIDHYD01', 'S1', 'Hidden', 10, '', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0VISHYD01', 'S2', 'Visible', 10, 'Active', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-09', 'SP', 'c1', 'ag1', 'B0HIDHYD01', 10, 1, 1, 0, 0, 0)", args: [PROFILE] },
        { sql: "INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at) VALUES (?, 'SP', 'ad-hid', 'c1', 'ag1', 'B0HIDHYD01', 'S1', 'enabled', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB', 'c2', 'ag2', 'B0HIDHYD01,B0SBONLY01', '2026-12-01', '2026-12-09', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO ads_sd_product_ads (profile_id, ad_id, campaign_id, ad_group_id, asin, state, synced_at) VALUES (?, 'sd-1', 'c3', 'ag3', 'B0SDONLY01', 'enabled', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDHYD01', 1, '2026-12-10T02:00:00Z')", args: [PROFILE] },
      ], "write");

      const spSeen = [];
      const adsSeen = [];
      const createSp = () => ({
        marketplaceId: "ATVPDKIKX0DER",
        async request(_m, path) {
          if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
          if (path.startsWith("/catalog/")) {
            spSeen.push(path.split("/").pop().split("?")[0]);
            return { status: 200, data: { summaries: [{ itemName: "Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
          }
          if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [] } };
          return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
        },
      });
      const createAds = () => ({
        async request(_m, _path, { body }) {
          adsSeen.push(...(body?.asins || []));
          const meta = [];
          if ((body?.asins || []).includes("B0SDONLY01")) {
            meta.push({ asin: "B0SDONLY01", title: "SD Only Listing", imageUrl: "https://m.media-amazon.com/images/I/sd.jpg" });
          }
          return { status: 200, data: { ProductMetadataList: meta } };
        },
      });
      const auth = { cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}`, origin: "https://app.test", "content-type": "application/json" };

      // GET /api/products skips B0HIDHYD01 during hydration and omits it from response.
      const getProductsRes = await handleProductsRoute(new Request("https://app.test/api/products", { headers: auth }), {
        db: async () => db,
        createSp,
        createAds,
      });
      expect(getProductsRes.status).toBe(200);
      expect((await getProductsRes.json()).products.map(p => p.asin)).toEqual(["B0VISHYD01"]);
      expect(spSeen).toEqual(["B0VISHYD01"]);
      expect(adsSeen).toEqual(["B0VISHYD01"]);

      // POST /api/products refresh preserves Ads-only discovery (B0SDONLY01, B0SBONLY01) while excluding hidden B0HIDHYD01.
      spSeen.length = 0;
      adsSeen.length = 0;
      const refreshRes = await handleProductsRoute(new Request("https://app.test/api/products", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ action: "refresh" }),
      }), { db: async () => db, createSp, createAds });
      expect(refreshRes.status).toBe(200);
      expect((await refreshRes.json()).products.map(p => p.asin).sort()).toEqual(["B0SDONLY01", "B0VISHYD01"]);
      expect(spSeen).toEqual(["B0VISHYD01"]);
      expect(adsSeen.sort()).toEqual(["B0SBONLY01", "B0SDONLY01", "B0VISHYD01"]);

      // GET /api/products?view=hide-show includes B0HIDHYD01 as well as newly discovered Ads-only listings.
      const hsRes = await handleProductsRoute(new Request("https://app.test/api/products?view=hide-show", { headers: auth }), {
        db: async () => db,
        createSp,
        createAds,
      });
      expect(hsRes.status).toBe(200);
      expect((await hsRes.json()).products.map(p => p.asin).sort()).toEqual(["B0HIDHYD01", "B0SDONLY01", "B0VISHYD01"]);
    });

    it("normalizes whitespace and case in Ads-known ASIN sources before excludeAsins filtering", async () => {
      const db = await memDb();
      await db.batch([
        { sql: "INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at) VALUES (?, 'SP', 'ad-1', 'c1', 'ag1', ' b0hidnorm1 ', 'S1', 'enabled', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB', 'c2', 'ag2', ' b0hidnorm1 , b0visnorm1 ', '2026-12-01', '2026-12-09', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO ads_sd_product_ads (profile_id, ad_id, campaign_id, ad_group_id, asin, state, synced_at) VALUES (?, 'sd-1', 'c3', 'ag3', ' b0visnorm2 ', 'enabled', '2026-12-10T01:00:00Z')", args: [PROFILE] },
      ], "write");

      const adsSeen = [];
      const ads = {
        async request(_m, _p, { body }) {
          adsSeen.push(...(body?.asins || []));
          return { status: 200, data: { ProductMetadataList: [] } };
        },
      };
      await refreshProducts(db, ads, PROFILE, "2026-12-10T02:00:00Z", { excludeAsins: ["B0HIDNORM1"] });
      expect(adsSeen.sort()).toEqual(["B0VISNORM1", "B0VISNORM2"]);
    });

    it("returns a single product via GET /api/products?view=hide-show&asin=... without hydrating and rejects invalid ASINs", async () => {
      vi.stubEnv("SESSION_SECRET", "test-secret");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
      const db = await memDb();
      await db.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0SINGL001', 'S-1', 'Single Product', 19.99, '', '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0SINGL001', '', '', 4.25, 1.10, '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, tpl, updated_at) VALUES (?, 'B0SINGL001', 9, 4, '2026-12-10T02:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_settings (profile_id, asin, hidden, settings_version, updated_at) VALUES (?, 'B0SINGL001', 1, 2, '2026-12-10T01:30:00Z')", args: [PROFILE] },
      ], "write");

      let spCalled = false;
      const auth = { cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}` };
      const singleRes = await handleProductsRoute(new Request("https://app.test/api/products?view=hide-show&asin=b0singl001", { headers: auth }), {
        db: async () => db,
        createSp: () => { spCalled = true; return null; },
      });
      expect(singleRes.status).toBe(200);
      expect(spCalled).toBe(false);
      const { product } = await singleRes.json();
      expect(product).toMatchObject({
        asin: "B0SINGL001",
        hidden: true,
        productionCost: 4.25,
        freightCost: 1.1,
        stocks: { production: 9, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 4, tplToFba: 0 },
      });

      const hiddenOnMain = await handleProductsRoute(new Request("https://app.test/api/products?asin=B0SINGL001", { headers: auth }), {
        db: async () => db,
      });
      expect((await hiddenOnMain.json()).product).toBeNull();

      const badRes = await handleProductsRoute(new Request("https://app.test/api/products?view=hide-show&asin=bad", { headers: auth }), {
        db: async () => db,
      });
      expect(badRes.status).toBe(400);
    });

    it("advances listProducts updatedAt when hiding the newest listing and compares equivalent ISO instants cleanly", async () => {
      const db = await memDb();
      await db.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0OLDLST01', 'S-OLD', 'Old Product', 10, 'Active', '2026-12-09T10:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0NEWLST01', 'S-NEW', 'New Product', 20, 'Active', '2026-12-10T10:00:00Z')", args: [PROFILE] },
      ], "write");

      expect((await listProducts(db, PROFILE, { today: "2026-12-10", includeHidden: false })).updatedAt).toBe("2026-12-10T10:00:00Z");

      const afterHide = await updateProduct(db, PROFILE, { asin: "B0NEWLST01", hidden: true }, { today: "2026-12-10", at: "2026-12-11T10:00:00Z", includeHidden: false });
      expect(afterHide.products.map(p => p.asin)).toEqual(["B0OLDLST01"]);
      expect(afterHide.updatedAt).toBe("2026-12-11T10:00:00Z");

      expect(cmpTsDesc("2026-12-10T03:00:00+01:00", "2026-12-10T02:00:00Z")).toBe(0);
      expect(resolveSyncedStocks(
        { stock_inbound: 4, updated_at: "2026-12-10T03:00:00+01:00" },
        { freight: 23, updated_at: "2026-12-10T02:00:00Z" },
      )).toEqual({ production: 0, inbound: 23, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 });
    });

    it("preserves newer location stocks across unrelated edits and merges partial stock patches without losing sibling stages", async () => {
      const db = await memDb();
      await db.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0LOCMRG01', 'S-1', 'Conflict Stock', 10, 'Active', '2026-12-01T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_settings (profile_id, asin, stock_inbound, settings_version, updated_at) VALUES (?, 'B0LOCMRG01', 4, 1, '2026-12-01T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_stock_locations (profile_id, asin, freight, updated_at) VALUES (?, 'B0LOCMRG01', 23, '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0LOCMRG02', 'S-2', 'Location Only', 15, 'Active', '2026-12-01T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_stock_locations (profile_id, asin, freight, updated_at) VALUES (?, 'B0LOCMRG02', 23, '2026-12-10T00:00:00Z')", args: [PROFILE] },
      ], "write");

      await save(db, { asin: "B0LOCMRG01", note: "Keep freight 23" }, "2026-12-11T00:00:00Z");
      expect((await productOf(db, "B0LOCMRG01")).stocks).toEqual({
        production: 0, inbound: 23, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0,
      });
      const locRow1 = (await db.execute({ sql: "SELECT freight FROM product_stock_locations WHERE profile_id = ? AND asin = 'B0LOCMRG01'", args: [PROFILE] })).rows[0];
      expect(Number(locRow1.freight)).toBe(23);
      expect((await changeLog(db)).filter(([id, f]) => id === "B0LOCMRG01" && f === "stocks")).toEqual([]);

      await save(db, { asin: "B0LOCMRG02", stocks: { production: 5 } }, "2026-12-11T00:00:00Z");
      expect((await productOf(db, "B0LOCMRG02")).stocks).toEqual({
        production: 5, inbound: 23, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0,
      });
      const locRow2 = (await db.execute({ sql: "SELECT production, freight FROM product_stock_locations WHERE profile_id = ? AND asin = 'B0LOCMRG02'", args: [PROFILE] })).rows[0];
      expect([Number(locRow2.production), Number(locRow2.freight)]).toEqual([5, 23]);
    });

    it("keeps newer location stocks authoritative across carton, cost, and bulk hide edits", async () => {
      const db = await memDb();
      await db.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0CARTLOC1', 'S-C1', 'Carton Stock Conflict', 20, 'Active', '2026-12-01T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_settings (profile_id, asin, stock_production, settings_version, updated_at) VALUES (?, 'B0CARTLOC1', 5, 1, '2026-12-01T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0CARTLOC1', 20, '2026-12-10T00:00:00Z')", args: [PROFILE] },
      ], "write");

      const afterCarton = await save(db, { asin: "B0CARTLOC1", carton: { unitsPerCarton: 12 } }, "2026-12-11T00:00:00Z");
      expect(afterCarton.rev).toBeGreaterThanOrEqual(1);
      expect(afterCarton.product.stocks.production).toBe(20);
      const afterRow1 = (await db.execute({ sql: "SELECT stock_production, stocks_updated_at FROM product_settings WHERE profile_id = ? AND asin = 'B0CARTLOC1'", args: [PROFILE] })).rows[0];
      expect(Number(afterRow1.stock_production)).toBe(20);
      expect(afterRow1.stocks_updated_at).toBe("2026-12-10T00:00:00Z");

      await bulkSetProductHidden(db, PROFILE, { asins: ["B0CARTLOC1"], hidden: true }, { today: "2026-12-10", at: "2026-12-12T00:00:00Z" });
      await bulkSetProductHidden(db, PROFILE, { asins: ["B0CARTLOC1"], hidden: false }, { today: "2026-12-10", at: "2026-12-12T01:00:00Z" });
      expect((await productOf(db, "B0CARTLOC1")).stocks.production).toBe(20);
    });

    it("excludes ASINs hidden between paginated Ads metadata requests", async () => {
      const db = await memDb();
      const extraAsins = Array.from({ length: 301 }, (_, i) => `B0PAG${String(i).padStart(5, "0")}`);
      const targetHide = extraAsins[300];
      const pages = [];
      const ads = {
        async request(_m, _p, { body }) {
          pages.push([...body.asins]);
          if (pages.length === 1) {
            await db.execute({
              sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, ?, 1, '2026-12-12T00:00:00Z')",
              args: [PROFILE, targetHide],
            });
          }
          return { status: 200, data: { ProductMetadataList: [] } };
        },
      };

      await refreshProducts(db, ads, PROFILE, "2026-12-12T01:00:00Z", {
        extraAsins,
        extraOnly: true,
        excludeAsins: [],
      });
      expect(pages).toHaveLength(1);
      expect(pages[0]).not.toContain(targetHide);
    });

    it("keeps hidden ASINs eligible on later pages when includeHidden is true, and replaces temporary page hides dynamically", async () => {
      const db = await memDb();
      const extraAsins = Array.from({ length: 601 }, (_, i) => `B0TMP${String(i).padStart(5, "0")}`);
      const lastAsin = extraAsins[600];
      const pages = [];
      const ads = {
        async request(_m, _p, { body }) {
          pages.push([...body.asins]);
          if (pages.length === 1) {
            await db.execute({
              sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, ?, 1, '2026-12-12T00:00:00Z')",
              args: [PROFILE, lastAsin],
            });
          } else if (pages.length === 2) {
            await db.execute({
              sql: "UPDATE product_settings SET hidden = 0, updated_at = '2026-12-12T00:05:00Z' WHERE profile_id = ? AND asin = ?",
              args: [PROFILE, lastAsin],
            });
          }
          return { status: 200, data: { ProductMetadataList: [] } };
        },
      };

      // Temporary hide at page 2 must NOT keep blocking lastAsin once unhidden before page 3.
      await refreshProducts(db, ads, PROFILE, "2026-12-12T01:00:00Z", {
        extraAsins,
        extraOnly: true,
        excludeAsins: [],
      });
      expect(pages).toHaveLength(3);
      expect(pages[2]).toEqual([lastAsin]);

      // Hide/show refresh (includeHidden: true) must NOT filter hidden ASINs on page 2+.
      const hsDb = await memDb();
      const spRows = Array.from({ length: 301 }, (_, i) => ({
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, ?, ?, 'T', 10, 'Active', '2026-12-10T00:00:00Z')",
        args: [PROFILE, `B0HS${String(i).padStart(6, "0")}`, `SKU-${i}`],
      }));
      await hsDb.batch([
        ...spRows,
        { sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HS000300', 1, '2026-12-11T00:00:00Z')", args: [PROFILE] },
      ], "write");
      const hsPages = [];
      const spHs = {
        marketplaceId: "ATVPDKIKX0DER",
        async request(_m, path) {
          if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
          if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "T" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
          if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [] } };
          return { status: 404, data: {} };
        },
      };
      const adsHs = {
        async request(_m, _p, { body }) {
          hsPages.push([...body.asins]);
          return { status: 200, data: { ProductMetadataList: [] } };
        },
      };
      await hsDb.execute({
        sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at) SELECT ?, '2026-12-12', asin, 'failed', '2026-12-12T00:00:00Z' FROM sp_products WHERE profile_id = ?",
        args: [PROFILE, PROFILE],
      });
      await hsDb.execute({ sql: "UPDATE sp_catalog_snapshots SET error = 'catalog HTTP 404' WHERE profile_id = ?", args: [PROFILE] });
      await refreshProductCatalog(hsDb, { profileId: PROFILE, sp: spHs, ads: adsHs, includeHidden: true, now: () => Date.UTC(2026, 11, 12, 12), deadline: Date.UTC(2026, 11, 12, 12) + 25_000 });
      expect(hsPages).toHaveLength(2);
      expect(hsPages[1]).toContain("B0HS000300");

      // Page-1 hide before Ads metadata dispatch skips the newly hidden ASIN AND does not mark it done in ads_product_image_attempts.
      const visDb = await memDb();
      await visDb.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0ADSOK001', 'S-1', 'Visible', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0ADSSKP02', 'S-2', 'Hidden Mid Refresh', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
      ], "write");
      const origVisExec = visDb.execute.bind(visDb);
      let hiddenReadCount = 0;
      vi.spyOn(visDb, "execute").mockImplementation(async stmt => {
        const sql = String(stmt?.sql ?? stmt);
        if (sql === "SELECT asin FROM product_settings WHERE profile_id = ? AND hidden = 1") {
          hiddenReadCount += 1;
          // Call #1 (init) & #2 (visibleCatalogAsins(true)) see both visible; hide B0ADSSKP02 right as refreshProducts page 1 reads liveHidden (#3).
          if (hiddenReadCount === 3) {
            await origVisExec({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0ADSSKP02', 1, '2026-12-12T00:00:00Z')", args: [PROFILE] });
          }
        }
        return origVisExec(stmt);
      });
      const adsSkippedSeen = [];
      await refreshProductCatalog(visDb, {
        profileId: PROFILE,
        includeHidden: false,
        ads: {
          async request(_m, _p, { body }) {
            adsSkippedSeen.push(...body.asins);
            return { status: 200, data: { ProductMetadataList: [] } };
          },
        },
        now: () => Date.UTC(2026, 11, 12, 12),
        deadline: Date.UTC(2026, 11, 12, 12) + 25_000,
      });
      vi.restoreAllMocks();
      expect(adsSkippedSeen).toEqual(["B0ADSOK001"]);
      const doneRows = (await visDb.execute({ sql: "SELECT asin FROM ads_product_image_attempts WHERE profile_id = ? AND status = 'done' ORDER BY asin", args: [PROFILE] })).rows;
      expect(doneRows.map(r => r.asin)).toEqual(["B0ADSOK001"]);
    });

    it("scopes ?asin= reads while keeping profile snapshot date, enforces shouldSkip during SP GET hydration, fetches unhid-after-SP Ads candidates, and releases skipped retry attempts", async () => {
      vi.stubEnv("SESSION_SECRET", "test-secret");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
      const auth = { cookie: `${SESSION_COOKIE}=${createSessionToken("test-secret")}` };

      // Scoped ?asin= GET still compares against the profile's latest inventory date (from another ASIN) to resolve status.
      const dbSingle = await memDb();
      await dbSingle.batch([
        { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, fulfillable, total, synced_at) VALUES (?, '2026-12-10', 'S-OTH', 'B0OTHER999', 'Other', 5, 5, '2026-12-10T01:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, fulfillable, total, synced_at) VALUES (?, '2026-12-09', 'S-TGT', 'B0TARGET01', 'Target', 5, 5, '2026-12-09T01:00:00Z')", args: [PROFILE] },
      ], "write");
      const singleRes = await handleProductsRoute(new Request("https://app.test/api/products?view=hide-show&asin=B0TARGET01", { headers: auth }), { db: async () => dbSingle });
      expect((await singleRes.json()).product).toMatchObject({ asin: "B0TARGET01", status: "Inactive" });

      // GET hydration skips B0GETHYD02 if hidden during B0GETHYD01 SP lookup, requests Ads for B0UNHIDSP1 unhidden during SP,
      // and releases B0ADSRL001 skipped before Ads dispatch without burning attempt 3.
      const dbHyd = await memDb();
      await dbHyd.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0GETHYD01', 'S-1', 'First', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0GETHYD02', 'S-2', 'Second', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0UNHIDSP1', 'S-3', 'Unhid During SP', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0UNHIDSP1', 1, '2026-12-10T00:00:00Z')", args: [PROFILE] },
      ], "write");
      const spSeen = [];
      const adsSeen = [];
      const res1 = await handleProductsRoute(new Request("https://app.test/api/products", { headers: auth }), {
        db: async () => dbHyd,
        now: () => Date.UTC(2026, 11, 12, 12),
        createSp: () => ({
          marketplaceId: "ATVPDKIKX0DER",
          async request(_m, path) {
            if (path.startsWith("/catalog/")) {
              const asin = path.split("/").pop().split("?")[0];
              spSeen.push(asin);
              if (asin === "B0GETHYD01") {
                await dbHyd.batch([
                  { sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0GETHYD02', 1, '2026-12-12T00:00:00Z')", args: [PROFILE] },
                  { sql: "UPDATE product_settings SET hidden = 0, updated_at = '2026-12-12T00:00:00Z' WHERE profile_id = ? AND asin = 'B0UNHIDSP1'", args: [PROFILE] },
                ], "write");
              }
              return { status: 200, data: { summaries: [{ itemName: "Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
            }
            return { status: 200, data: { payload: [] } };
          },
        }),
        createAds: () => ({
          async request(_m, _p, { body }) {
            adsSeen.push(...body.asins);
            return { status: 200, data: { ProductMetadataList: [] } };
          },
        }),
      });
      expect(res1.status).toBe(200);
      expect(spSeen).toEqual(["B0GETHYD01"]);
      expect(adsSeen).toContain("B0UNHIDSP1");

      // Releasing a skipped Ads reservation on attempt 3 preserves attempts = 2 so unhiding later that day still retries.
      const dbRel = await memDb();
      await dbRel.batch([
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0ADSOK999', 'S-OK', 'Visible', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0ADSRL001', 'S-RL', 'Release Skip', 10, 'Active', '2026-12-10T00:00:00Z')", args: [PROFILE] },
        { sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at) VALUES (?, '2026-12-12', 'B0ADSOK999', 'done', '2026-12-12T00:00:00Z'), (?, '2026-12-12', 'B0ADSRL001', 'done', '2026-12-12T00:00:00Z')", args: [PROFILE, PROFILE] },
        { sql: "INSERT INTO ads_product_image_attempts (profile_id, date, asin, status, attempts, updated_at) VALUES (?, '2026-12-12', 'B0ADSRL001', 'failed', 2, '2026-12-12T01:00:00Z')", args: [PROFILE] },
      ], "write");
      const origRelExec = dbRel.execute.bind(dbRel);
      let hidOnAds = false;
      vi.spyOn(dbRel, "execute").mockImplementation(async stmt => {
        const sql = String(stmt?.sql ?? stmt);
        if (!hidOnAds && sql === "SELECT asin FROM product_settings WHERE profile_id = ? AND hidden = 1") {
          // Second query (inside refreshProducts page 1) hides B0ADSRL001 after reserveAdsImageAttempts bumped attempts -> 3.
          if (adsSeenRel.length === 0) {
            const countRes = await origRelExec(stmt);
            const cur = await origRelExec({ sql: "SELECT status, attempts FROM ads_product_image_attempts WHERE profile_id = ? AND date = '2026-12-12' AND asin = 'B0ADSRL001'", args: [PROFILE] });
            if (cur.rows[0]?.status === "pending") {
              hidOnAds = true;
              await origRelExec({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0ADSRL001', 1, '2026-12-12T12:00:01Z')", args: [PROFILE] });
              return origRelExec(stmt);
            }
            return countRes;
          }
        }
        return origRelExec(stmt);
      });
      const adsSeenRel = [];
      await handleProductsRoute(new Request("https://app.test/api/products", { headers: auth }), {
        db: async () => dbRel,
        now: () => Date.UTC(2026, 11, 12, 12),
        createAds: () => ({
          async request(_m, _p, { body }) {
            adsSeenRel.push(...body.asins);
            return { status: 200, data: { ProductMetadataList: [] } };
          },
        }),
      });
      vi.restoreAllMocks();
      expect(adsSeenRel).toEqual(["B0ADSOK999"]);
      const afterRel = (await dbRel.execute({ sql: "SELECT status, attempts FROM ads_product_image_attempts WHERE profile_id = ? AND date = '2026-12-12' AND asin = 'B0ADSRL001'", args: [PROFILE] })).rows[0];
      expect(afterRel).toEqual({ status: "failed", attempts: 2 });

      // Unhide B0ADSRL001 the same day: it must still have 1 remaining attempt and fetch Ads metadata.
      await dbRel.execute({ sql: "UPDATE product_settings SET hidden = 0 WHERE profile_id = ? AND asin = 'B0ADSRL001'", args: [PROFILE] });
      adsSeenRel.length = 0;
      await handleProductsRoute(new Request("https://app.test/api/products", { headers: auth }), {
        db: async () => dbRel,
        now: () => Date.UTC(2026, 11, 12, 12, 5),
        createAds: () => ({
          async request(_m, _p, { body }) {
            adsSeenRel.push(...body.asins);
            return { status: 200, data: { ProductMetadataList: [] } };
          },
        }),
      });
      expect(adsSeenRel).toEqual(["B0ADSRL001"]);
    });
  });
});
