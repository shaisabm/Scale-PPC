# Project rules

Scale PPC is a static web app with Vercel Functions behind it. `app/build.mjs` copies `app/src/` to `app/dist/`, which Vercel serves; `api/` holds the functions that serve live data.

## Code layout

- `app/src/*.js` are classic browser scripts (IIFEs sharing `window.SP`, no imports or exports). `app/src/index.html` loads them in order: `core.js`, `sales.js`, `products.js`, `ads.js`, `more.js`, `account.js`, `optimizer.js`, `app.js`.
- Types for the shared globals live in `app/types/globals.d.ts`.
- `app/dist/` is build output and is gitignored. Never edit or commit it.
- Most pages still show invented sample data (`SP.period`, `SP.PRODUCTS` and per-page constants). A page with live data defines `load()`, which `route()` in `app.js` awaits before calling `render(data)` and `wire(root, data)`. It fetches through `SP.api.get/post`, which sends a signed-out person to `/Identity/Login`. So far only `/Ads/AdvertisingTrend` is live.
- `app/build.mjs` writes `window.SP_ENV` (Vercel's `VERCEL_ENV`, or `development` outside Vercel) into every page. Production always uses the real account. Preview deployments and local development start on sample data and show a "Real data" switch in the top bar (`SP.usesRealData()`, remembered in `localStorage` as `sp-data-source`). A live page's `load()` returns sample data in the API's shape while the switch is off, so it needs no sign-in.
- `api/` are Vercel Functions using the Web signature (`export async function GET(request)` returning a `Response`). Shared server code lives in `server/`: `amazon/` (Login with Amazon tokens and the Ads client), `ads/` (sync and queries), `spapi/` (the Selling Partner API client and sync), `mcp/` (the Scale PPC MCP server), `auth.js`, `db.js` (Turso) and `http.js`. ES modules, no build step.
- `api/[route].js` serves every single-segment route: sign-in (`/api/login`, `/api/logout`, `/api/session`), the remote MCP server (`/api/mcp`) and its OAuth endpoints (`/api/authorize`, `/api/token`, `/api/register`, and `/.well-known/*`, rewritten to it in `vercel.json`).
- `scripts/` are local tools; `tests/` are the Vitest suites.

## Hosting

- The site also runs self-hosted on Coolify (Oracle VM), built from `Dockerfile`. `server/standalone.js` stands in for Vercel there: it serves `app/dist`, calls the `api/` functions at the paths Vercel gives them (a file beats a `[dynamic]` segment), applies `vercel.json`'s `rewrites`, and runs the scheduled jobs in `crons.json` (UTC, production only, with `CRON_SECRET`). The jobs stay out of `vercel.json` on purpose, so Vercel never schedules them and the sync runs once: add a new job to `crons.json`, never to `vercel.json`.
- Coolify sets `VERCEL_ENV=production` as both a build and a runtime variable, so the build marks pages `production` and the Amazon write guards behave as on Vercel production. A container without it builds as `development`.
- To run the same server locally: `cd app && npm run build && cd .. && node --env-file=.env.local server/standalone.js` (port 3000).

## Commands

In `app/`:

- `npm ci`: install dependencies
- `npm run build`: write `dist/` (Vercel runs `cd app && npm run build`)
- `npm run lint`: ESLint for `app/`
- `npm run typecheck`: TypeScript check

At the repo root:

- `npm ci`: install server and test dependencies
- `npm test`: Vitest, server and app tests
- `npm run lint`: ESLint for `api/`, `server/`, `scripts/` and `tests/`
- `npm run sync:ads`: run the Amazon Ads sync from this machine with `.env.local` (reads only; waits up to 10 minutes for Amazon's reports)
- `npm run sync:sp`: run the Selling Partner API sync from this machine (reads only). Amazon allows about one report request and one download a minute, so a 90-day backfill takes a couple of hours
- `npm run -s mcp`: the Scale PPC MCP server over stdio, for an MCP client on this machine
- `npm run import:ranks -- file.csv`: import organic rank checks from a rank tracker's CSV export

CI (`.github/workflows/ci.yml`) runs Lint (both configs), Typecheck and Test on every PR.

## Amazon APIs

- **Agents only read from the real profile Shaisab. They never write to it.** That holds for the Amazon Ads API, the SP-API production app and any other route, such as the deployed app's UI: no creating, changing, pausing or deleting campaigns, keywords, bids, budgets, listings, prices or anything else. When a task needs a write, do it in a sandbox, test or demo account, such as the SP-API sandbox (`sandbox.sellingpartnerapi-*.amazon.com`) or an Amazon Ads test account.
- Amazon Ads has no separate sandbox host. The old `advertising-api-test.amazon.com` is retired and returns 503. Ads test accounts run on the production hosts (`advertising-api.amazon.com`, `advertising-api-eu.amazon.com`, `advertising-api-fe.amazon.com`), don't serve ads and don't bill. Only write there when the `Amazon-Advertising-API-Scope` header is a test account's profile ID, meaning its `accountInfo.id` matches an `id` from `GET /testAccounts`.
- Creating Ads test accounts (`POST /testAccounts`, type `VENDOR` or `AUTHOR`) needs a refresh token from a separate Amazon login that manages no real ad accounts, granted `advertising::campaign_management` and `advertising::test:create_account`. Amazon blocks test-account creation for logins that manage real ad accounts, including the one behind `AMAZON_ADS_REFRESH_TOKEN`.
- The test login (`AMAZON_ADS_TEST_REFRESH_TOKEN`) has one US `VENDOR` test account: profile ID `1929247901688721`, `accountInfo.id` `ENTITY3DXOXTNJGU62E`. It has no products (no vendor code). `GET /testAccounts?requestId=…` returns a single object, not the list the docs show.
- Writes to the real profile are for the app's human users, in production.
- Send every Amazon Ads call through `createAdsClient` in `server/amazon/ads.js`. Its write guard (`assertAllowed`) lets reads through (GETs, report requests, the `/product/metadata` lookup, `/list` endpoints) and allows a write only on the test profile, or on the real profile when `VERCEL_ENV` is `production` and the caller passes `humanApproved`. Never bypass or loosen it.
- The real profile's seller ID and its Ads profile ID (`AMAZON_ADS_PROFILE_ID`, the US seller profile) are sensitive. Never write them in code, comments, docs, commits, PRs, logs or messages. Call the profile Shaisab.
- Ads data flow: `/api/sync/ads` requests daily reports (Sponsored Products per advertised ASIN for 90 days, Sponsored Brands and Sponsored Display per campaign for 60 days, which is as far back as Amazon keeps them), waits for them, and stores them in Turso (`ads_daily`, `ads_synced_days`, `ads_report_requests`). Missing days are fetched once. The last 14 days are refreshed hourly (once 30 minutes old), and the day that just left that window is refreshed once it is 30 minutes old. The Coolify server calls it every hour at `:00` UTC (`crons.json`); signed-in people can also POST to it ("Sync now"). Pages read from Turso through `/api/ads/trend`, never from Amazon directly.
- The word insight ("Missing good Word In Title") and the Main words page (`/Ads/MainKeywords`) split the stored search terms into words on spaces and add them up per product set and ad type, through `/api/ads/search-terms` with `view=word-insight` (one card page) or `view=words` (grouped by product, each word with its search terms). A word is in the title when every product the row names has it in its title.
- `api/` holds 10 functions; the Hobby plan allows 12, so new data goes through an existing route rather than a new file where it can.
- Sponsored Products reports also store 14-day attribution (`orders14`, `units14`, `sales14`) and Sponsored Display reports click-only attribution (`orders_click`, `units_click`, `sales_click`) next to the console's columns, which the pages keep using. The MCP tools use the 14-day figures, as other Amazon Ads tools report them, except for placements, whose 14-day figures Amazon under-reports. The sync fetches again any stored day whose rows lack them (`refetchDates`).
- The keyword insights ("Keywords with 0 Sales" and "Keywords with High ACOS", each a `filterId` with its own saved settings) read the daily targeting reports (`SP_TARGETING` for 90 days, `SB_TARGETING` and `SD_TARGETING` for 60 days), which the same sync stores in `ads_targets_daily`, through `/api/ads/keywords`. Each keyword's current bid comes from the ads lists the sync reads (`ads_keyword_bids`, next to `ads_keyword_states`), else the bid last reported. Each keyword's product is what its ad group advertised: Sponsored Products through `ads_daily`, Sponsored Brands through `ads_search_product_history`, and Sponsored Display through its current product ads list (`ads_sd_product_ads`), since its reports name no product.
- The Advertising trend page's first table adds up every ad type and matches the Ads console's Performance chart when the console shows all campaigns. The console can hide paused or archived campaigns through its status filter, and those still count here for the days they ran.
- Send every Selling Partner API call through `createSpClient` in `server/spapi/client.js`. Its guard (`assertSpAllowed`) lets the production app read (GETs, report requests, fee estimates) and allows anything else only on the sandbox. It also strips seller and merchant IDs from every answer. Never bypass or loosen it.
- Every `/api` route that returns account data must start with `requireUser` from `server/auth.js`. Sign-in is one shared password (`APP_PASSWORD`) and a signed `sp_session` cookie. The MCP endpoint instead takes an OAuth access token, issued after the same password on `/api/authorize` and signed with `SESSION_SECRET`.
- Credentials are environment variables in `.env.local` (gitignored) and on the Vercel project `scale-insights` (Secrets in Production and Preview, plain encrypted variables in Development). `.env.example` lists the names:
  - `SP_API_SANDBOX_CLIENT_ID`, `SP_API_SANDBOX_CLIENT_SECRET`, `SP_API_SANDBOX_REFRESH_TOKEN`: SP-API sandbox app
  - `SP_API_PROD_CLIENT_ID`, `SP_API_PROD_CLIENT_SECRET`, `SP_API_PROD_REFRESH_TOKEN`: SP-API production app, authorized on Shaisab (reads only)
  - `AMAZON_ADS_CLIENT_ID`, `AMAZON_ADS_CLIENT_SECRET`, `AMAZON_ADS_REFRESH_TOKEN`: Amazon Ads API
  - `AMAZON_ADS_TEST_REFRESH_TOKEN`: Amazon Ads API, separate test login that manages no real ad accounts. Use it for creating and writing to Ads test accounts.
  - `AMAZON_ADS_PROFILE_ID`: the real US profile (reads only). `AMAZON_ADS_TEST_PROFILE_ID`: the test account's profile.
  - `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`: the Turso database `scale-insights-database`, added on Vercel by the Turso integration
  - `APP_PASSWORD`: the sign-in password, a readable (not Secret) variable on Vercel so the owner can look it up. `SESSION_SECRET` signs session cookies. `CRON_SECRET` authenticates the scheduled sync (`crons.json`) and is set on Coolify production only.
- They are server-side secrets. Read them only in server code (`api/`, `server/`, `scripts/`), never in `app/src/`, which is copied to `app/dist/` and served publicly.
- Never print or commit credential values. `vercel env pull` rewrites `.env.local` from the Development variables.

## Scale PPC MCP

- The MCP server (`server/mcp/`) exposes 87 tools: AdBadger-style table and write tools (kebab-case names such as `get-campaigns`, `pause-keyword`) and Scale Insights-style decision tools (snake_case names such as `get_executive_brief`, `propose_bid_changes`). `server/mcp/server.js` lists them; `tools/` holds them by area and `lib/` the shared parts (dates, metrics, the filter and sort engine, Amazon entity lists cached in `mcp_entities`, change history, product economics, series).
- It runs over stdio (`npm run -s mcp`) and over HTTP at `/api/mcp` (stateless Streamable HTTP, JSON answers). A web MCP client adds the HTTP one as a custom connector: dynamic client registration, PKCE and the app password, storing only used authorization codes (`mcp_oauth_codes`), used refresh tokens (`mcp_oauth_refresh`, each works once) and revoked sign-ins (`mcp_oauth_revoked`: a refresh token presented twice revokes its sign-in) and each sign-in (`mcp_oauth_grants`). A signed-in person lists and revokes connected apps at `/api/connectors`; changing `APP_PASSWORD` signs every connector out.
- Tools take the profile aliases `shaisab` and `test` and never return Amazon profile IDs. Write tools (state, bids, budgets, placements, negatives, `apply_change_set`, `undo_change_set`) refuse Shaisab before any request and only change the Ads test account, whose guard check in `createAdsClient` still applies. Product costs and automation rules are Scale PPC's own data in Turso. Applying or undoing a change-set for Shaisab (product costs, rule packages) needs a signed-in person's approval at `/api/approve`, which the connector can't give; apply and undo claim the change-set first, so overlapping calls can't both run, and record each item's progress (`mcp_change_items`), so a cut-off call is finished from those records; a rule package is saved in one transaction, and refused if the rules or assignments it changes were edited since its preview.
- Seller Central data comes from the SP-API sync (`server/spapi/sync.js`): Sales and Traffic per child ASIN (daily, weekly, monthly), Search Query Performance (weekly, monthly) and snapshots of FBA stock, catalog, Best Seller Rank, price and fees (refreshed hourly when 30 minutes old). The hourly cron runs a full pass after the Ads sync. Organic ranks only come from `npm run import:ranks`.

## Commits and pull requests

- Commit only as the repo-local git identity (Shaisab Mistry, already set in `.git/config`). No co-authors.
- No `Co-Authored-By` trailers, no "Generated with ..." lines, and no mention of the tools or assistants used to make a change. This applies to commit messages, PR titles and bodies, branch names, code comments and committed files.
- Every change goes through a branch and a PR into `main`. Never commit to or push `main` directly. The `main` ruleset rejects direct and force pushes and requires a PR whose review threads are all resolved, with a successful Coolify preview deployment (GitHub environment `scale-ppc (preview)`). Coolify builds that preview from the PR branch's `Dockerfile` and comments on the PR with the result, so a branch made before the `Dockerfile` landed needs `main` merged in first. PRs from forks get no preview, and the ruleset has no bypass list, so merging one means turning that rule off first. No status checks are required, so confirm that CI passes before merging.
- Keep `.claude/` out of commits. It is excluded locally through `.git/info/exclude`.

## Tests

- Every change to app code ships with unit tests for the new or changed behavior, in the same PR. They must pass locally and in CI before the PR goes up.
- A bug fix includes a test that fails without the fix.
- If a change has nothing unit-testable (CI config, docs, pure renames), say so in the PR description.
- Tests use Vitest (`npm test` at the repo root). Server tests run in Node; `tests/server/` uses in-memory libSQL databases (`createClient({ url: ":memory:" })`) and fake Amazon clients, never the real APIs. App tests start with `// @vitest-environment happy-dom` and use `tests/app/load-app.js`, which loads the `app/src` scripts in `index.html` order, stubs `fetch` and records `location.assign`.

## GitHub access

- `origin` is SSH. Pushes authenticate as `shaisabm` through the repo-local `core.sshCommand`. Don't change global git or gh config for this repo.
- The globally active gh account can't see this private repo and should stay active. Pass a token per command instead of switching accounts:

  ```bash
  GH_TOKEN="$(gh auth token --hostname github.com --user shaisabm)" gh pr create ...
  ```

## Branch-switch trap

The first commit (`48b3f72`) still tracks `agent-session.jsonl`, `build-activity.log`, `app/dist/`, `inbox/` and `.idea/`, which are now gitignored live files. Checking out that commit overwrites them, and moving forward again deletes them. Never check it out.

To update local `main`, run this from a branch where those files are already untracked:

```bash
git fetch origin && git branch -f main origin/main && git switch main
```
