import { isSignedIn } from "../auth.js";
import { profilesFrom } from "./context.js";
import { originOf } from "./oauth.js";

// Pages a signed-in person uses beside the MCP connector: approving a change-set for the real
// profile (/api/approve), and seeing and revoking connector sign-ins (/api/connectors). Both need
// the app's session cookie, which a connector never has, so a connector can't approve its own
// change-set or keep itself connected. Form posts must come from the app's own pages.

const escapeHtml = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const page = (title, body, status = 200) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}pre{background:#f5f5f7;padding:.8rem;overflow:auto;font-size:.85rem;max-height:28rem}
button{padding:.6rem 1.2rem;font-size:1rem}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.4rem;border-bottom:1px solid #ddd}.muted{color:#666;font-size:.9rem}.err{color:#b00020}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

const signInFirst = () => page("Sign in first", `<p>Sign in to Scale PPC in this browser, then open this page again.</p><p><a href="/Identity/Login">Sign in</a></p>`, 401);

/** A post from another site (or no sign-in) gets nothing done. */
function refuse(request, env) {
  if (!env.SESSION_SECRET || !isSignedIn(request, env.SESSION_SECRET)) return signInFirst();
  const origin = request.headers.get("origin");
  if (request.method === "POST" && origin && origin !== originOf(request)) return page("Not allowed", "<p class=\"err\">This form must be sent from Scale PPC itself.</p>", 403);
  return null;
}

const ACTION = { preview: "apply", applied: "undo" };

/**
 * GET shows a change-set and what approving it allows; POST approves it for that action. `db` may be
 * a function giving the database, called only once the request is signed in.
 */
export async function approvalPage(request, { env = process.env, db: given, now = Date.now } = {}) {
  const denied = refuse(request, env);
  if (denied) return denied;
  const db = typeof given === "function" ? await given() : given;
  const params = request.method === "POST" ? new URLSearchParams(await request.text()) : new URL(request.url).searchParams;
  const id = params.get("change_set_id") || "";
  const { rows } = await db.execute({ sql: "SELECT * FROM mcp_change_sets WHERE id = ?", args: [id] });
  const set = rows[0];
  if (!set) return page("Change-set not found", "<p>No change-set has this id.</p>", 404);
  const profile = profilesFrom(env).find(p => p.amazonId === set.profile_id);
  const action = ACTION[set.status];
  if (!action) return page("Nothing to approve", `<p>This change-set is ${escapeHtml(set.status)}, so there is nothing to approve.</p>`, 409);
  if (request.method === "POST") {
    // Approves only the action the person saw: the set must still be in the state the page showed.
    if (params.get("action") !== action) return page("Changed since you looked", "<p>This change-set moved on since the page was shown. Open the link again.</p>", 409);
    const done = await db.execute({ sql: "UPDATE mcp_change_sets SET approved_at = ?, approved_for = ? WHERE id = ? AND status = ?", args: [new Date(now()).toISOString(), action, id, set.status] });
    if (!done.rowsAffected) return page("Changed since you looked", "<p>This change-set moved on since the page was shown. Open the link again.</p>", 409);
    return page("Approved", `<p>You approved ${action === "apply" ? "applying" : "undoing"} this change-set. Tell the assistant to run ${action === "apply" ? "apply_change_set" : "undo_change_set"} again.</p>`);
  }
  const approved = set.approved_at && set.approved_for === action;
  const items = JSON.parse(action === "undo" ? set.result || "[]" : set.items);
  const json = v => escapeHtml(JSON.stringify(v, null, 2));
  const withoutIndex = list => list.map(i => Object.fromEntries(Object.entries(i).filter(([k]) => k !== "_i")));
  // A rule package's items are its plan: every definition and every assignment, each listed in full.
  const listed = Array.isArray(items)
    ? `<h2>${items.length} item(s)</h2><p class="muted">Every item is listed: approving covers all of them.</p><pre>${json(withoutIndex(items))}</pre>`
    : `<p class="muted">Every change in the package is listed: approving covers all of it.</p>
<h2>${(items.definitions || []).length} definition(s)</h2><pre>${json(items.definitions || [])}</pre>
<h2>${(items.assignments || []).length} assignment(s)</h2><pre>${json(items.assignments || [])}</pre>
${(items.removedWithDeletedRules || []).length ? `<h2>${items.removedWithDeletedRules.length} assignment(s) removed with deleted rules</h2><p class="muted">Deleting a rule removes every assignment of it, in every ad group, including these not listed above.</p><pre>${json(items.removedWithDeletedRules)}</pre>` : ""}`;
  return page(action === "apply" ? "Approve this change-set?" : "Approve undoing this change-set?", `
<p><strong>${escapeHtml(set.kind.replace(/_/g, " "))}</strong> for ${escapeHtml(profile?.name || "an unknown account")}, previewed ${escapeHtml(set.created_at.slice(0, 16).replace("T", " "))} UTC${action === "undo" ? `, applied ${escapeHtml((set.applied_at || "").slice(0, 16).replace("T", " "))} UTC` : ""}.</p>
<p class="muted">The assistant made this preview through the MCP connector. ${action === "apply" ? "Applying it changes the values below." : "Undoing it puts back the values from before the apply."} Nothing happens until it runs ${action === "apply" ? "apply_change_set" : "undo_change_set"} after you approve.</p>
<h2>Summary</h2><pre>${escapeHtml(JSON.stringify(JSON.parse(set.summary || "{}"), null, 2))}</pre>
${listed}
${approved ? "<p>Already approved.</p>" : `<form method="post" action="/api/approve"><input type="hidden" name="change_set_id" value="${escapeHtml(id)}"><input type="hidden" name="action" value="${action}"><button type="submit">Approve ${action === "apply" ? "applying" : "undoing"}</button></form>`}`);
}

/** GET lists the connector sign-ins still active; POST revokes one. `grants` may be a function, as `db` above. */
export async function connectorsPage(request, { env = process.env, now = Date.now, grants: given } = {}) {
  const denied = refuse(request, env);
  if (denied) return denied;
  const grants = typeof given === "function" ? await given() : given;
  let note = "";
  if (request.method === "POST") {
    const family = new URLSearchParams(await request.text()).get("family") || "";
    note = (await grants.revoke(family)) ? "<p>Revoked. That connector has to connect again.</p>" : "<p class=\"err\">No active sign-in with that id.</p>";
  }
  const at = s => new Date(Number(s) * 1000).toISOString().slice(0, 16).replace("T", " ");
  const list = await grants.active();
  return page("Connected apps", `${note}
<p class="muted">Each row is an app connected to the Scale PPC MCP server with the app password. Revoking one stops its tokens at once; changing the app password stops them all.</p>
${list.length ? `<table><tr><th>App</th><th>Connected (UTC)</th><th>Last refreshed (UTC)</th><th></th></tr>${list.map(g => `<tr><td>${escapeHtml(g.client_name || "Unnamed app")}</td><td>${at(g.created_at)}</td><td>${at(g.last_used_at)}</td>
<td><form method="post" action="/api/connectors"><input type="hidden" name="family" value="${escapeHtml(g.family)}"><button type="submit">Revoke</button></form></td></tr>`).join("")}</table>` : "<p>No connected apps.</p>"}
<p class="muted">Checked ${escapeHtml(new Date(now()).toISOString().slice(0, 16).replace("T", " "))} UTC.</p>`);
}
