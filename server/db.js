import { createClient } from "@libsql/client";

// Turso (libSQL). Every statement is idempotent, so migrate() can run on each cold start.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ads_campaigns (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, campaign_id TEXT NOT NULL,
    name TEXT NOT NULL, state TEXT NOT NULL, targeting TEXT NOT NULL, budget REAL,
    synced_at TEXT NOT NULL, details TEXT,
    PRIMARY KEY (profile_id, ad_product, campaign_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_portfolios (
    profile_id TEXT NOT NULL, portfolio_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '', in_budget INTEGER,
    budget_amount REAL, budget_policy TEXT NOT NULL DEFAULT 'NO_CAP',
    start_date TEXT, end_date TEXT, serving_status TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, portfolio_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_portfolio_sync (
    profile_id TEXT PRIMARY KEY,
    synced_at TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    failed_at TEXT,
    last_error TEXT,
    lease_owner TEXT,
    lease_until INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS ads_campaign_metadata_cursor (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, start_index INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_keyword_states (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, kind TEXT NOT NULL,
    campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, keyword_id TEXT NOT NULL,
    state TEXT NOT NULL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, kind, campaign_id, ad_group_id, keyword_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_ad_group_metadata (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, default_bid REAL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, campaign_id, ad_group_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_ad_group_metadata_sync (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product)
  )`,
  // Daily Amazon Ads numbers. SP rows are per advertised ASIN; SB rows are per campaign.
  `CREATE TABLE IF NOT EXISTS ads_daily (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    date TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL DEFAULT '',
    asin TEXT NOT NULL DEFAULT '',
    impressions INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0,
    sales REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id, ad_group_id, asin)
  )`,
  // Search term reports keep their own grain; adding them to ads_daily would double count trends.
  `CREATE TABLE IF NOT EXISTS ads_search_terms_daily (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    date TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL DEFAULT '',
    search_term TEXT NOT NULL,
    impressions INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0,
    sales REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id, ad_group_id, search_term)
  )`,
  // Keyword-level detail is stored separately so old summary reports remain readable during backfill.
  `CREATE TABLE IF NOT EXISTS ads_search_term_details_daily (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL,
    campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, search_term TEXT NOT NULL,
    keyword_id TEXT NOT NULL DEFAULT '', keyword TEXT NOT NULL DEFAULT '', match_type TEXT NOT NULL DEFAULT '',
    campaign_name TEXT NOT NULL DEFAULT '', ad_group_name TEXT NOT NULL DEFAULT '',
    impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0, sales REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id, ad_group_id, search_term, keyword_id, keyword, match_type)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_search_detail_days (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, date)
  )`,
  // Daily numbers per keyword or target, from the targeting reports of each ad type, with the names,
  // text, match type, bid and top-of-search impression share (a percentage) reported that day.
  // kind is keyword (exact, phrase or broad), auto (automatic targeting) or target (products,
  // categories and audiences).
  `CREATE TABLE IF NOT EXISTS ads_targets_daily (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL,
    campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, target_id TEXT NOT NULL,
    campaign_name TEXT NOT NULL DEFAULT '', ad_group_name TEXT NOT NULL DEFAULT '',
    target TEXT NOT NULL DEFAULT '', match_type TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
    bid REAL, top_share REAL,
    impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0, sales REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id, ad_group_id, target_id)
  )`,
  // Daily numbers per campaign and placement, from the SP and SB placement reports.
  `CREATE TABLE IF NOT EXISTS ads_placements_daily (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL,
    campaign_id TEXT NOT NULL, placement TEXT NOT NULL,
    campaign_name TEXT NOT NULL DEFAULT '', campaign_status TEXT NOT NULL DEFAULT '',
    impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0, sales REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id, placement)
  )`,
  // Top-of-search impression share from Amazon SUMMARY targeting reports for synced preset windows
  // (Last 7, 14, 30 Days). Used when viewing those exact windows instead of a daily weighted average.
  `CREATE TABLE IF NOT EXISTS ads_target_share_summary (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
    campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, target_id TEXT NOT NULL,
    top_share REAL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, start_date, end_date, campaign_id, ad_group_id, target_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_target_share_windows (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, start_date, end_date)
  )`,
  // Current bids of the keywords and targets in ads_keyword_states, from the same lists. A null bid
  // means the entity uses its ad group's default bid.
  `CREATE TABLE IF NOT EXISTS ads_keyword_bids (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, kind TEXT NOT NULL,
    campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, keyword_id TEXT NOT NULL,
    bid REAL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, kind, campaign_id, ad_group_id, keyword_id)
  )`,
  // Settings people save for an insight card (filters, sort, columns), as JSON per profile.
  `CREATE TABLE IF NOT EXISTS ads_insight_settings (
    profile_id TEXT NOT NULL,
    insight TEXT NOT NULL,
    settings TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, insight)
  )`,
  // Sponsored Brands search reports identify an ad group, while the ads list identifies its ASINs
  // (sorted, comma-separated) as they are now. Each row is a date range the group is known to have
  // advertised them, so a search term is matched by its date: from the day after the group's ads
  // last changed, through the day before the ads list that last confirmed it (observed_at).
  `CREATE TABLE IF NOT EXISTS ads_search_product_history (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    asins TEXT NOT NULL,
    valid_from TEXT NOT NULL,
    valid_to TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, campaign_id, ad_group_id, valid_from)
  )`,
  // Ads read so far by a Sponsored Brands ads list, which may take more than one sync to finish.
  `CREATE TABLE IF NOT EXISTS ads_sb_ads_scan (
    profile_id TEXT NOT NULL,
    ad_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    state TEXT NOT NULL,
    asins TEXT NOT NULL,
    ad_format TEXT NOT NULL DEFAULT '',
    created_ms INTEGER,
    updated_ms INTEGER,
    PRIMARY KEY (profile_id, ad_id)
  )`,
  // Whether each Sponsored Brands ad group runs video ads ("video" or "other"), from /sb/v4/ads/list.
  `CREATE TABLE IF NOT EXISTS ads_sb_ad_formats (
    profile_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    ad_format TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, campaign_id, ad_group_id)
  )`,
  // Sponsored Display product ads as last listed: the ASIN each ad advertises, in its ad group. Its
  // reports name no product, so its keywords and targets are matched to products through these.
  `CREATE TABLE IF NOT EXISTS ads_sd_product_ads (
    profile_id TEXT NOT NULL,
    ad_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    asin TEXT NOT NULL,
    state TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_id)
  )`,
  // Current product ads (Sponsored Products and Sponsored Display) in every state, from the product ads lists.
  `CREATE TABLE IF NOT EXISTS ads_product_ads (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    ad_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    asin TEXT NOT NULL,
    sku TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, ad_id)
  )`,
  // Monotonic operation-ordering sequence per profile and last applied sequence per ad.
  `CREATE TABLE IF NOT EXISTS ads_product_ad_op_seq (
    profile_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS ads_product_ad_state_seq (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    ad_id TEXT NOT NULL,
    state_seq INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profile_id, ad_product, ad_id)
  )`,
  // Monotonic generation per product-ad list refresh so equal-timestamp snapshots stay ordered.
  `CREATE TABLE IF NOT EXISTS ads_product_ad_sync_gen (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    next_gen INTEGER NOT NULL DEFAULT 0,
    active_gen INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profile_id, ad_product)
  )`,
  // Provisional SB product-ad coverage awaiting entity list and campaign metadata confirmation.
  `CREATE TABLE IF NOT EXISTS ads_sb_coverage_pending (
    profile_id TEXT NOT NULL,
    date TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    campaigns_json TEXT NOT NULL,
    PRIMARY KEY (profile_id, date)
  )`,
  // Daily performance at individual product-ad grain (campaign, ad group, adId, ASIN, SKU).
  `CREATE TABLE IF NOT EXISTS ads_product_ads_daily (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    date TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    ad_id TEXT NOT NULL DEFAULT '',
    asin TEXT NOT NULL DEFAULT '',
    sku TEXT NOT NULL DEFAULT '',
    impressions INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0,
    sales REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id, ad_group_id, ad_id, asin, sku)
  )`,
  `CREATE INDEX IF NOT EXISTS ads_product_ads_daily_profile_date ON ads_product_ads_daily (profile_id, date)`,
  `CREATE TABLE IF NOT EXISTS ads_product_ad_days (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    date TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, date)
  )`,
  `CREATE TABLE IF NOT EXISTS ads_product_ad_sync (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product)
  )`,
  // Verified per-date creative ASINs for individual Sponsored Brands ads from /sb/v4/ads/list.
  `CREATE TABLE IF NOT EXISTS ads_sb_ad_product_history (
    profile_id TEXT NOT NULL,
    ad_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL,
    ad_format TEXT NOT NULL DEFAULT '',
    asins TEXT NOT NULL,
    valid_from TEXT NOT NULL,
    valid_to TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_id, valid_from)
  )`,
  // Existence span and first observation per SB ad from /sb/v4/ads/list, separating ad existence
  // from creative ASIN attribution intervals in ads_sb_ad_product_history.
  `CREATE TABLE IF NOT EXISTS ads_sb_ad_observation (
    profile_id TEXT NOT NULL,
    ad_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL,
    ad_format TEXT NOT NULL DEFAULT '',
    asins TEXT NOT NULL DEFAULT '',
    existed_from TEXT NOT NULL,
    existed_to TEXT NOT NULL,
    creative_since TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_id)
  )`,
  // Titles and image URLs of advertised products, from the Ads API product metadata lookup.
  `CREATE TABLE IF NOT EXISTS ads_products (
    profile_id TEXT NOT NULL,
    asin TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    image_url TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // Last metadata attempt timestamp per ASIN so ASINs omitted by Amazon do not stall retries for later pages.
  `CREATE TABLE IF NOT EXISTS ads_product_metadata_attempts (
    profile_id TEXT NOT NULL,
    asin TEXT NOT NULL,
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // Daily Ads image hydration attempt state per ASIN so failed Ads lookups retry without repeating SP lookups.
  `CREATE TABLE IF NOT EXISTS ads_product_image_attempts (
    profile_id TEXT NOT NULL,
    date TEXT NOT NULL,
    asin TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date, asin)
  )`,
  // When that history last finished updating (ready_at) and the last date it confirms
  // (ready_through), why the latest refresh failed, if it did, and where an unfinished ads list
  // carries on (next_token, from the list begun at scan_started_at). Search reports for the ad type
  // can't count as complete for dates after ready_through. lease_owner is the sync listing the ads
  // now, until lease_until (epoch ms), so two syncs never list at once.
  `CREATE TABLE IF NOT EXISTS ads_product_map_status (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    ready_at TEXT,
    ready_through TEXT,
    error TEXT,
    next_token TEXT,
    scan_started_at TEXT,
    lease_owner TEXT,
    lease_until INTEGER,
    PRIMARY KEY (profile_id, ad_product)
  )`,
  // Which days have been stored, and when, so recent days can be refreshed.
  `CREATE TABLE IF NOT EXISTS ads_synced_days (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    date TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, date)
  )`,
  // Request order of the latest accepted report per day, so an earlier-requested report finishing late
  // cannot replace a later-requested report whose download completed sooner.
  `CREATE TABLE IF NOT EXISTS ads_synced_day_order (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    date TEXT NOT NULL,
    requested_at TEXT NOT NULL DEFAULT '',
    request_seq INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profile_id, ad_product, date)
  )`,
  // Monotonic per-profile sequence assigned when a report request is recorded.
  `CREATE TABLE IF NOT EXISTS ads_report_request_seq (
    profile_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL DEFAULT 0
  )`,
  // Each exact daily report request's place in that sequence, taken before it goes to Amazon, so
  // callers sending the same request share it (Amazon answers a repeat with the first report's ID).
  `CREATE TABLE IF NOT EXISTS ads_report_reservations (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
    request_seq INTEGER NOT NULL, requested_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, start_date, end_date)
  )`,
  // Ad types Amazon refused for a profile (HTTP 401 or 403 on a report request), so combined
  // totals can leave them out instead of waiting for them. Cleared when a request succeeds.
  `CREATE TABLE IF NOT EXISTS ads_unsupported (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    reason TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product)
  )`,
  // The earliest date Amazon last said it keeps for a report type, from a request it refused as
  // older. Its day can be later than historyDays implies, so days before it aren't expected to sync.
  `CREATE TABLE IF NOT EXISTS ads_report_retention (
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    start_date TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product)
  )`,
  // Async report requests that are waiting on Amazon.
  `CREATE TABLE IF NOT EXISTS ads_report_requests (
    report_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    ad_product TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    error TEXT
  )`,
  // Daily campaign top-of-search impression share (a percentage), from the campaign reports
  // grouped by campaign alone: the placement reports can't carry it.
  `CREATE TABLE IF NOT EXISTS ads_campaign_share_daily (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL, campaign_id TEXT NOT NULL,
    top_share REAL,
    PRIMARY KEY (profile_id, ad_product, date, campaign_id)
  )`,
  // Selling Partner API Sales and Traffic report rows per SKU: one row per day, week (Sunday to
  // Saturday) or month, as Amazon publishes each. Counts are as reported; percentages are derived.
  `CREATE TABLE IF NOT EXISTS sp_sales_traffic (
    profile_id TEXT NOT NULL, period TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
    sku TEXT NOT NULL, asin TEXT NOT NULL, parent_asin TEXT NOT NULL DEFAULT '',
    ordered_sales REAL NOT NULL DEFAULT 0, ordered_sales_b2b REAL NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0, units_b2b INTEGER NOT NULL DEFAULT 0,
    order_items INTEGER NOT NULL DEFAULT 0, order_items_b2b INTEGER NOT NULL DEFAULT 0,
    units_refunded INTEGER NOT NULL DEFAULT 0,
    sessions INTEGER NOT NULL DEFAULT 0, sessions_b2b INTEGER NOT NULL DEFAULT 0,
    browser_sessions INTEGER NOT NULL DEFAULT 0, mobile_sessions INTEGER NOT NULL DEFAULT 0,
    page_views INTEGER NOT NULL DEFAULT 0, page_views_b2b INTEGER NOT NULL DEFAULT 0,
    browser_page_views INTEGER NOT NULL DEFAULT 0, mobile_page_views INTEGER NOT NULL DEFAULT 0,
    buy_box_pct REAL,
    PRIMARY KEY (profile_id, period, start_date, sku, asin)
  )`,
  // The same report's whole-account totals per period (salesAndTrafficByDate).
  `CREATE TABLE IF NOT EXISTS sp_sales_traffic_totals (
    profile_id TEXT NOT NULL, period TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
    ordered_sales REAL NOT NULL DEFAULT 0, units INTEGER NOT NULL DEFAULT 0, order_items INTEGER NOT NULL DEFAULT 0,
    units_refunded INTEGER NOT NULL DEFAULT 0, sessions INTEGER NOT NULL DEFAULT 0, page_views INTEGER NOT NULL DEFAULT 0,
    browser_sessions INTEGER NOT NULL DEFAULT 0, mobile_sessions INTEGER NOT NULL DEFAULT 0, buy_box_pct REAL,
    PRIMARY KEY (profile_id, period, start_date)
  )`,
  // Brand Analytics Search Query Performance, one row per period, ASIN and search query.
  `CREATE TABLE IF NOT EXISTS sp_sqp (
    profile_id TEXT NOT NULL, period TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
    asin TEXT NOT NULL, query TEXT NOT NULL, query_score INTEGER, query_volume INTEGER NOT NULL DEFAULT 0,
    impressions_total INTEGER NOT NULL DEFAULT 0, impressions_asin INTEGER NOT NULL DEFAULT 0,
    clicks_total INTEGER NOT NULL DEFAULT 0, clicks_asin INTEGER NOT NULL DEFAULT 0,
    click_price_total REAL, click_price_asin REAL,
    cart_adds_total INTEGER NOT NULL DEFAULT 0, cart_adds_asin INTEGER NOT NULL DEFAULT 0,
    purchases_total INTEGER NOT NULL DEFAULT 0, purchases_asin INTEGER NOT NULL DEFAULT 0,
    purchase_price_total REAL, purchase_price_asin REAL,
    PRIMARY KEY (profile_id, period, start_date, asin, query)
  )`,
  // Selling Partner API report requests and the periods each report type has stored, so a sync
  // fetches each period once and a failed or missing one is known rather than read as zero.
  `CREATE TABLE IF NOT EXISTS sp_report_requests (
    report_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, report_type TEXT NOT NULL, period TEXT NOT NULL,
    start_date TEXT NOT NULL, end_date TEXT NOT NULL, options TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL, requested_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sp_synced_periods (
    profile_id TEXT NOT NULL, report_type TEXT NOT NULL, period TEXT NOT NULL, start_date TEXT NOT NULL,
    end_date TEXT NOT NULL, status TEXT NOT NULL, synced_at TEXT NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, failed_at TEXT,
    PRIMARY KEY (profile_id, report_type, period, start_date)
  )`,
  // Which ASINs today's catalog snapshot has covered, so a run stopped part-way carries on.
  `CREATE TABLE IF NOT EXISTS sp_catalog_snapshots (
    profile_id TEXT NOT NULL, date TEXT NOT NULL, asin TEXT NOT NULL, status TEXT NOT NULL, error TEXT, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date, asin)
  )`,
  // Cursor for resuming an interrupted on-demand catalog refresh before starting a new full cycle.
  `CREATE TABLE IF NOT EXISTS sp_catalog_refresh_state (
    profile_id TEXT PRIMARY KEY,
    next_asin TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  // FBA (and AWD) stock per SKU as listed on a day.
  `CREATE TABLE IF NOT EXISTS sp_inventory (
    profile_id TEXT NOT NULL, date TEXT NOT NULL, sku TEXT NOT NULL, asin TEXT NOT NULL, fn_sku TEXT NOT NULL DEFAULT '',
    product_name TEXT NOT NULL DEFAULT '', fulfillable INTEGER NOT NULL DEFAULT 0, inbound_working INTEGER NOT NULL DEFAULT 0,
    inbound_shipped INTEGER NOT NULL DEFAULT 0, inbound_receiving INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0,
    fc_transfer INTEGER NOT NULL DEFAULT 0, researching INTEGER NOT NULL DEFAULT 0, unfulfillable INTEGER NOT NULL DEFAULT 0,
    awd_on_hand INTEGER NOT NULL DEFAULT 0, awd_inbound INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date, sku)
  )`,
  // Completed daily FBA inventory snapshots so zero-row snapshots supersede prior days.
  `CREATE TABLE IF NOT EXISTS sp_inventory_snapshots (
    profile_id TEXT NOT NULL, date TEXT NOT NULL, row_count INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date)
  )`,
  // Latest confirmed ASIN-level active/inactive status from SP catalog & pricing (including 404s without sp_products rows).
  `CREATE TABLE IF NOT EXISTS sp_product_statuses (
    profile_id TEXT NOT NULL, asin TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // Best Seller Rank per ASIN and category, one snapshot per day.
  `CREATE TABLE IF NOT EXISTS sp_bsr (
    profile_id TEXT NOT NULL, date TEXT NOT NULL, asin TEXT NOT NULL, kind TEXT NOT NULL, category_id TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '', rank INTEGER NOT NULL,
    PRIMARY KEY (profile_id, date, asin, kind, category_id)
  )`,
  // Catalog details, current price and Amazon's fee estimate at that price, per ASIN and SKU.
  `CREATE TABLE IF NOT EXISTS sp_products (
    profile_id TEXT NOT NULL, asin TEXT NOT NULL, sku TEXT NOT NULL DEFAULT '', parent_asin TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '', brand TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
    price REAL, currency TEXT NOT NULL DEFAULT 'USD', referral_fee REAL, fba_fee REAL, other_fees REAL, fees_price REAL,
    package TEXT, image_url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '',
    status_updated_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
    catalog_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profile_id, asin, sku)
  )`,
  // Manual stock pipeline locations entered on /Products/InventoryValue (Production, Freight, 3PL, AWD pipeline).
  `CREATE TABLE IF NOT EXISTS product_stock_locations (
    profile_id TEXT NOT NULL, asin TEXT NOT NULL,
    production INTEGER NOT NULL DEFAULT 0, freight INTEGER NOT NULL DEFAULT 0,
    to_3pl INTEGER NOT NULL DEFAULT 0, to_awd INTEGER NOT NULL DEFAULT 0,
    tpl INTEGER NOT NULL DEFAULT 0, tpl_to_fba INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // User-managed product metadata per child ASIN (short name, preferred SKU, lead times, note, flags).
  // hidden is set on the Products > Hide/show page; the stock_* columns are units at each stage
  // before Amazon's FBA stock (in production, inbound, at a 3PL and so on), entered there too.
  `CREATE TABLE IF NOT EXISTS product_settings (
    profile_id TEXT NOT NULL, asin TEXT NOT NULL, obsolete INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
    preferred_sku TEXT NOT NULL DEFAULT '', short_name TEXT NOT NULL DEFAULT '',
    production_lead_time INTEGER, freight_lead_time INTEGER, note TEXT NOT NULL DEFAULT '',
    stock_production INTEGER NOT NULL DEFAULT 0, stock_inbound INTEGER NOT NULL DEFAULT 0,
    stock_inbound_3pl INTEGER NOT NULL DEFAULT 0, stock_inbound_awd INTEGER NOT NULL DEFAULT 0,
    stock_3pl INTEGER NOT NULL DEFAULT 0, stock_3pl_fba INTEGER NOT NULL DEFAULT 0,
    stocks_updated_at TEXT NOT NULL DEFAULT '', settings_version INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // User-managed short names per parent ASIN, shared by its child ASINs.
  `CREATE TABLE IF NOT EXISTS parent_product_settings (
    profile_id TEXT NOT NULL, parent_asin TEXT NOT NULL, short_name TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, parent_asin)
  )`,
  `CREATE TABLE IF NOT EXISTS product_cartons (
    profile_id TEXT NOT NULL,
    asin TEXT NOT NULL,
    length_in REAL,
    width_in REAL,
    height_in REAL,
    weight_lb REAL,
    units_per_carton INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // Unit costs people enter: start_date '' is the default cost, other rows apply from start_date
  // through end_date ('' for open-ended).
  `CREATE TABLE IF NOT EXISTS product_costs (
    profile_id TEXT NOT NULL, asin TEXT NOT NULL, start_date TEXT NOT NULL DEFAULT '', end_date TEXT NOT NULL DEFAULT '',
    production_cost REAL, freight_cost REAL, updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin, start_date)
  )`,
  // User-entered ROI settings per ASIN (Scale PPC's own data, never sent to Amazon).
  `CREATE TABLE IF NOT EXISTS product_roi_settings (
    profile_id TEXT NOT NULL, asin TEXT NOT NULL,
    expected_fulfillment_fee REAL, manual_rev INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, asin)
  )`,
  // Continuation state and monotonic read revision for /Products/ROI refreshes and edits.
  `CREATE TABLE IF NOT EXISTS product_roi_refresh (
    profile_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'refresh',
    status TEXT NOT NULL DEFAULT 'idle',
    generation INTEGER NOT NULL DEFAULT 0,
    last_asin TEXT NOT NULL DEFAULT '',
    started_rev INTEGER NOT NULL DEFAULT 0,
    target_asins TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profile_id, kind)
  )`,
  // Dashboard live data: daily Selling Partner Orders (for today and recent unsynced days),
  // daily Financial events (refunds posted & account-level fees/reimbursements), today's intraday
  // Amazon Ads totals (kept separate from finalized ads_daily), and sync watermarks.
  `CREATE TABLE IF NOT EXISTS sp_orders_daily (
    profile_id TEXT NOT NULL, date TEXT NOT NULL, asin TEXT NOT NULL, sku TEXT NOT NULL DEFAULT '',
    units INTEGER NOT NULL DEFAULT 0, sales REAL NOT NULL DEFAULT 0, promos REAL NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date, asin, sku)
  )`,
  `CREATE TABLE IF NOT EXISTS sp_orders_day_totals (
    profile_id TEXT NOT NULL, date TEXT NOT NULL,
    orders INTEGER NOT NULL DEFAULT 0, units INTEGER NOT NULL DEFAULT 0,
    sales REAL NOT NULL DEFAULT 0, promos REAL NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date)
  )`,
  `CREATE TABLE IF NOT EXISTS sp_finances_daily (
    profile_id TEXT NOT NULL, date TEXT NOT NULL,
    refund_units INTEGER NOT NULL DEFAULT 0, refund_amount REAL NOT NULL DEFAULT 0,
    account_fees REAL NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, date)
  )`,
  `CREATE TABLE IF NOT EXISTS sp_dashboard_ads_today (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL,
    cost REAL NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0,
    units INTEGER NOT NULL DEFAULT 0, sales REAL NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, date)
  )`,
  `CREATE TABLE IF NOT EXISTS sp_dashboard_ads_reports (
    report_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL,
    status TEXT NOT NULL, requested_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sp_orders_cache (
    profile_id TEXT NOT NULL, amazon_order_id TEXT NOT NULL,
    local_date TEXT NOT NULL, order_status TEXT NOT NULL DEFAULT '',
    items_json TEXT NOT NULL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, amazon_order_id)
  )`,
  `CREATE TABLE IF NOT EXISTS sp_dashboard_sync (
    profile_id TEXT NOT NULL, kind TEXT NOT NULL,
    from_date TEXT NOT NULL DEFAULT '', to_date TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL, last_success_at TEXT, sync_gen INTEGER NOT NULL DEFAULT 0,
    error TEXT, undated_fee_amount REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, kind)
  )`,
  // Organic rank checks of tracked search terms, imported from a rank tracker (scripts/import-ranks.mjs).
  `CREATE TABLE IF NOT EXISTS rank_tracked (
    profile_id TEXT NOT NULL, term TEXT NOT NULL, asin TEXT NOT NULL, domain TEXT NOT NULL DEFAULT 'com',
    state TEXT NOT NULL DEFAULT 'active', added_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, term, asin, domain)
  )`,
  `CREATE TABLE IF NOT EXISTS rank_checks (
    profile_id TEXT NOT NULL, term TEXT NOT NULL, asin TEXT NOT NULL, domain TEXT NOT NULL DEFAULT 'com', date TEXT NOT NULL,
    organic_rank INTEGER, sponsored_rank INTEGER, pages_checked INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL,
    PRIMARY KEY (profile_id, term, asin, domain, date)
  )`,
  // Amazon Ads entity lists (campaigns, ad groups, keywords, targets, product ads, negatives,
  // portfolios) as last read by the MCP server, one JSON payload per entity.
  `CREATE TABLE IF NOT EXISTS mcp_entities (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    campaign_id TEXT NOT NULL DEFAULT '', ad_group_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL, synced_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, ad_product, kind, entity_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_entity_sync (
    profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, kind TEXT NOT NULL, synced_at TEXT NOT NULL, error TEXT,
    PRIMARY KEY (profile_id, ad_product, kind)
  )`,
  // Every change Scale PPC makes to an Amazon Ads entity or to its own settings, newest last.
  `CREATE TABLE IF NOT EXISTS mcp_change_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, changed_at TEXT NOT NULL,
    source TEXT NOT NULL, actor TEXT NOT NULL, tool TEXT NOT NULL DEFAULT '', ad_product TEXT NOT NULL DEFAULT '',
    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, entity_name TEXT NOT NULL DEFAULT '',
    campaign_id TEXT NOT NULL DEFAULT '', ad_group_id TEXT NOT NULL DEFAULT '', field TEXT NOT NULL,
    old_value TEXT, new_value TEXT, details TEXT, change_set_id TEXT
  )`,
  // Previews from the propose_* tools, applied (or not) later by apply_change_set.
  // status: preview, applying (claimed by a running apply), interrupted, applied, undoing, undone.
  // A change-set for the real profile needs a person's approval in the app (approved_for apply or
  // undo) before it runs.
  `CREATE TABLE IF NOT EXISTS mcp_change_sets (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL,
    params TEXT NOT NULL, items TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL,
    applied_at TEXT, result TEXT, undo_token TEXT, claimed_at TEXT, approved_at TEXT, approved_for TEXT, claim_id TEXT
  )`,
  // Each item's progress in an apply or undo (phase), written only while that call holds the set's
  // claim: "sent" just before its write goes out, then its outcome. A call that finds the set cut
  // off knows which items were never sent, which were sent without an answer, and which finished.
  `CREATE TABLE IF NOT EXISTS mcp_change_items (
    set_id TEXT NOT NULL, phase TEXT NOT NULL, idx INTEGER NOT NULL, status TEXT NOT NULL, detail TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (set_id, phase, idx)
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_usage (
    day TEXT NOT NULL, tool TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, units INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool)
  )`,
  // Automation definitions (criteria profiles, rules, objectives) and where they are assigned.
  `CREATE TABLE IF NOT EXISTS mcp_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
    fields TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_rule_assignments (
    profile_id TEXT NOT NULL, slot TEXT NOT NULL, ad_product TEXT NOT NULL, campaign_id TEXT NOT NULL,
    ad_group_id TEXT NOT NULL DEFAULT '', rule_id INTEGER NOT NULL, assigned_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, slot, ad_product, campaign_id, ad_group_id, rule_id)
  )`,
  // OAuth authorization codes already exchanged, so each one works once.
  `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
    nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
  )`,
  // Refresh tokens already exchanged (each works once), with the sign-in (family) each belongs to,
  // and sign-ins revoked because one of their refresh tokens was presented twice.
  `CREATE TABLE IF NOT EXISTS mcp_oauth_refresh (
    nonce TEXT PRIMARY KEY, family TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_revoked (
    family TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
  )`,
  // Each connector sign-in (family), so a person can see the connected apps and revoke one.
  `CREATE TABLE IF NOT EXISTS mcp_oauth_grants (
    family TEXT PRIMARY KEY, client_name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  )`,
];

let shared;

/** The app's database client, created once per process. */
export function getDb(env = process.env) {
  if (!shared) {
    if (!env.TURSO_DATABASE_URL) throw new Error("Missing environment variable TURSO_DATABASE_URL");
    shared = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  }
  return shared;
}

const migrated = new WeakSet();

/** Creates any missing tables, and adds columns that later versions need. */
export async function migrate(db) {
  if (!migrated.has(db)) {
    await db.batch(SCHEMA, "write");
    // Column checks and the changes they call for share one write transaction, which takes the
    // write lock before looking, so two cold starts can't both find a column missing and add it.
    const tx = await db.transaction("write");
    try {
      const columns = async table => (await tx.execute(`PRAGMA table_info(${table})`)).rows.map(r => r.name);
      if (!(await columns("ads_campaigns")).includes("details")) {
        await tx.execute("ALTER TABLE ads_campaigns ADD COLUMN details TEXT");
      }
      // Search term rows stored before units were synced get the column, and their days are marked
      // unsynced so the next sync fetches them again with units. Reports requested without units
      // are given up, so collecting one can't mark its days synced again.
      if (!(await columns("ads_search_terms_daily")).includes("units")) {
        await tx.batch([
          "ALTER TABLE ads_search_terms_daily ADD COLUMN units INTEGER NOT NULL DEFAULT 0",
          "DELETE FROM ads_synced_days WHERE ad_product IN ('SP_SEARCH', 'SB_SEARCH')",
          "UPDATE ads_report_requests SET status = 'FAILED', error = 'Requested before units were synced' WHERE ad_product IN ('SP_SEARCH', 'SB_SEARCH') AND status IN ('PENDING', 'PROCESSING')",
        ]);
      }
      if (!(await columns("ads_report_requests")).includes("search_details")) {
        await tx.execute("ALTER TABLE ads_report_requests ADD COLUMN search_details INTEGER NOT NULL DEFAULT 0");
      }
      if (!(await columns("ads_report_requests")).includes("time_unit")) {
        await tx.execute("ALTER TABLE ads_report_requests ADD COLUMN time_unit TEXT NOT NULL DEFAULT 'DAILY'");
      }
      if (!(await columns("ads_report_requests")).includes("product_ad_details")) {
        await tx.execute("ALTER TABLE ads_report_requests ADD COLUMN product_ad_details INTEGER NOT NULL DEFAULT 0");
      }
      // Product maps built before they had dates are dropped, and marked not ready, so the next sync
      // builds the dated history instead.
      const status = await columns("ads_product_map_status");
      if (!status.includes("next_token")) {
        await tx.batch([
          "ALTER TABLE ads_product_map_status ADD COLUMN next_token TEXT",
          "ALTER TABLE ads_product_map_status ADD COLUMN scan_started_at TEXT",
          "UPDATE ads_product_map_status SET ready_at = NULL",
          "DROP TABLE IF EXISTS ads_search_product_map",
        ]);
      }
      if (!status.includes("ready_through")) await tx.execute("ALTER TABLE ads_product_map_status ADD COLUMN ready_through TEXT");
      if (!status.includes("lease_owner")) {
        await tx.batch([
          "ALTER TABLE ads_product_map_status ADD COLUMN lease_owner TEXT",
          "ALTER TABLE ads_product_map_status ADD COLUMN lease_until INTEGER",
        ]);
      }
      if (!(await columns("ads_sb_ads_scan")).includes("ad_format")) {
        await tx.execute("ALTER TABLE ads_sb_ads_scan ADD COLUMN ad_format TEXT NOT NULL DEFAULT ''");
        await tx.execute("UPDATE ads_product_map_status SET next_token = NULL, scan_started_at = NULL WHERE ad_product = 'SB_SEARCH' AND scan_started_at IS NOT NULL");
      }
      if (!(await columns("ads_ad_group_metadata")).includes("name")) {
        await tx.execute("ALTER TABLE ads_ad_group_metadata ADD COLUMN name TEXT NOT NULL DEFAULT ''");
      }
      // Days stored before reports had a request order keep an unknown one (no ads_synced_day_order
      // row): nothing stored says which report wrote them, so the next report for the day is accepted.
      if (!(await columns("ads_report_requests")).includes("request_seq")) {
        await tx.execute("ALTER TABLE ads_report_requests ADD COLUMN request_seq INTEGER NOT NULL DEFAULT 0");
      }
      // Sponsored Products' 14-day and Sponsored Display's click-only attribution. The sync fetches
      // again any stored day whose rows lack them (see refetchDates in ads/sync.js).
      for (const table of ["ads_daily", "ads_targets_daily", "ads_placements_daily", "ads_search_term_details_daily"]) {
        const have = await columns(table);
        const missing = ["orders14 INTEGER", "units14 INTEGER", "sales14 REAL", "orders_click INTEGER", "units_click INTEGER", "sales_click REAL"]
          .filter(column => !have.includes(column.split(" ")[0]));
        if (missing.length) await tx.batch(missing.map(column => `ALTER TABLE ${table} ADD COLUMN ${column}`));
      }
      // Failed Selling Partner reports are retried a few times; attempts counts the failures in a row.
      if (!(await columns("sp_synced_periods")).includes("attempts")) {
        await tx.execute("ALTER TABLE sp_synced_periods ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
      }
      // When a stored period's refresh last failed, so it is tried again after a wait.
      if (!(await columns("sp_synced_periods")).includes("failed_at")) await tx.execute("ALTER TABLE sp_synced_periods ADD COLUMN failed_at TEXT");
      const spProductCols = await columns("sp_products");
      // When the catalog details (title, parent, image…) were read, apart from the offer's updated_at.
      const spMissing = [
        "image_url TEXT NOT NULL DEFAULT ''",
        "status TEXT NOT NULL DEFAULT ''",
        "status_updated_at TEXT NOT NULL DEFAULT ''",
        "catalog_at TEXT NOT NULL DEFAULT ''",
      ].filter(c => !spProductCols.includes(c.split(" ")[0]));
      if (spMissing.length) await tx.batch(spMissing.map(c => `ALTER TABLE sp_products ADD COLUMN ${c}`));
      if (!(await columns("product_roi_settings")).includes("manual_rev")) {
        await tx.execute("ALTER TABLE product_roi_settings ADD COLUMN manual_rev INTEGER NOT NULL DEFAULT 0");
      }
      const roiRefreshCols = await columns("product_roi_refresh");
      const missingRoiRefresh = ["started_rev INTEGER NOT NULL DEFAULT 0", "target_asins TEXT NOT NULL DEFAULT ''"]
        .filter(c => !roiRefreshCols.includes(c.split(" ")[0]));
      if (missingRoiRefresh.length) await tx.batch(missingRoiRefresh.map(c => `ALTER TABLE product_roi_refresh ADD COLUMN ${c}`));
      // product_settings may predate some columns, or come from an earlier Hide/show build that kept
      // lead times as production_time/freight_time and cartons in carton_* columns: add what's
      // missing and carry those values over once, when the lead-time columns are first added.
      const settingCols = await columns("product_settings");
      const settingMissing = [
        "obsolete INTEGER NOT NULL DEFAULT 0", "short_name TEXT NOT NULL DEFAULT ''",
        "production_lead_time INTEGER", "freight_lead_time INTEGER", "note TEXT NOT NULL DEFAULT ''",
        "stock_production INTEGER NOT NULL DEFAULT 0", "stock_inbound INTEGER NOT NULL DEFAULT 0",
        "stock_inbound_3pl INTEGER NOT NULL DEFAULT 0", "stock_inbound_awd INTEGER NOT NULL DEFAULT 0",
        "stock_3pl INTEGER NOT NULL DEFAULT 0", "stock_3pl_fba INTEGER NOT NULL DEFAULT 0",
        "stocks_updated_at TEXT NOT NULL DEFAULT ''", "settings_version INTEGER NOT NULL DEFAULT 0",
      ].filter(c => !settingCols.includes(c.split(" ")[0]));
      if (settingMissing.length) {
        await tx.batch(settingMissing.map(c => `ALTER TABLE product_settings ADD COLUMN ${c}`));
        if (settingMissing.some(c => c.startsWith("production_lead_time")) && settingCols.includes("production_time")) {
          await tx.execute("UPDATE product_settings SET production_lead_time = production_time, freight_lead_time = freight_time");
        }
        if (settingMissing.some(c => c.startsWith("production_lead_time")) && settingCols.includes("carton_length")) {
          await tx.execute(`INSERT OR IGNORE INTO product_cartons (profile_id, asin, length_in, width_in, height_in, weight_lb, units_per_carton, updated_at)
            SELECT profile_id, asin, carton_length, carton_width, carton_height, carton_weight, units_per_carton, updated_at FROM product_settings
            WHERE COALESCE(carton_length, carton_width, carton_height, carton_weight, units_per_carton) IS NOT NULL`);
        }
      }
      const sets = await columns("mcp_change_sets");
      const setColumns = ["claimed_at TEXT", "approved_at TEXT", "approved_for TEXT", "claim_id TEXT"].filter(c => !sets.includes(c.split(" ")[0]));
      if (setColumns.length) await tx.batch(setColumns.map(c => `ALTER TABLE mcp_change_sets ADD COLUMN ${c}`));
      const dashSyncCols = await columns("sp_dashboard_sync");
      const dashSyncMissing = [
        "last_success_at TEXT",
        "sync_gen INTEGER NOT NULL DEFAULT 0",
        "undated_fee_amount REAL NOT NULL DEFAULT 0",
      ].filter(c => !dashSyncCols.includes(c.split(" ")[0]));
      if (dashSyncMissing.length) await tx.batch(dashSyncMissing.map(c => `ALTER TABLE sp_dashboard_sync ADD COLUMN ${c}`));
      const portfolioColumns = (await tx.execute("PRAGMA table_info(ads_portfolios)")).rows;
      if (portfolioColumns.find(c => c.name === "in_budget")?.notnull === 1) {
        // Older tables forced in_budget NOT NULL DEFAULT 1; rebuild so omitted inBudget persists as NULL.
        await tx.batch([
          `CREATE TABLE ads_portfolios_next (
            profile_id TEXT NOT NULL, portfolio_id TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '', in_budget INTEGER,
            budget_amount REAL, budget_policy TEXT NOT NULL DEFAULT 'NO_CAP',
            start_date TEXT, end_date TEXT, serving_status TEXT NOT NULL DEFAULT '',
            synced_at TEXT NOT NULL,
            PRIMARY KEY (profile_id, portfolio_id)
          )`,
          `INSERT INTO ads_portfolios_next
           SELECT profile_id, portfolio_id, name, state, in_budget, budget_amount, budget_policy, start_date, end_date, serving_status, synced_at
           FROM ads_portfolios`,
          "DROP TABLE ads_portfolios",
          "ALTER TABLE ads_portfolios_next RENAME TO ads_portfolios",
        ]);
      }
      await tx.commit();
    } finally {
      tx.close();
    }
    migrated.add(db);
  }
  return db;
}
