import { createAdsClient } from "../amazon/ads.js";
import { adsConfig } from "../config.js";
import { getDb, migrate } from "../db.js";
import { addDays, todayIn } from "../http.js";
import { createSpClient, hasSpCredentials, spConfig } from "../spapi/client.js";
import { ToolError } from "./protocol.js";

// What every tool call gets: the database, the Amazon clients and the profiles it may use. The
// real profile is Shaisab; the Ads test account (no ads served, nothing billed) is the only place
// the write tools can change anything. Profile IDs never leave the server: tools take and return
// the aliases "shaisab" and "test".

export const REAL = "shaisab";
export const TEST = "test";

export function profilesFrom(env) {
  const list = [];
  if (env.AMAZON_ADS_PROFILE_ID) {
    list.push({ profile_id: REAL, name: "Shaisab", marketplace: "US", country: "US", currency: "USD", timezone: env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles",
      type: "seller", account: "Scale PPC", test: false, amazonId: String(env.AMAZON_ADS_PROFILE_ID), sellingPartner: hasSpCredentials(env) });
  }
  if (env.AMAZON_ADS_TEST_PROFILE_ID) {
    list.push({ profile_id: TEST, name: "Ads test account", marketplace: "US", country: "US", currency: "USD", timezone: env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles",
      type: "vendor", account: "Scale PPC (test)", test: true, amazonId: String(env.AMAZON_ADS_TEST_PROFILE_ID), sellingPartner: false });
  }
  return list;
}

/** The public view of a profile: no Amazon IDs. */
export const publicProfile = profile => Object.fromEntries(Object.entries(profile).filter(([k]) => k !== "amazonId"));

/** `appOrigin` is the Scale PPC app's address, for links a person opens (such as change-set approval). */
export function createContext({ env = process.env, db, ads, sp, fetch, now = Date.now, actor = "Scale PPC MCP", appOrigin = env.APP_URL || null } = {}) {
  const profiles = profilesFrom(env);
  let database, adsClient, spClient;
  const ctx = {
    env,
    now,
    actor,
    appOrigin,
    profiles,
    async db() {
      // Calls share one pending migration; a failed one is forgotten so the next call tries again.
      database ??= migrate(db || getDb(env)).catch(err => {
        database = undefined;
        throw err;
      });
      return database;
    },
    ads() {
      adsClient ??= ads || createAdsClient(adsConfig(env), fetch ? { fetch } : undefined);
      return adsClient;
    },
    sp() {
      if (sp) return sp;
      if (!hasSpCredentials(env)) throw new ToolError("The Selling Partner API is not connected: SP_API_PROD_REFRESH_TOKEN and the production app's client ID and secret are needed.");
      spClient ??= createSpClient(spConfig(env), fetch ? { fetch } : undefined);
      return spClient;
    },
    /** A profile by alias (or its Amazon ID). Blank means the real profile, as an unset account_ref does. */
    profile(input, { required = false } = {}) {
      if (input == null || input === "") {
        if (required) throw new ToolError("profile_id is required. Call list-profiles first.");
        const real = profiles.find(p => !p.test);
        if (!real) throw new ToolError("Amazon Ads is not configured (AMAZON_ADS_PROFILE_ID).");
        return real;
      }
      const want = String(input).trim();
      const found = profiles.find(p => p.profile_id === want.toLowerCase() || p.amazonId === want || p.name.toLowerCase() === want.toLowerCase());
      if (!found) throw new ToolError(`Unknown profile "${want}". Use one of: ${profiles.map(p => p.profile_id).join(", ")} (from list-profiles).`);
      return found;
    },
    /** Only the US marketplace is connected. */
    country(input) {
      if (input != null && input !== "" && String(input).toUpperCase() !== "US") {
        throw new ToolError(`Only the US marketplace is connected; there is no data for ${input}.`);
      }
      return "US";
    },
    today(profile) {
      return todayIn(profile?.timezone || env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles", now());
    },
    yesterday(profile) {
      return addDays(ctx.today(profile), -1);
    },
    iso: () => new Date(now()).toISOString(),
  };
  return ctx;
}
