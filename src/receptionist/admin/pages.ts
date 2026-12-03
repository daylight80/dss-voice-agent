/**
 * Grant's pages. The only way in is an emailed link to ADMIN_EMAIL; every
 * change is a POST with a CSRF token and an audit entry.
 */

import express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import { formatLondonDateTime } from "../../london-time.js";
import { createMagicLink } from "../approval/tokens.js";
import { consumeAdminLink, csrfMatches, readAdminSession, startAdminSession } from "../onboarding/session.js";
import { PLANS, type PlanKey } from "../plans.js";
import { html, Markup, sendDocument, sendPage } from "../web/html.js";
import { ACTIONS, type AdminDeps } from "./actions.js";
import { exportCaller } from "./jobs.js";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const when = (at: Date | null) => {
  if (!at) return "";
  const { date, time } = formatLondonDateTime(at);
  return `${date}, ${time}`;
};

const table = (head: string[], rows: unknown[][]) =>
  rows.length
    ? html`<div class="scroll"><table><tr>${head.map((h) => html`<th>${h}</th>`)}</tr>
${rows.map((row) => html`<tr>${row.map((cell) => html`<td>${cell instanceof Markup ? cell : String(cell ?? "")}</td>`)}</tr>`)}
</table></div>`
    : html`<p>None.</p>`;

function banner(deps: AdminDeps) {
  const test = /^(sk|rk)_test_/.test(deps.billing.secretKey);
  return html`${deps.release.dryRun && html`<p class="error">PROVISIONING IS A DRY RUN: no numbers are bought and no calls are made.</p>`}
${test && html`<p class="error">STRIPE IS IN TEST MODE.</p>`}`;
}

async function listPage(deps: AdminDeps) {
  const result = await deps.pool.query(
    `select c.id, c.school_name, c.contact_email, c.plan, c.status,
            (select e164 from client_numbers where client_id = c.id and released_at is null limit 1) as number,
            (select used_minutes || ' of ' || allowance_minutes from usage_periods
              where client_id = c.id and period_start <= $1 and period_end > $1 limit 1) as minutes,
            (select max(started_at) from calls where client_id = c.id) as last_call,
            (select string_agg(dualcontrol_status || ' ' || n, ', ') from
              (select dualcontrol_status, count(*) as n from leads where client_id = c.id group by 1) d) as dualcontrol
       from clients c order by c.created_at desc`,
    [deps.now()],
  );
  return html`${banner(deps)}
${table(["School", "Plan", "Status", "Number", "Minutes", "Last call", "DualControl"], result.rows.map((c) => [
    html`<a href="/amber/admin/client/${c.id}">${c.school_name ?? c.contact_email}</a>`,
    PLANS[c.plan as PlanKey].name, c.status, c.number, c.minutes, when(c.last_call), c.dualcontrol,
  ]))}
<h2>Settings in effect</h2>
${table(["Setting", "Value"], [
    ["TOPUP_PRICES_CONFIRMED", deps.billing.topupPricesConfirmed],
    ["TOPUP_ROLLOVER", deps.billing.topupRollover],
    ["CAP_BEHAVIOUR", deps.capBehaviour],
    ["NUMBER_TYPE", deps.release.numberType],
    ["PROVISIONING_DRY_RUN", deps.release.dryRun],
  ])}`;
}

/** shortcut: lines added and removed, not their order; use a real diff if scripts get long enough to need one. */
function changes(before: string, after: string): string {
  const old = new Set(before.split("\n"));
  const now = new Set(after.split("\n"));
  return [
    ...[...old].filter((line) => !now.has(line)).map((line) => `- ${line}`),
    ...[...now].filter((line) => !old.has(line)).map((line) => `+ ${line}`),
  ].join("\n") || "No change.";
}

async function clientPage(deps: AdminDeps, clientId: string, csrf: string, notice: string) {
  const query = async (sql: string) => (await deps.pool.query(sql, [clientId])).rows;
  const client = (await query(
    `select *, dualcontrol_form_key_enc is not null as has_key from clients where id = $1`))[0];
  if (!client) return undefined;
  const numbers = await query("select e164, status, release_after, released_at from client_numbers where client_id = $1");
  const scripts = await query(
    "select version, greeting, instructions, approved_at from script_versions where client_id = $1 order by version desc limit 2");
  const steps = await query(
    "select step, status, attempts, error, updated_at from provisioning_steps where client_id = $1 order by updated_at");
  const periods = await query(
    "select period_start, period_end, used_minutes, allowance_minutes from usage_periods where client_id = $1 order by period_start desc limit 6");
  const topups = await query(
    "select purchased_at, minutes, minutes_remaining, expires_at from topups where client_id = $1 order by purchased_at desc limit 20");
  // shortcut: the newest 50 only; add paging if a school ever has more worth reading.
  const calls = await query(
    "select started_at, from_e164, is_test, duration_seconds, outcome, summary, transcript from calls where client_id = $1 order by started_at desc limit 50");
  const leads = await query(
    "select created_at, type, name, phone, is_test, emailed_at, email_attempts, dualcontrol_status from leads where client_id = $1 order by created_at desc limit 50");

  const form = (action: string, label: string, fields: Markup | false = false, secondary = true) => html`<form method="post" action="/amber/admin/client/${clientId}/${action}">
<input type="hidden" name="csrf" value="${csrf}">${fields}
<button type="submit" class="${secondary ? "secondary" : ""}">${label}</button></form>`;
  const confirm = html`<label class="tick"><input type="checkbox" name="confirm" value="yes">I am sure</label>`;
  const live = ["active", "paused", "payment_failed", "cancelling"].includes(client.status);

  return html`${banner(deps)}
${notice && html`<p class="preview">${notice}</p>`}
<p><a href="/amber/admin">All clients</a></p>
<dl>${([
    ["Status", client.status], ["Plan", PLANS[client.plan as PlanKey].name], ["Contact", `${client.contact_name ?? ""} ${client.contact_email}`],
    ["Enquiries to", client.notify_emails.join(", ")], ["Transfer number", client.transfer_number ?? "None"], ["Assistant", client.assistant_name ?? "Not yet"],
    ["DualControl key", client.has_key ? "Saved" : "None"],
    ["Number", numbers.map((n) => `${n.e164} (${n.status}${n.release_after && !n.released_at ? `, release after ${when(n.release_after)}` : ""})`).join(", ") || "None"],
  ] as const).map(([term, text]) => html`<dt>${term}</dt><dd>${text}</dd>`)}</dl>
${client.status === "awaiting_approval" && html`<h2>Decision</h2>
${form("approve", "Approve", false, false)}
${form("changes", "Request changes", html`<label for="note">Note to the school</label><textarea id="note" name="note" rows="3" maxlength="1000"></textarea>`)}
${form("reject", "Reject")}`}

<h2>Set-up steps</h2>
${table(["Step", "Status", "Tries", "Error", "When"], steps.map((s) => [s.step, s.status, s.attempts, s.error, when(s.updated_at)]))}
${["provisioning", "provisioning_blocked"].includes(client.status) && form("retry", "Retry")}
${["testing", "awaiting_approval", "provisioning_blocked"].includes(client.status) && form("test_again", "Run the test call again")}
${["onboarding", "provisioning"].includes(client.status) && form("setup_link", "Email a new set-up link")}

<h2>Script</h2>
${scripts[0] ? html`<p>Version ${scripts[0].version}${scripts[0].approved_at ? `, approved ${when(scripts[0].approved_at)}` : ", not approved"}</p>
<details><summary>Full script</summary><pre>${scripts[0].greeting}\n\n${scripts[0].instructions}</pre></details>
${scripts[1] && html`<details><summary>Changes since version ${scripts[1].version}</summary><pre>${changes(
    `${scripts[1].greeting}\n${scripts[1].instructions}`, `${scripts[0].greeting}\n${scripts[0].instructions}`)}</pre></details>`}` : html`<p>None yet.</p>`}
<details><summary>Facts</summary>
${client.school_name ? form("facts", "Save facts and rebuild the script",
    html`<label for="facts">Facts (JSON)</label><textarea id="facts" name="facts" rows="16">${JSON.stringify(client.facts, null, 2)}</textarea>`)
    : html`<p>Not submitted yet.</p>`}
</details>

<h2>Minutes</h2>
${table(["From", "To", "Used", "Allowance"], periods.map((p) => [when(p.period_start), when(p.period_end), p.used_minutes, p.allowance_minutes]))}
${table(["Top-up bought", "Minutes", "Left", "Expires"], topups.map((t) => [when(t.purchased_at), t.minutes, t.minutes_remaining, when(t.expires_at)]))}

<h2>Calls</h2>
${table(["When", "From", "Seconds", "Outcome", "Transcript"], calls.map((k) => [
    `${when(k.started_at)}${k.is_test ? " (test)" : ""}`, k.from_e164, k.duration_seconds, k.outcome,
    html`<details><summary>Show</summary><pre>${k.summary ?? ""}\n\n${(k.transcript ?? []).join("\n")}</pre></details>`,
  ]))}

<h2>Enquiries</h2>
${table(["When", "Type", "Name", "Phone", "Email", "DualControl"], leads.map((l) => [
    when(l.created_at), l.type, l.name, l.phone,
    l.is_test ? "Test" : l.emailed_at ? "Sent" : `NOT SENT (${l.email_attempts} tries)`, l.dualcontrol_status,
  ]))}
${leads.some((l) => !l.emailed_at && !l.is_test) && form("resend_leads", "Send the unsent enquiries")}

<h2>Actions</h2>
${live && client.status !== "paused" && form("pause", "Pause")}
${client.status === "paused" && form("resume", "Resume")}
${client.status === "active" && form("welcome", "Send the welcome email again")}
${form("dualcontrol", "Save DualControl key", html`<label for="key">New DualControl form key or Webhook address</label>
<input type="password" id="key" name="key" maxlength="300" autocomplete="off">
<label class="tick"><input type="checkbox" name="remove" value="yes">Remove the saved key</label>`)}
${live && client.status !== "cancelling" && form("cancel", "Cancel at period end", confirm)}

<h2>A caller's data</h2>
<form method="post" action="/amber/admin/client/${clientId}/export">
<input type="hidden" name="csrf" value="${csrf}">
<label for="export_number">Caller's number</label><input id="export_number" name="number" required>
<button type="submit" class="secondary">Download their data</button></form>
${form("erase_caller", "Erase their data", html`<label for="erase_number">Caller's number</label><input id="erase_number" name="number" required>${confirm}`)}

${["closed", "rejected"].includes(client.status) && html`<h2>Closing down</h2>
${form("teardown", "Release the number now", confirm)}
${client.status === "closed" && form("erase_client", "Erase this client's data", confirm)}`}`;
}

export function createAdminRouter(deps: AdminDeps): express.Router {
  const router = express.Router();
  const { pool, billing } = deps;
  const limiter = createRateLimiter([
    { windowMs: 60_000, max: 30 },
    { windowMs: 3_600_000, max: 300 },
  ]);
  const linkLimiter = createRateLimiter([
    { windowMs: 60_000, max: 2 },
    { windowMs: 3_600_000, max: 6 },
  ]);
  const form = express.urlencoded({ extended: false, limit: "60kb" });

  const page =
    (run: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
    (req, res) => {
      const decision = limiter.allow(req.ip ?? "unknown");
      if (!decision.ok) {
        res.set("Retry-After", String(decision.retryAfterSeconds));
        sendPage(res, 429, "Please wait", "Too many requests. Try again in a few minutes.");
        return;
      }
      run(req, res).catch((err: unknown) => {
        console.error("[admin] page failed", (err as Error).message);
        if (!res.headersSent) sendPage(res, 500, "Something went wrong", "Please try again.");
      });
    };

  const signInPage = (res: express.Response, status: number) =>
    sendDocument(res, status, "Admin sign-in", html`<p>A one-time link is sent to the admin email address.</p>
<form method="post" action="/amber/admin/login"><button type="submit">Email me a link</button></form>`);

  const session = (req: express.Request) => readAdminSession(req, pool, billing.sessionSecret, deps.now());

  router.get("/amber/admin/login", page(async (_req, res) => signInPage(res, 200)));

  router.post("/amber/admin/login", page(async (_req, res) => {
    // One budget for everyone, so nobody can fill the inbox by changing address.
    if (billing.adminEmail && linkLimiter.allow("admin").ok) {
      const token = await createMagicLink(pool, null, "admin", new Date(deps.now().getTime() + 15 * 60_000));
      await deps.sendEmail({
        clientId: "admin", to: billing.adminEmail, copyGrant: false, subject: "Amber admin sign-in",
        text: `Sign in:\n${billing.publicBaseUrl}/amber/admin/magic?t=${token}\n\nThe link works once and lasts 15 minutes. Ignore this if you did not ask for it.`,
      });
    }
    sendPage(res, 200, "Check your email", "If admin sign-in is set up, a link is on its way.");
  }));

  // Opening the link does not use it, because email scanners open links.
  router.get("/amber/admin/magic", page(async (req, res) => {
    sendDocument(res, 200, "Admin sign-in", html`<form method="post" action="/amber/admin/magic">
<input type="hidden" name="t" value="${String(req.query.t ?? "")}"><button type="submit">Continue</button></form>`);
  }));

  router.post("/amber/admin/magic", form, page(async (req, res) => {
    if (!(await consumeAdminLink(pool, String(req.body?.t ?? ""), deps.now()))) {
      sendPage(res, 401, "That link does not work", "It has expired or been used. Ask for a new one.");
      return;
    }
    await startAdminSession(res, pool, billing.sessionSecret, deps.now());
    res.redirect(303, "/amber/admin");
  }));

  router.get("/amber/admin", page(async (req, res) => {
    if (!(await session(req))) return signInPage(res, 401);
    sendDocument(res, 200, "Clients", await listPage(deps), { wide: true });
  }));

  const show = async (res: express.Response, clientId: string, csrf: string, notice = "") => {
    const content = UUID.test(clientId) ? await clientPage(deps, clientId, csrf, notice) : undefined;
    if (!content) return sendPage(res, 404, "Not found", "There is no such client.");
    sendDocument(res, 200, "Client", content, { wide: true });
  };

  router.get("/amber/admin/client/:id", page(async (req, res) => {
    const who = await session(req);
    if (!who) return signInPage(res, 401);
    await show(res, String(req.params.id), who.csrf);
  }));

  router.post("/amber/admin/client/:id/:action", form, page(async (req, res) => {
    const who = await session(req);
    if (!who) return signInPage(res, 401);
    if (!csrfMatches(who, req.body?.csrf)) {
      sendPage(res, 403, "That page had expired", "Go back, reload and try again.");
      return;
    }
    const clientId = String(req.params.id);
    const name = String(req.params.action);
    const known = UUID.test(clientId) && (await pool.query("select 1 from clients where id = $1", [clientId])).rowCount;
    if (!known) return sendPage(res, 404, "Not found", "There is no such client.");

    if (name === "export") {
      const data = await exportCaller(pool, clientId, String(req.body.number ?? "")).catch(() => undefined);
      if (!data) return show(res, clientId, who.csrf, "That is not a phone number.");
      res.set("Cache-Control", "no-store").attachment("caller-data.json").json(data);
      return;
    }
    if (!Object.hasOwn(ACTIONS, name)) return sendPage(res, 404, "Not found", "There is no such action.");
    await pool.query("insert into audit_log (actor, action, client_id) values ('grant', $1, $2)", [`admin_${name}`, clientId]);
    const notice = await ACTIONS[name](deps, clientId, req.body);
    await show(res, clientId, who.csrf, notice);
  }));

  return router;
}
