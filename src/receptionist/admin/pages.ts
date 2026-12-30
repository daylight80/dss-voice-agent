import crypto from "node:crypto";
import { qualificationLines } from "../calls/qualification.js";
import { formatPence } from "../plans.js";
import type express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import { canTransition, type ClientStatus, transitionClient } from "../clients/state.js";
import { insertScriptVersion } from "../clients/repo.js";
import { receptionistConfig } from "../config.js";
import { renderClientScript } from "../script/render.js";
import type { ClientFacts } from "../clients/facts.js";
import { csrfMatches, csrfToken } from "../onboarding/session.js";
import { hashToken, newToken } from "../tokens.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { escapeHtml } from "../web/html.js";
import { loadConnection } from "../calendar/connections.js";
import { sendAdminPage as send, type AdminChrome } from "./layout.js";
import {
  ADMIN_SESSION_MS,
  adminPasswordProblem,
  clearLockout,
  createAdminSession,
  setAdminPassword,
  signInWithPassword,
} from "./password.js";
import { requestCancelAtPeriodEnd } from "../stripe/billing.js";
import { provisionAndTest } from "../provisioning/resume.js";
import { liveServices, type ProvisioningDeps } from "../provisioning/run.js";
import type { TwilioProvider } from "../provisioning/twilio.js";
import { deleteSchool, deletionConfirmText } from "./delete-school.js";
import { eraseCaller, purgeExpired } from "./retention.js";
import { addPoolNumber, canRetirePoolNumber, listPoolNumbers, markPoolAvailable, retirePoolNumber, updatePoolSecret, type PoolListRow } from "./pool.js";
import {
  addAndRegisterPoolNumber,
  completePoolRegistration,
  discardPendingNumber,
  retryPoolRegistration,
  type RegistrationDeps,
} from "./pool-registration.js";
import { heldBackFromLive } from "../provisioning/mode.js";
import type pg from "pg";

const END = (tag: string) => "<" + "/" + tag + ">";
const SIGNED_OUT: AdminChrome = { narrow: true };
const SESSION_COOKIE = { httpOnly: true, secure: true, sameSite: "lax", path: "/amber" } as const;
const LOGIN_COOKIE = "amber_admin_login";
const LOGIN_CONFIRMATION = "If that email address is authorised, we've sent a sign-in link.";
const LOGIN_RULES = [{ windowMs: 15 * 60_000, max: 5 }];
const PASSWORD_RULES = [{ windowMs: 15 * 60_000, max: 20 }];
const PASSWORD_WRONG = "That email or password is not right.";
const PASSWORD_LOCKED = "Password sign-in is locked for a short time. Use an emailed sign-in link, or try again later.";

let loginLimiter = createRateLimiter(LOGIN_RULES);
let passwordLimiter = createRateLimiter(PASSWORD_RULES);

export function resetAdminLoginLimitsForTests(): void {
  loginLimiter = createRateLimiter(LOGIN_RULES);
  passwordLimiter = createRateLimiter(PASSWORD_RULES);
}

export async function issueAdminLink(pool: pg.Pool, email: string, now: Date): Promise<string | undefined> {
  const allowed = receptionistConfig.adminEmail.trim().toLowerCase();
  if (!allowed || email.trim().toLowerCase() !== allowed) return undefined;
  const { token, hash } = newToken();
  await pool.query(
    `insert into magic_links (purpose, token_hash, expires_at) values ('admin', $1, $2)`,
    [hash, new Date(now.getTime() + 15 * 60 * 1000)],
  );
  return token;
}

export async function openAdminLink(pool: pg.Pool, token: string, now: Date): Promise<string | undefined> {
  const found = await pool.query<{ id: string; expires_at: Date; used_at: Date | null }>(
    `select id, expires_at, used_at from magic_links where token_hash = $1 and purpose = 'admin'`,
    [hashToken(token)],
  );
  const link = found.rows[0];
  if (!link || link.used_at || new Date(link.expires_at).getTime() <= now.getTime()) return undefined;
  const sessionId = await createAdminSession(pool, "link", now);
  await pool.query("update magic_links set used_at = $2 where id = $1", [link.id, now]);
  // The link is the way back in, so it also ends a password lockout.
  await clearLockout(pool);
  return sessionId;
}

function setSessionCookie(res: express.Response, sessionId: string): void {
  res.cookie("amber_session", sessionId, { ...SESSION_COOKIE, maxAge: ADMIN_SESSION_MS });
}

type AdminSession = { id: string; csrfSecret: string; signedInWith: "link" | "password" };

async function readAdmin(pool: pg.Pool, req: express.Request, now: Date): Promise<AdminSession | undefined> {
  const header = req.header("cookie") ?? "";
  let id = "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("amber_session=")) id = decodeURIComponent(trimmed.slice("amber_session=".length));
  }
  if (!id) return undefined;
  const found = await pool.query<{ id: string; csrf_secret: string; expires_at: Date; signed_in_with: "link" | "password" | null }>(
    `select id, csrf_secret, expires_at, signed_in_with from sessions where id = $1 and role = 'admin'`,
    [id],
  );
  const row = found.rows[0];
  if (!row || new Date(row.expires_at).getTime() <= now.getTime()) return undefined;
  return { id: row.id, csrfSecret: row.csrf_secret, signedInWith: row.signed_in_with ?? "link" };
}

export async function handleAdmin(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const now = runtime.now?.() ?? new Date();
  if (req.path === "/amber/admin/magic") {
    if (req.method !== "POST") {
      const token = typeof req.query.t === "string" ? req.query.t : "";
      const action = escapeHtml(`/amber/admin/magic?t=${encodeURIComponent(token)}`);
      send(res, 200, "Sign in to admin", `<div class="primary"><form method="post" action="${action}"><button type="submit">Sign in to admin</button>${END("form")}</div>`, SIGNED_OUT);
      return;
    }
    const sessionId = await openAdminLink(runtime.pool, typeof req.query.t === "string" ? req.query.t : "", now);
    if (!sessionId) {
      send(res, 400, "This link cannot be used", "<p>Ask for a new admin link.</p>", SIGNED_OUT);
      return;
    }
    setSessionCookie(res, sessionId);
    res.redirect(302, "/amber/admin");
    return;
  }
  if (req.path === "/amber/admin/login") {
    if (req.method === "POST") {
      await requestAdminLink(req, res, runtime, now);
      return;
    }
    showLogin(res, runtime);
    return;
  }
  if (req.path === "/amber/admin/password") {
    await passwordSignIn(req, res, runtime, now);
    return;
  }
  const session = await readAdmin(runtime.pool, req, now);
  if (!session) {
    if (req.method === "GET") {
      showLogin(res, runtime);
      return;
    }
    send(res, 404, "Not available", "<p>Not available.</p>");
    return;
  }
  const clientId = typeof req.params.id === "string" ? req.params.id : "";
  if (req.method === "POST") {
    if (!csrfMatches(session.csrfSecret, String(req.body?.csrf ?? ""))) {
      send(res, 400, "Please try again", "<p>The form expired.</p>");
      return;
    }
    if (req.path === "/amber/admin/logout") {
      await runtime.pool.query("delete from sessions where id = $1", [session.id]);
      await runtime.pool.query("insert into audit_log (actor, action) values ('grant', 'admin_sign_out')");
      res.clearCookie("amber_session", SESSION_COOKIE);
      res.redirect(303, "/amber/admin");
      return;
    }
    if (req.path === "/amber/admin/account") {
      await changePassword(req, res, runtime.pool, session, now);
      return;
    }
    if (req.body?.action === "delete_school") {
      const deleted = await deleteSchool(runtime.pool, { clientId, confirm: String(req.body?.confirm ?? ""), actor: "grant" });
      if (!deleted.ok) {
        send(res, 400, "School not deleted", `<p>${escapeHtml(deleted.error)}</p><p><a href="/amber/admin">Back to admin</a></p>`);
        return;
      }
      res.redirect(303, `/amber/admin?notice=${encodeURIComponent("The school's data has been deleted.")}`);
      return;
    }
    const poolResult = await actPool(runtime, req.body ?? {});
    if (poolResult?.error) {
      send(res, 400, "Number pool", `<p>${escapeHtml(poolResult.error)}</p><p><a href="/amber/admin">Back to admin</a></p>`);
      return;
    }
    if (!isPoolAction(String(req.body?.action ?? ""))) {
      const refused = await act(runtime, clientId, String(req.body?.action ?? ""), String(req.body?.value ?? ""), now);
      if (refused) {
        send(res, 400, "Not done", `<p>${escapeHtml(refused)}</p><p><a href="/amber/admin/clients/${encodeURIComponent(clientId)}">Back to the school</a></p>`);
        return;
      }
    }
    const notice = poolResult?.notice ? `?notice=${encodeURIComponent(poolResult.notice)}` : "";
    res.redirect(303, clientId ? `/amber/admin/clients/${clientId}` : `/amber/admin${notice}`);
    return;
  }
  if (req.path === "/amber/admin/account") {
    showAccount(res, session, 200, req.query.notice === "password-saved" ? { saved: true } : {});
    return;
  }
  if (clientId) {
    await detail(res, runtime.pool, clientId, csrfToken(session.csrfSecret));
    return;
  }
  await list(res, runtime, csrfToken(session.csrfSecret), typeof req.query.notice === "string" ? req.query.notice : "");
}

function isPoolAction(action: string): boolean {
  return action === "add_pool" || action === "update_pool_secret" || action === "mark_pool_available" || action === "retire_pool" || isRegistrationAction(action);
}

function isRegistrationAction(action: string): boolean {
  return ["add_register_pool", "retry_pool_registration", "complete_pool_registration", "discard_pool_number"].includes(action);
}

async function actRegistration(runtime: ReceptionistRuntime, action: string, body: Record<string, unknown>) {
  const field = (name: string) => String(body[name] ?? "");
  const deps: RegistrationDeps = {
    encryptionKey: runtime.encryptionKey,
    fetchImpl: runtime.provisioning?.fetchImpl ?? runtime.fetchImpl,
    sleep: runtime.provisioning?.sleep,
    publicBaseUrl: receptionistConfig.publicBaseUrl,
    apiKey: process.env.XAI_API_KEY?.trim() ?? "",
  };
  const outcome =
    action === "add_register_pool"
      ? await addAndRegisterPoolNumber(
          runtime.pool,
          {
            e164: field("e164"),
            numberType: field("number_type"),
            twilioNumberSid: field("twilio_number_sid"),
            confirmed: field("confirm_register") === "yes",
          },
          deps,
        )
      : action === "retry_pool_registration"
        ? await retryPoolRegistration(runtime.pool, field("pool_id"), deps)
        : action === "complete_pool_registration"
          ? await completePoolRegistration(
              runtime.pool,
              {
                poolId: field("pool_id"),
                xaiPhoneId: field("xai_phone_id"),
                webhookSecret: field("webhook_secret"),
                confirmed: field("confirm_webhook") === "yes",
              },
              deps,
            )
          : await discardPendingNumber(runtime.pool, field("pool_id"));
  if (!outcome.ok) return { error: outcome.error };
  return { notice: action === "discard_pool_number" ? "pool-discarded" : "pool-ready" };
}

async function actPool(
  runtime: ReceptionistRuntime,
  body: Record<string, unknown>,
): Promise<{ error?: string; notice?: string } | undefined> {
  const action = String(body.action ?? "");
  if (!isPoolAction(action)) return undefined;
  if (isRegistrationAction(action)) return actRegistration(runtime, action, body);
  if (action === "add_pool") {
    const added = await addPoolNumber(runtime.pool, {
      e164: String(body.e164 ?? ""),
      numberType: String(body.number_type ?? ""),
      twilioNumberSid: String(body.twilio_number_sid ?? ""),
      xaiPhoneId: String(body.xai_phone_id ?? ""),
      webhookSecret: String(body.webhook_secret ?? ""),
      encryptionKey: runtime.encryptionKey,
    });
    if (!added.ok) return { error: added.error };
    await runtime.pool.query(
      `insert into audit_log (actor, action, meta) values ('grant', 'pool_number_added', $1::jsonb)`,
      [JSON.stringify({ pool_id: added.id })],
    );
    return {};
  }
  const poolId = String(body.pool_id ?? "");
  if (action === "update_pool_secret") {
    const updated = await updatePoolSecret(runtime.pool, poolId, String(body.webhook_secret ?? ""), runtime.encryptionKey);
    if (!updated.ok) return { error: updated.error };
    await runtime.pool.query(
      `insert into audit_log (actor, action, meta) values ('grant', 'pool_secret_updated', $1::jsonb)`,
      [JSON.stringify({ pool_id: poolId })],
    );
    return {};
  }
  if (action === "retire_pool") {
    const dryRun = receptionistConfig.provisioningDryRun;
    const services = dryRun ? { missing: [] as string[] } : liveServices(provisioningDeps(runtime));
    const retired = await retirePoolNumber(runtime.pool, {
      poolId,
      confirm: String(body.confirm ?? ""),
      dryRun,
      provider: services.provider as TwilioProvider | undefined,
      registrar: services.registrar,
      missing: services.missing,
    });
    if (!retired.ok) return { error: retired.error };
    if (retired.alreadyRetired) return { notice: "already-retired" };
    return { notice: retired.dryRun ? "retired-dry-run" : "retired" };
  }
  const marked = await markPoolAvailable(runtime.pool, poolId);
  if (!marked.ok) return { error: marked.error };
  await runtime.pool.query(
    `insert into audit_log (actor, action, meta) values ('grant', 'pool_marked_available', $1::jsonb)`,
    [JSON.stringify({ pool_id: poolId })],
  );
  return {};
}

function provisioningDeps(runtime: ReceptionistRuntime): ProvisioningDeps {
  return {
    encryptionKey: runtime.encryptionKey,
    fetchImpl: runtime.provisioning?.fetchImpl ?? runtime.fetchImpl,
    sleep: runtime.provisioning?.sleep,
    provider: runtime.provisioning?.provider,
    registrar: runtime.provisioning?.registrar,
    config: runtime.provisioning?.config,
    now: runtime.now,
    sendMail: runtime.sendMail,
  };
}

async function act(runtime: ReceptionistRuntime, clientId: string, action: string, value: string, now: Date): Promise<string | undefined> {
  if (action === "purge") {
    await purgeExpired(runtime.pool, now);
    return;
  }
  if (!clientId) return;
  if (action === "pause") await transitionClient(runtime.pool, { clientId, to: "paused", actor: "grant" });
  if (action === "resume") await transitionClient(runtime.pool, { clientId, to: "active", actor: "grant" });
  if (action === "cancel") {
    const found = await runtime.pool.query<{ stripe_subscription_id: string | null; status: ClientStatus }>(
      "select stripe_subscription_id, status from clients where id = $1",
      [clientId],
    );
    // Check before Stripe is told, so a refused change leaves both sides as they were.
    const status = found.rows[0]?.status;
    if (!status || !canTransition(status, "cancelling")) return `A ${status ?? "missing"} school cannot be cancelled here.`;
    const subscription = found.rows[0]?.stripe_subscription_id;
    if (runtime.stripe && subscription) await requestCancelAtPeriodEnd(runtime.stripe, subscription);
    await transitionClient(runtime.pool, { clientId, to: "cancelling", actor: "grant" });
  }
  if (action === "retry") {
    if (await heldBackFromLive(runtime.pool, clientId, runtime.provisioning?.config ?? receptionistConfig)) {
      return "This school's provisioning started in dry-run mode. It will not be given a real number.";
    }
    await transitionClient(runtime.pool, { clientId, to: "provisioning", actor: "grant" });
    await provisionAndTest(runtime.pool, clientId, { encryptionKey: runtime.encryptionKey, now: runtime.now, sendMail: runtime.sendMail });
  }
  if (action === "erase") await eraseCaller(runtime.pool, clientId, value, "grant");
  if (action === "rerender") {
    await runtime.pool.query("update clients set assistant_name = $2, updated_at = now() where id = $1", [clientId, value.slice(0, 40) || "Amber"]);
    const facts = await runtime.pool.query<{ facts: ClientFacts }>("select facts from clients where id = $1", [clientId]);
    const parsed = facts.rows[0]?.facts;
    if (parsed && typeof parsed === "object" && parsed.school_name) {
      parsed.assistant_name = value.slice(0, 40) || parsed.assistant_name;
      const script = renderClientScript(parsed, now);
      await insertScriptVersion(runtime.pool, {
        clientId,
        greeting: script.greeting,
        instructions: script.instructions,
        keyterms: script.keyterms,
        facts: parsed,
      });
    }
  }
  await runtime.pool.query(
    `insert into audit_log (actor, action, client_id, meta) values ('grant', 'admin_action', $1, $2::jsonb)`,
    [clientId, JSON.stringify({ action })],
  );
}

type TrialView = {
  trial_card_required: boolean;
  subscription_status: string | null;
  trial_ends_at: Date | null;
  trial_started_at: Date | null;
  trial_converted_at: Date | null;
  trial_cancelled_at: Date | null;
  trial_blocked_reason: string | null;
};

function ukDate(value: Date | null): string {
  if (!value) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(new Date(value));
}

/** One line for the trial. Never includes card details. */
function trialSummary(row: TrialView): string {
  const type = row.trial_card_required ? "Card-backed trial" : row.trial_ends_at || row.trial_started_at ? "No-card trial" : "";
  if (!type) return "";
  const parts = [type];
  if (row.subscription_status) parts.push(`status ${row.subscription_status}`);
  if (row.trial_ends_at) parts.push(`ends ${ukDate(row.trial_ends_at)}`);
  if (row.trial_converted_at) parts.push(`converted ${ukDate(row.trial_converted_at)}`);
  if (row.trial_cancelled_at) parts.push(`cancelled during the trial ${ukDate(row.trial_cancelled_at)}`);
  if (row.trial_blocked_reason) parts.push(`blocked: ${row.trial_blocked_reason}`);
  return parts.join(", ");
}

async function list(res: express.Response, runtime: ReceptionistRuntime, csrf: string, notice = ""): Promise<void> {
  const rows = await runtime.pool.query<
    { id: string; school_name: string | null; plan: string; status: string; e164: string | null; used: string } & TrialView
  >(
    `select c.id, c.school_name, c.plan::text, c.status::text, n.e164,
            c.trial_card_required, c.subscription_status, c.trial_ends_at, c.trial_started_at,
            c.trial_converted_at, c.trial_cancelled_at, c.trial_blocked_reason,
            coalesce((select used_minutes from usage_periods u where u.client_id = c.id order by period_start desc limit 1), 0)::text as used
     from clients c
     left join client_numbers n on n.client_id = c.id and n.status = 'active'
     order by c.created_at desc`,
  );
  const cell = (label: string, html: string) => `<td data-label="${label}">${html}</td>`;
  const schools = rows.rows
    .map((row) =>
      [
        "<tr>",
        cell("School", `<a href="/amber/admin/clients/${row.id}">${escapeHtml(row.school_name || "Unnamed school")}</a>`),
        cell("Plan", escapeHtml(row.plan)),
        cell("Status", badge(row.status)),
        cell("Number", escapeHtml(row.e164 || "no number")),
        cell("Minutes used", escapeHtml(row.used)),
        cell("Trial", escapeHtml(trialSummary(row))),
        "</tr>",
      ].join(""),
    )
    .join("");
  const headings = ["School", "Plan", "Status", "Number", "Minutes used", "Trial"].map((name) => `<th scope="col">${name}</th>`).join("");
  const table = schools
    ? `<table class="stack"><thead><tr>${headings}</tr></thead><tbody>${schools}</tbody></table>`
    : "<p>No schools yet.</p>";
  send(
    res,
    200,
    "Schools",
    [
      banner(),
      retireNotice(notice),
      await summaryCards(runtime.pool, runtime.now?.() ?? new Date()),
      `<section class="panel" id="schools"><h2>All schools</h2>${settings()}${table}</section>`,
      `<section class="panel" id="pool">${await poolSection(runtime, csrf)}</section>`,
      `<section class="panel" id="maintenance"><h2>Maintenance</h2><p>Deletes records that have passed their retention date.</p>${await estimatedClosures(runtime.pool)}${purgeForm(csrf)}</section>`,
    ].join(""),
    { nav: "main", signOut: csrf },
  );
}

/** Closed schools with no closure date in the audit trail, so it can be checked by hand. */
async function estimatedClosures(pool: pg.Pool): Promise<string> {
  const { rows } = await pool.query<{ total: number }>("select count(*)::int as total from clients where closed_at_fallback");
  return rows[0].total
    ? `<p>Closed schools with an estimated closure date: ${rows[0].total}. Their records are kept for two years from that date.</p>`
    : "";
}

/** A state in words on a coloured badge, so colour is never the only signal. */
function badge(state: string): string {
  const words = state.replace(/_/g, " ");
  return `<span class="badge is-${escapeHtml(state)}">${escapeHtml(words.charAt(0).toUpperCase() + words.slice(1))}</span>`;
}

/** Read-only counts. A trial is running until it ends, converts, is cancelled, lapses or the school closes. */
async function summaryCards(pool: pg.Pool, now: Date): Promise<string> {
  const { rows } = await pool.query<Record<string, number>>(
    `select
       (select count(*)::int from clients where status = 'active') as active,
       (select count(*)::int from clients
         where trial_ends_at > $1 and trial_converted_at is null and trial_cancelled_at is null
           and trial_lapsed_at is null and status <> 'closed') as trial,
       (select count(*)::int from clients where status = 'awaiting_approval') as awaiting,
       (select count(*)::int from number_pool where state = 'available') as available,
       (select count(*)::int from number_pool where state = 'held') as held,
       (select count(*)::int from clients where status = 'payment_failed') as failed`,
    [now],
  );
  const cards = [
    ["Active schools", rows[0].active],
    ["On trial", rows[0].trial],
    ["Awaiting approval", rows[0].awaiting],
    ["Available numbers", rows[0].available],
    ["Held numbers", rows[0].held],
    ["Failed payments", rows[0].failed],
  ];
  return `<ul class="cards">${cards.map(([label, count]) => `<li><strong>${count}</strong> <span>${label}</span></li>`).join("")}</ul>`;
}

/** Keeps a less-used form out of the way until it is wanted. */
function disclosure(summary: string, html: string): string {
  return `<details><summary>${summary}</summary>${html}</details>`;
}

const webhookField = (id: string, webhook: string) =>
  `<div><label for="hook-${id}">Webhook URL:</label> <input readonly value="${escapeHtml(webhook)}" size="64" id="hook-${id}"></div>`;

async function poolSection(runtime: ReceptionistRuntime, csrf: string): Promise<string> {
  const numbers = await listPoolNumbers(runtime.pool);
  const base = receptionistConfig.publicBaseUrl;
  const items = numbers
    .map((row) => {
      const webhook = `${base}/webhooks/xai/pool/${row.id}`;
      if (row.state === "pending_registration") return pendingRow(row, webhook, csrf);
      const school = row.state === "assigned" ? row.school_name || "Assigned school" : "";
      const held = row.state === "held" && row.held_until ? `held until ${ukDate(row.held_until)}` : "";
      const wired = row.pre_wired ? "pre-wired" : "not pre-wired";
      const id = escapeHtml(row.id);
      const secret = poolForm(
        csrf,
        "update_pool_secret",
        row.id,
        `<label for="secret-${id}">New webhook secret</label><input name="webhook_secret" type="password" autocomplete="off" id="secret-${id}">`,
        "Update webhook secret",
      );
      const retire = poolForm(
        csrf,
        "retire_pool",
        row.id,
        `<label for="retire-${id}">Type ${escapeHtml(row.e164)} to confirm</label><input name="confirm" autocomplete="off" id="retire-${id}">`,
        "Retire (release to Twilio)",
      );
      return [
        "<li>",
        `<div class="pool-head"><strong>${escapeHtml(row.e164)}</strong> <span>${escapeHtml(row.number_type)}</span> ${badge(row.state)}`,
        school ? ` <span>${escapeHtml(school)}</span>` : "",
        held ? ` <span>${escapeHtml(held)}</span>` : "",
        ` <span>${escapeHtml(wired)}</span></div>`,
        webhookField(id, webhook),
        row.state === "assigned" ? "" : poolForm(csrf, "mark_pool_available", row.id, "", "Mark available"),
        disclosure("Update webhook secret", secret),
        canRetirePoolNumber(row) ? disclosure("Retire this number", `<div class="danger">${retire}</div>`) : "",
        "</li>",
      ].join("");
    })
    .join("");
  const preWired = poolForm(
    csrf,
    "add_pool",
    "",
    [
      `<label for="e164">UK number (E.164)</label>`,
      `<input id="e164" name="e164" required>`,
      `<label for="number_type">Type</label>`,
      `<select id="number_type" name="number_type"><option value="local">local</option><option value="mobile">mobile</option></select>`,
      `<label for="twilio_number_sid">Twilio number SID (optional)</label>`,
      `<input id="twilio_number_sid" name="twilio_number_sid">`,
      `<label for="xai_phone_id">xAI phone ID (optional)</label>`,
      `<input id="xai_phone_id" name="xai_phone_id">`,
      `<label for="webhook_secret">xAI webhook secret</label>`,
      `<input id="webhook_secret" name="webhook_secret" type="password" autocomplete="off" required>`,
    ].join(""),
    "Add pre-wired number",
  );
  return [
    "<h2>Number pool</h2>",
    `<ul class="pool">${items || "<li>No pool numbers yet.</li>"}</ul>`,
    `<div class="add-forms"><div><h3>Add pre-wired number</h3>${preWired}</div><div>${registerForm(csrf)}</div></div>`,
  ].join("");
}

function poolForm(csrf: string, action: string, poolId: string, fields: string, label: string): string {
  return [
    `<form method="post" action="/amber/admin">`,
    `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
    `<input type="hidden" name="action" value="${action}">`,
    poolId ? `<input type="hidden" name="pool_id" value="${escapeHtml(poolId)}">` : "",
    fields,
    `<button type="submit">${label}</button>`,
    END("form"),
  ].join("");
}

const tickBox = (name: string, words: string) =>
  `<label><input type="checkbox" name="${name}" value="yes" required> ${words}</label>`;

/** A number with no registration yet: it cannot be marked available, retired or re-keyed. */
function pendingRow(row: PoolListRow, webhook: string, csrf: string): string {
  const id = escapeHtml(row.id);
  const complete = poolForm(
    csrf,
    "complete_pool_registration",
    row.id,
    [
      `<label for="pid-${id}">xAI phone ID</label><input name="xai_phone_id" required id="pid-${id}">`,
      `<label for="psecret-${id}">xAI webhook secret</label><input name="webhook_secret" type="password" autocomplete="off" required id="psecret-${id}">`,
      tickBox("confirm_webhook", "The xAI registration for this number points to the webhook URL shown above"),
    ].join(""),
    "Complete manually",
  );
  return [
    "<li>",
    `<div class="pool-head"><strong>${escapeHtml(row.e164)}</strong> <span>${escapeHtml(row.number_type)}</span> <span class="badge is-pending_registration">Waiting for xAI registration</span></div>`,
    row.registration_error ? `<p class="notice error">${escapeHtml(row.registration_error)}</p>` : "",
    webhookField(id, webhook),
    '<div class="actions">',
    `<div class="primary">${poolForm(csrf, "retry_pool_registration", row.id, "", "Retry xAI registration")}</div>`,
    row.cleanup_outstanding ? "" : `<div class="danger">${poolForm(csrf, "discard_pool_number", row.id, "", "Discard")}</div>`,
    "</div>",
    disclosure("Complete manually", complete),
    "</li>",
  ].join("");
}

function registerForm(csrf: string): string {
  const dryRun = receptionistConfig.provisioningDryRun
    ? "<p><strong>The dry-run banner above does not apply to this action.</strong></p>"
    : "";
  return [
    "<h3>Add number and register with xAI</h3>",
    "<p>This creates a real registration with xAI and makes the number available to live provisioning. It works even when dry-run is on.</p>",
    dryRun,
    '<div class="primary">',
    poolForm(
      csrf,
      "add_register_pool",
      "",
      [
        `<label for="register_e164">UK number (E.164)</label>`,
        `<input id="register_e164" name="e164" required>`,
        `<label for="register_type">Type</label>`,
        `<select id="register_type" name="number_type"><option value="local">local</option><option value="mobile">mobile</option></select>`,
        `<label for="register_sid">Twilio number SID (optional)</label>`,
        `<input id="register_sid" name="twilio_number_sid">`,
        tickBox("confirm_register", "Create a real xAI registration for this number"),
      ].join(""),
      "Add number and register with xAI",
    ),
    "</div>",
  ].join("");
}

async function calendarLine(pool: pg.Pool, clientId: string): Promise<string> {
  const found = await loadConnection(pool, clientId);
  if (!found) return "Calendar: not connected";
  if (found.status === "reconnect_needed") return "Calendar: Google needs reconnecting";
  return `Calendar: Google connected (${found.account_label || "account not shown"})`;
}

async function detail(res: express.Response, pool: pg.Pool, clientId: string, csrf: string): Promise<void> {
  const client = await pool.query<
    { school_name: string | null; contact_email: string; status: string; plan: string; assistant_name: string | null; dualcontrol_linked: boolean } & TrialView
  >(
    `select school_name, contact_email, status::text, plan::text, assistant_name, dualcontrol_linked,
            trial_card_required, subscription_status, trial_ends_at, trial_started_at,
            trial_converted_at, trial_cancelled_at, trial_blocked_reason
     from clients where id = $1`,
    [clientId],
  );
  const row = client.rows[0];
  if (!row) {
    send(res, 404, "Not available", "<p>Not available.</p>", { nav: "school" });
    return;
  }
  const steps = await pool.query<{ step: string; status: string; error: string | null }>(
    "select step, status, error from provisioning_steps where client_id = $1 order by updated_at",
    [clientId],
  );
  const facts = await pool.query<{ field: string; source_url: string; confidence: string }>(
    "select field, source_url, confidence from scan_facts where client_id = $1 order by field",
    [clientId],
  );
  const leads = await pool.query<{ name: string | null; dualcontrol_status: string; emailed_at: Date | null; details: unknown }>(
    "select name, dualcontrol_status, emailed_at, details from leads where client_id = $1 order by id desc limit 20",
    [clientId],
  );
  const script = await pool.query<{ version: number; greeting: string }>(
    "select version, greeting from script_versions where client_id = $1 order by version desc limit 2",
    [clientId],
  );
  const unbilled = await pool.query<{ minutes: number; pence: number }>(
    `select coalesce(sum(overage_minutes), 0)::int as minutes, coalesce(sum(overage_pence), 0)::int as pence
     from usage_periods where client_id = $1 and overage_billed_at is null`,
    [clientId],
  );
  const { minutes: extraMinutes, pence: extraPence } = unbilled.rows[0];
  const stepList = steps.rows.map((step) => `<li>${escapeHtml(step.step)}: ${escapeHtml(step.status)} ${escapeHtml(step.error || "")}</li>`).join("");
  const testCall = await loadTestCall(pool, clientId);
  const testStep = steps.rows.find((step) => step.step === "test_call");
  const factList = facts.rows
    .map((fact) => `<li>${escapeHtml(fact.field)} (${escapeHtml(fact.confidence)}) <a href="${escapeHtml(fact.source_url)}">Source</a></li>`)
    .join("");
  const leadList = leads.rows
    .map((lead) => {
      const about = qualificationLines(lead.details)
        .map(([label, value]) => `${escapeHtml(label)}: ${escapeHtml(value)}`)
        .join("; ");
      return `<li>${escapeHtml(lead.name || "Caller")} ${escapeHtml(lead.dualcontrol_status)} ${lead.emailed_at ? "emailed" : "not emailed"}${about ? ` (${about})` : ""}</li>`;
    })
    .join("");
  const versions = script.rows.map((item) => `<li>Version ${item.version}: ${escapeHtml(item.greeting)}</li>`).join("");
  const dual = row.dualcontrol_linked
    ? "DualControl is linked. A wrong key or a Starter plan cannot be detected from the reply."
    : "DualControl is not linked. Enquiries go by email.";
  const open = `<form method="post" action="/amber/admin/clients/${clientId}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
  const panel = (html: string[], wide = false) => `<section class="panel${wide ? " wide" : ""}">${html.join("")}</section>`;
  send(
    res,
    200,
    row.school_name || "School",
    [
      banner(),
      '<div class="panels">',
      panel([
        "<h2>Overview</h2>",
        `<p>Status: ${escapeHtml(row.status)}. Plan: ${escapeHtml(row.plan)}. Assistant: ${escapeHtml(row.assistant_name || "")}.</p>`,
        trialSummary(row) ? `<p>Trial: ${escapeHtml(trialSummary(row))}.</p>` : "",
        `<p>${escapeHtml(dual)}</p>`,
        `<p>${escapeHtml(await calendarLine(pool, clientId))}</p>`,
        `<p>Extra minutes not yet charged: ${extraMinutes}, ${escapeHtml(formatPence(extraPence))}.</p>`,
        '<div class="actions">',
        form(clientId, csrf, "pause", "Pause"),
        form(clientId, csrf, "resume", "Resume"),
        form(clientId, csrf, "retry", "Retry provisioning"),
        `<div class="danger">${form(clientId, csrf, "cancel", "Cancel at period end")}</div>`,
        "</div>",
      ]),
      panel([`<h2>Provisioning</h2><ul>${stepList || "<li>No steps.</li>"}</ul>`, testCallSection(testCall, testStep)]),
      panel([
        `<h2>Scan results</h2><ul>${factList || "<li>No scan facts.</li>"}</ul>`,
        `<h2>Script</h2><ul>${versions || "<li>No script.</li>"}</ul>`,
        '<div class="primary">',
        open,
        `<input type="hidden" name="action" value="rerender">`,
        `<label for="assistant">Receptionist name</label>`,
        `<input id="assistant" name="value" value="${escapeHtml(row.assistant_name || "Amber")}">`,
        `<button type="submit">Save and re-render</button>`,
        END("form"),
        "</div>",
      ]),
      panel([`<h2>Enquiries</h2><ul>${leadList || "<li>No enquiries.</li>"}</ul>`]),
      panel(
        [
          "<h2>Data and deletion</h2>",
          '<div class="danger">',
          open,
          `<input type="hidden" name="action" value="erase">`,
          `<label for="caller">Erase a caller number</label>`,
          `<input id="caller" name="value">`,
          `<button type="submit">Erase</button>`,
          END("form"),
          `<h2>Delete school</h2>`,
          `<p>This cannot be undone. Cancel the plan in Stripe first. Billing records are kept. The audit trail and the free trial email and mobile are deleted two years after the account closed.</p>`,
          open,
          `<input type="hidden" name="action" value="delete_school">`,
          `<label for="confirm-delete">Type ${escapeHtml(deletionConfirmText(row))} to confirm</label>`,
          `<input id="confirm-delete" name="confirm" autocomplete="off">`,
          `<button type="submit">Delete school</button>`,
          END("form"),
          "</div>",
        ],
        true,
      ),
      "</div>",
    ].join(""),
    { nav: "school", signOut: csrf },
  );
}

function form(clientId: string, csrf: string, action: string, label: string): string {
  return `<form method="post" action="/amber/admin/clients/${clientId}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="${action}"><button type="submit">${escapeHtml(label)}</button>${END("form")}`;
}

type TestCallView = { startedAt: Date; lines: string[] };

async function loadTestCall(pool: pg.Pool, clientId: string): Promise<TestCallView | undefined> {
  const linked = await pool.query<{ test_call_id: string }>(
    `select test_call_id from approvals
     where client_id = $1 and test_call_id is not null
     order by requested_at desc
     limit 1`,
    [clientId],
  );
  const callId = linked.rows[0]?.test_call_id;
  const row = callId
    ? (
        await pool.query<{ started_at: Date; transcript: unknown }>(
          `select started_at, transcript from calls where id = $1 and client_id = $2`,
          [callId, clientId],
        )
      ).rows[0]
    : (
        await pool.query<{ started_at: Date; transcript: unknown }>(
          `select started_at, transcript from calls
           where client_id = $1 and is_test = true
           order by started_at desc
           limit 1`,
          [clientId],
        )
      ).rows[0];
  if (!row) return undefined;
  return { startedAt: row.started_at, lines: transcriptLines(row.transcript) };
}

function transcriptLines(transcript: unknown): string[] {
  if (!transcript || typeof transcript !== "object") return [];
  const lines = (transcript as { lines?: unknown }).lines;
  if (!Array.isArray(lines)) return [];
  const rendered: string[] = [];
  for (const line of lines) {
    if (typeof line === "string") {
      rendered.push(line);
      continue;
    }
    if (line && typeof line === "object") {
      const role = typeof (line as { role?: unknown }).role === "string" ? (line as { role: string }).role : "";
      const text = typeof (line as { text?: unknown }).text === "string" ? (line as { text: string }).text : "";
      rendered.push(role ? `${role}: ${text}` : text);
    }
  }
  return rendered;
}

function testCallSection(
  testCall: TestCallView | undefined,
  testStep: { status: string; error: string | null } | undefined,
): string {
  const step = testStep
    ? `<p>Test call step: ${escapeHtml(testStep.status)} ${escapeHtml(testStep.error || "")}</p>`
    : "<p>Test call step: none.</p>";
  if (!testCall) {
    return `<h2>Test call</h2>${step}<p>No test transcript stored</p>`;
  }
  const lines = testCall.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  return [
    "<h2>Test call</h2>",
    step,
    `<p>${escapeHtml(testCall.startedAt.toISOString())}</p>`,
    `<ul>${lines}</ul>`,
  ].join("");
}

function retireNotice(notice: string): string {
  const done = (words: string) => `<p class="notice" role="status">${words}</p>`;
  if (notice === "retired-dry-run") return done("The number was retired in dry-run mode. No Twilio or xAI call was made.");
  if (notice === "retired") return done("The number was released to Twilio and marked retired.");
  if (notice === "already-retired") return done("That number is already retired.");
  if (notice === "pool-ready") return done("The number is registered and available.");
  if (notice === "pool-discarded") return done("The pending number was discarded. Nothing was changed in Twilio or xAI.");
  return "";
}

function purgeForm(csrf: string): string {
  return `<form method="post" action="/amber/admin"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="purge"><button type="submit">Purge expired records</button>${END("form")}`;
}

function banner(): string {
  if (!receptionistConfig.provisioningDryRun) return "";
  return '<p class="warning">Dry-run is on. No number is bought.</p>';
}

function settings(): string {
  return `<p>Number type ${escapeHtml(receptionistConfig.numberType)}. Trial minutes are set in configuration. Top-up prices are confirmed.</p>`;
}

function showLogin(res: express.Response, runtime: ReceptionistRuntime, status = 200, problem = ""): void {
  const nonce = newToken().token;
  res.cookie(LOGIN_COOKIE, nonce, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/amber",
    maxAge: 60 * 60 * 1000,
  });
  const csrf = loginCsrf(nonce, runtime.encryptionKey);
  send(
    res,
    status,
    "Admin sign-in",
    [
      problem ? `<p class="notice error" role="alert">${escapeHtml(problem)}</p>` : "",
      '<div class="primary">',
      `<form method="post" action="/amber/admin/password">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<label for="signin-email">Email address</label>`,
      `<input id="signin-email" name="email" type="email" autocomplete="username" required>`,
      `<label for="signin-password">Password</label>`,
      `<input id="signin-password" name="password" type="password" autocomplete="current-password" required>`,
      `<button type="submit">Sign in</button>`,
      END("form"),
      "</div>",
      '<div class="divider">',
      "<h2>Forgotten your password? Or use an emailed link</h2>",
      "<p>Enter the admin email address. If it is authorised, we will send a sign-in link. After signing in with it, you can set a password from Account.</p>",
      `<form method="post" action="/amber/admin/login">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<label for="email">Email address</label>`,
      `<input id="email" name="email" type="email" autocomplete="username">`,
      `<button type="submit">Send sign-in link</button>`,
      END("form"),
      "</div>",
    ].join(""),
    { ...SIGNED_OUT, inline: true },
  );
}

async function passwordSignIn(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
  now: Date,
): Promise<void> {
  const nonce = readCookie(req, LOGIN_COOKIE);
  if (!nonce || !loginCsrfMatches(nonce, runtime.encryptionKey, String(req.body?.csrf ?? ""))) {
    send(res, 400, "Please try again", "<p>The form expired. Open the sign-in page again.</p>", SIGNED_OUT);
    return;
  }
  const decision = passwordLimiter.allow(`admin-password:${req.ip || "unknown"}`);
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    send(res, 429, "Please wait a moment", "<p>Too many sign-in attempts. Try again shortly.</p>", SIGNED_OUT);
    return;
  }
  const result = await signInWithPassword(runtime.pool, String(req.body?.email ?? ""), String(req.body?.password ?? ""), now);
  if (result.ok) {
    setSessionCookie(res, result.sessionId);
    res.redirect(303, "/amber/admin");
    return;
  }
  if (result.lockedForSeconds > 0) {
    res.setHeader("Retry-After", String(result.lockedForSeconds));
    showLogin(res, runtime, 429, PASSWORD_LOCKED);
    return;
  }
  if ("justLocked" in result && result.justLocked) await emailLockoutAlert(runtime, now);
  showLogin(res, runtime, 401, PASSWORD_WRONG);
}

async function emailLockoutAlert(runtime: ReceptionistRuntime, now: Date): Promise<void> {
  const to = receptionistConfig.adminFallbackEmail;
  if (!to || !runtime.sendMail) return;
  const when = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/London" }).format(now);
  try {
    await runtime.sendMail({
      to,
      subject: "AI Call Assist admin: password sign-in locked",
      text: `Password sign-in to AI Call Assist admin was locked for 15 minutes after repeated failed attempts, at ${when} UK time. The emailed sign-in link still works.\n\nIf this was not you, someone else may be trying to sign in.`,
    });
  } catch (err) {
    console.error("[admin]", err instanceof Error ? err.message : "error");
  }
}

function showAccount(
  res: express.Response,
  session: AdminSession,
  status: number,
  message: { saved?: boolean; problem?: string },
): void {
  const csrf = csrfToken(session.csrfSecret);
  const form = [
    '<div class="primary">',
    `<form method="post" action="/amber/admin/account">`,
    `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
    `<p>At least 12 characters. Spaces are allowed.</p>`,
    `<label for="new_password">New password</label>`,
    `<input id="new_password" name="new_password" type="password" autocomplete="new-password" required>`,
    `<label for="confirm_password">Confirm new password</label>`,
    `<input id="confirm_password" name="confirm_password" type="password" autocomplete="new-password" required>`,
    `<button type="submit">Save password</button>`,
    END("form"),
    "</div>",
  ].join("");
  send(
    res,
    status,
    "Account",
    [
      message.saved ? '<p class="notice" role="status">Password saved. Other admin sessions have been signed out.</p>' : "",
      message.problem ? `<p class="notice error" role="alert">${escapeHtml(message.problem)}</p>` : "",
      '<section class="panel"><h2>Admin password</h2>',
      session.signedInWith === "link"
        ? form
        : "<p>To set or change the password, sign out and use an emailed sign-in link.</p>",
      "</section>",
    ].join(""),
    { nav: "account", signOut: csrf, inline: true },
  );
}

async function changePassword(
  req: express.Request,
  res: express.Response,
  pool: pg.Pool,
  session: AdminSession,
  now: Date,
): Promise<void> {
  if (session.signedInWith !== "link") {
    showAccount(res, session, 403, { problem: "The password was not changed." });
    return;
  }
  const password = String(req.body?.new_password ?? "");
  const problem = adminPasswordProblem(password, String(req.body?.confirm_password ?? ""));
  if (problem) {
    showAccount(res, session, 400, { problem });
    return;
  }
  await setAdminPassword(pool, { sessionId: session.id, password, now });
  res.redirect(303, "/amber/admin/account?notice=password-saved");
}

async function requestAdminLink(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
  now: Date,
): Promise<void> {
  const nonce = readCookie(req, LOGIN_COOKIE);
  if (!nonce || !loginCsrfMatches(nonce, runtime.encryptionKey, String(req.body?.csrf ?? ""))) {
    send(res, 400, "Please try again", "<p>The form expired. Open the sign-in page again.</p>", SIGNED_OUT);
    return;
  }
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const visitor = req.ip || "unknown";
  const ipDecision = loginLimiter.allow(`admin-login:${visitor}`);
  const emailDecision = loginLimiter.allow(`admin-login-email:${email || "blank"}`);
  if (!ipDecision.ok || !emailDecision.ok) {
    const retry = Math.max(ipDecision.ok ? 0 : ipDecision.retryAfterSeconds, emailDecision.ok ? 0 : emailDecision.retryAfterSeconds);
    res.setHeader("Retry-After", String(retry || 1));
    send(res, 429, "Please wait a moment", "<p>Too many sign-in attempts. Try again shortly.</p>", SIGNED_OUT);
    return;
  }
  const token = await issueAdminLink(runtime.pool, email, now);
  if (token) await emailAdminLink(runtime, token);
  send(res, 200, "Check your email", `<p>${escapeHtml(LOGIN_CONFIRMATION)}</p>`, SIGNED_OUT);
}

async function emailAdminLink(runtime: ReceptionistRuntime, token: string): Promise<void> {
  const to = receptionistConfig.adminEmail;
  if (!to || !runtime.sendMail) return;
  const base = receptionistConfig.publicBaseUrl;
  const link = base ? `${base}/amber/admin/magic?t=${encodeURIComponent(token)}` : "";
  try {
    await runtime.sendMail({
      to,
      subject: "Your AI Call Assist admin sign-in link",
      text: link
        ? `Use this link to sign in to AI Call Assist admin. It works for 15 minutes.\n\n${link}`
        : "A sign-in was requested, but the public site address is not configured. Reply to this email if you still need a link.",
    });
  } catch (err) {
    console.error("[admin]", err instanceof Error ? err.message : "error");
  }
}

function loginCsrf(nonce: string, key: Buffer): string {
  return crypto.createHmac("sha256", key).update(`admin-login:${nonce}`).digest("base64url");
}

function loginCsrfMatches(nonce: string, key: Buffer, given: string): boolean {
  const expected = loginCsrf(nonce, key);
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function readCookie(req: express.Request, name: string): string {
  const header = req.header("cookie") ?? "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${name}=`)) continue;
    return decodeURIComponent(trimmed.slice(name.length + 1));
  }
  return "";
}

