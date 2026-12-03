// Amazon's codes as the Ads console shows them, plus the filter categories they fall into.

export const AD_TYPE_LABEL = { SP: "Sponsored Product", SB: "Sponsored Brand", SD: "Sponsored Display" };
export const AD_TYPE_CATEGORY = { SP: "sponsored_products", SB: "sponsored_brands", SD: "sponsored_display" };

const title = s => String(s || "").toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase());

export const stateLabel = state => title(state) || null;

const BIDDING = {
  LEGACY_FOR_SALES: "Down Only", AUTO_FOR_SALES: "Up and Down", MANUAL: "Fixed", RULE_BASED: "Rule Based",
  AUTOMATED: "Automatic Bidding", MAXIMIZE_IMMEDIATE_SALES: "Maximize Immediate Sales", MAXIMIZE_NEW_TO_BRAND_CUSTOMERS: "Maximize New-to-Brand",
};
export const biddingLabel = code => (code ? BIDDING[String(code).toUpperCase()] || title(String(code).replace(/_/g, " ")) : null);

export const BIDDING_CODES = { dynamic_down: "LEGACY_FOR_SALES", dynamic_up_and_down: "AUTO_FOR_SALES", fixed: "MANUAL" };
export const biddingKey = code => Object.entries(BIDDING_CODES).find(([, v]) => v === String(code).toUpperCase())?.[0] || null;

export function targetingLabel(adProduct, targetingType) {
  if (adProduct === "SP") return targetingType === "auto" ? "Auto SP" : "Manual";
  return "Manual";
}
export const targetingCategory = (adProduct, targetingType) => (adProduct === "SP" && targetingType === "auto" ? "auto" : "manual");

export const budgetPolicyLabel = type => ({ DAILY: "Daily", LIFETIME: "Lifetime" })[String(type || "").toUpperCase()] || title(type) || null;
export const portfolioPolicyLabel = policy => ({ NO_CAP: "No Budget Cap", MONTHLY_RECURRING: "Monthly Recurring", DATE_RANGE: "Date Range" })[policy] || title(String(policy || "").replace(/_/g, " "));

// Serving status codes: their console wording and filter category.
const SERVING = {
  CAMPAIGN_STATUS_ENABLED: ["Campaign Enabled", "enabled"], CAMPAIGN_OUT_OF_BUDGET: ["Campaign Out of Budget", "out_of_budget"],
  CAMPAIGN_PAUSED: ["Campaign Paused", "paused"], CAMPAIGN_ARCHIVED: ["Campaign Archived", "archived"], ENDED: ["Campaign Ended", "ended"],
  CAMPAIGN_ENDED: ["Campaign Ended", "ended"], PENDING_START_DATE: ["Pending Start Date", "pending_start"], PENDING_REVIEW: ["Pending Review", "pending_review"],
  CAMPAIGN_INCOMPLETE: ["Campaign Incomplete", "incomplete"], ADVERTISER_PAYMENT_FAILURE: ["Payment Failure", "account_issue"],
  ACCOUNT_OUT_OF_BUDGET: ["Account Out of Budget", "out_of_budget"], PORTFOLIO_OUT_OF_BUDGET: ["Portfolio Out of Budget", "out_of_budget"],
  PORTFOLIO_ENDED: ["Portfolio Ended", "ended"], PORTFOLIO_PAUSED: ["Portfolio Paused", "paused"], PORTFOLIO_PENDING_START_DATE: ["Portfolio Pending Start", "pending_start"],
  PORTFOLIO_STATUS_ENABLED: ["Portfolio Enabled", "enabled"], PORTFOLIO_ARCHIVED: ["Portfolio Archived", "archived"],
  ADVERTISER_POLICING_PENDING_REVIEW: ["Pending Review", "pending_review"], ADVERTISER_POLICING_SUSPENDED: ["Account Suspended", "account_issue"],
  CAMPAIGN_REJECTED: ["Campaign Rejected", "rejected"], REJECTED: ["Rejected", "rejected"],
  AD_GROUP_STATUS_ENABLED: ["Ad Group Enabled", "enabled"], AD_GROUP_PAUSED: ["Ad Group Paused", "paused"], AD_GROUP_ARCHIVED: ["Ad Group Archived", "archived"],
  AD_GROUP_INCOMPLETE: ["Ad Group Incomplete", "incomplete"], AD_GROUP_POLICING_PENDING_REVIEW: ["Pending Review", "pending_review"],
  AD_GROUP_LOW_BID: ["Bid Below Minimum", "ads_not_delivering"], AD_GROUP_PENDING_REVIEW: ["Pending Review", "pending_review"],
  TARGETING_CLAUSE_STATUS_LIVE: ["Targeting Delivering", "enabled"], TARGETING_CLAUSE_PAUSED: ["Targeting Paused", "paused"],
  TARGETING_CLAUSE_ARCHIVED: ["Targeting Archived", "archived"], TARGETING_CLAUSE_POLICING_SUSPENDED: ["Targeting Suspended", "rejected"],
  TARGETING_CLAUSE_BLOCKED: ["Targeting Blocked", "ads_not_delivering"],
  AD_STATUS_LIVE: ["Ad Delivering", "enabled"], AD_PAUSED: ["Ad Paused", "paused"], AD_ARCHIVED: ["Ad Archived", "archived"],
  AD_POLICING_PENDING_REVIEW: ["Ad Pending Review", "pending_review"], AD_POLICING_SUSPENDED: ["Ad Rejected", "rejected"],
  AD_MISSING_DECORATION: ["Ad Not Delivering", "ads_not_delivering"], AD_MISSING_IMAGE: ["Ad Missing Image", "ads_not_delivering"],
  NOT_BUYABLE: ["Ad Not in Buy Box", "ads_not_delivering"], NOT_IN_BUYBOX: ["Ad Not in Buy Box", "ads_not_delivering"],
  NOT_IN_BUY_BOX: ["Ad Not in Buy Box", "ads_not_delivering"], OUT_OF_STOCK: ["Ad Out of Stock", "ads_not_delivering"],
  AD_OUT_OF_STOCK: ["Ad Out of Stock", "ads_not_delivering"], MISSING_IMAGE: ["Ad Missing Image", "ads_not_delivering"],
  LANDING_PAGE_NOT_AVAILABLE: ["Landing Page Not Available", "ads_not_delivering"], STATUS_UNAVAILABLE: ["Status Unavailable", "unknown"],
  ARCHIVED: ["Archived", "archived"], PAUSED: ["Paused", "paused"], ENABLED: ["Enabled", "enabled"],
};

export function servingLabel(code) {
  if (!code) return null;
  const known = SERVING[String(code).toUpperCase()];
  return known ? known[0] : title(String(code).replace(/_/g, " ").replace(/\bstatus\b/i, "").trim());
}

export function servingCategory(code) {
  if (!code) return "not_synced";
  const known = SERVING[String(code).toUpperCase()];
  if (known) return known[1];
  const c = String(code).toUpperCase();
  if (c.includes("OUT_OF_BUDGET")) return "out_of_budget";
  if (c.includes("PAUSED")) return "paused";
  if (c.includes("ARCHIVED")) return "archived";
  if (c.includes("ENDED")) return "ended";
  if (c.includes("PENDING")) return "pending_review";
  return "unknown";
}

export const SERVING_CATEGORIES = ["enabled", "out_of_budget", "paused", "ended", "pending_start", "pending_review", "incomplete", "ads_not_delivering", "rejected", "archived", "account_issue", "unknown", "not_synced"];

/** "Top of Search +15%, Product Page +10%", or null when none is set. */
export function placementText(placement) {
  if (!placement) return null;
  // In the order Amazon lists them, as the console shows them.
  const names = { top_of_search: "Top of Search", product_page: "Product Page", rest_of_search: "Rest of Search", home: "Home" };
  const order = placement.order?.length ? placement.order : ["top_of_search", "product_page", "rest_of_search", "home"];
  const parts = order.filter(k => placement[k]).map(k => `${names[k]} +${placement[k]}%`);
  return parts.length ? parts.join(", ") : null;
}

// Placement names in the placement reports -> the placement key the tools use.
export function placementKey(name) {
  const n = String(name || "").toLowerCase();
  if (n.startsWith("top of search")) return "top_of_search";
  if (n.startsWith("detail page") || n.startsWith("product page")) return "product_page";
  if (n.startsWith("home page") || n.startsWith("home")) return "home";
  if (n.includes("off-amazon") || n.includes("off amazon") || n.includes("amazon business")) return n.includes("off") ? "off_amazon" : "rest_of_search";
  if (n.startsWith("other on-amazon") || n.startsWith("rest of search") || n.startsWith("other")) return "rest_of_search";
  return "rest_of_search";
}

export const matchTypeLabel = m => ({ exact: "Exact", phrase: "Phrase", broad: "Broad", negative_exact: "Negative Exact", negative_phrase: "Negative Phrase" })[m] || (m ? title(m) : null);
