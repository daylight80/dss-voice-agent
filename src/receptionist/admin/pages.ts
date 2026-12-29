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
import { sendContinuePage, escapeHtml, sendAmberPage } from "../web/html.js";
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
const LOGIN_COOKIE = "amber_admin_login";
const LOGIN_CONFIRMATION = "If that email address is authorised, we've sent a sign-in link.";
const LOGIN_RULES = [{ windowMs: 15 * 60_000, max: 5 }];

let loginLimiter = createRateLimiter(LOGIN_RULES);

export function resetAdminLoginLimitsForTests(): void {
  loginLimiter = createRateLimiter(LOGIN_RULES);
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
  const { token: csrfSecret } = newToken();
  const session = await pool.query<{ id: string }>(
    `insert into sessions (role, csrf_secret, expires_at) values ('admin', $1, $2) returning id`,
    [csrfSecret, new Date(now.getTime() + 12 * 60 * 60 * 1000)],
  );
  await pool.query("update magic_links set used_at = $2 where id = $1", [link.id, now]);
  return session.rows[0].id;
}

type AdminSession = { id: string; csrfSecret: string };

async function readAdmin(pool: pg.Pool, req: express.Request, now: Date): Promise<AdminSession | undefined> {
  const header = req.header("cookie") ?? "";
  let id = "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("amber_session=")) id = decodeURIComponent(trimmed.slice("amber_session=".length));
  }
  if (!id) return undefined;
  const found = await pool.query<{ id: string; csrf_secret: string; expires_at: Date }>(
    `select id, csrf_secret, expires_at from sessions where id = $1 and role = 'admin'`,
    [id],
  );
  const row = found.rows[0];
  if (!row || new Date(row.expires_at).getTime() <= now.getTime()) return undefined;
  return { id: row.id, csrfSecret: row.csrf_secret };
}

export async function handleAdmin(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const now = runtime.now?.() ?? new Date();
  if (req.path === "/amber/admin/magic") {
    if (req.method !== "POST") {
      const token = typeof req.query.t === "string" ? req.query.t : "";
      sendContinuePage(res, `/amber/admin/magic?t=${encodeURIComponent(token)}`, "Sign in to admin");
      return;
    }
    const sessionId = await openAdminLink(runtime.pool, typeof req.query.t === "string" ? req.query.t : "", now);
    if (!sessionId) {
      send(res, 400, "This link cannot be used", "<p>Ask for a new admin link.</p>");
      return;
    }
    res.cookie("amber_session", sessionId, { httpOnly: true, secure: true, sameSite: "lax", path: "/amber", maxAge: 12 * 60 * 60 * 1000 });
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
  const items = rows.rows
    .map(
      (row) =>
        `<li><a href="/amber/admin/clients/${row.id}">${escapeHtml(row.school_name || "Unnamed school")}</a> ${escapeHtml(row.plan)} ${escapeHtml(row.status)} ${escapeHtml(row.e164 || "no number")} ${escapeHtml(row.used)} minutes${trialSummary(row) ? ` (${escapeHtml(trialSummary(row))})` : ""}</li>`,
    )
    .join("");
  send(
    res,
    200,
    "Schools",
    `${banner()}${retireNotice(notice)}${settings()}<ul>${items || "<li>No schools yet.</li>"}</ul>${await poolSection(runtime, csrf)}${purgeForm(csrf)}`,
  );
}

async function poolSection(runtime: ReceptionistRuntime, csrf: string): Promise<string> {
  const numbers = await listPoolNumbers(runtime.pool);
  const base = receptionistConfig.publicBaseUrl;
  const items = numbers
    .map((row) => {
      const webhook = `${base}/webhooks/xai/pool/${row.id}`;
      if (row.state === "pending_registration") return pendingRow(row, webhook, csrf);
      const school = row.state === "assigned" ? row.school_name || "Assigned school" : "";
      const held = row.state === "held" && row.held_until ? ` held until ${row.held_until.toISOString()}` : "";
      const wired = row.pre_wired ? "pre-wired" : "not pre-wired";
      return [
        "<li>",
        `${escapeHtml(row.e164)} ${escapeHtml(row.number_type)} ${escapeHtml(row.state)}`,
        school ? ` ${escapeHtml(school)}` : "",
        escapeHtml(held),
        ` ${escapeHtml(wired)}`,
        `<br>Webhook URL: <input readonly value="${escapeHtml(webhook)}" size="64">`,
        `<form method="post" action="/amber/admin">`,
        `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
        `<input type="hidden" name="action" value="update_pool_secret">`,
        `<input type="hidden" name="pool_id" value="${escapeHtml(row.id)}">`,
        `<label>New webhook secret <input name="webhook_secret" type="password" autocomplete="off"></label>`,
        `<button type="submit">Update webhook secret</button>`,
        END("form"),
        row.state === "assigned"
          ? ""
          : `<form method="post" action="/amber/admin"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="mark_pool_available"><input type="hidden" name="pool_id" value="${escapeHtml(row.id)}"><button type="submit">Mark available</button>${END("form")}`,
        canRetirePoolNumber(row)
          ? [
              `<form method="post" action="/amber/admin">`,
              `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
              `<input type="hidden" name="action" value="retire_pool">`,
              `<input type="hidden" name="pool_id" value="${escapeHtml(row.id)}">`,
              `<label>Type ${escapeHtml(row.e164)} to confirm <input name="confirm" autocomplete="off"></label>`,
              `<button type="submit">Retire (release to Twilio)</button>`,
              END("form"),
            ].join("")
          : "",
        "</li>",
      ].join("");
    })
    .join("");
  return [
    "<h2>Number pool</h2>",
    `<ul>${items || "<li>No pool numbers yet.</li>"}</ul>`,
    `<form method="post" action="/amber/admin">`,
    `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
    `<input type="hidden" name="action" value="add_pool">`,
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
    `<button type="submit">Add pre-wired number</button>`,
    END("form"),
    registerForm(csrf),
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
  return [
    "<li>",
    `${escapeHtml(row.e164)} ${escapeHtml(row.number_type)} <strong>Waiting for xAI registration</strong>`,
    row.registration_error ? `<p>${escapeHtml(row.registration_error)}</p>` : "",
    `<br>Webhook URL: <input readonly value="${escapeHtml(webhook)}" size="64">`,
    poolForm(csrf, "retry_pool_registration", row.id, "", "Retry xAI registration"),
    poolForm(
      csrf,
      "complete_pool_registration",
      row.id,
      [
        `<label>xAI phone ID <input name="xai_phone_id" required></label>`,
        `<label>xAI webhook secret <input name="webhook_secret" type="password" autocomplete="off" required></label>`,
        tickBox("confirm_webhook", "The xAI registration for this number points to the webhook URL shown above"),
      ].join(""),
      "Complete manually",
    ),
    row.cleanup_outstanding ? "" : poolForm(csrf, "discard_pool_number", row.id, "", "Discard"),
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
  ].join("");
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
    send(res, 404, "Not available", "<p>Not available.</p>");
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
  send(
    res,
    200,
    row.school_name || "School",
    [
      banner(),
      `<p>Status: ${escapeHtml(row.status)}. Plan: ${escapeHtml(row.plan)}. Assistant: ${escapeHtml(row.assistant_name || "")}.</p>`,
      trialSummary(row) ? `<p>Trial: ${escapeHtml(trialSummary(row))}.</p>` : "",
      `<p>${escapeHtml(dual)}</p>`,
      `<p>Extra minutes not yet charged: ${extraMinutes}, ${escapeHtml(formatPence(extraPence))}.</p>`,
      `<h2>Provisioning</h2><ul>${stepList || "<li>No steps.</li>"}</ul>`,
      testCallSection(testCall, testStep),
      `<h2>Scan results</h2><ul>${factList || "<li>No scan facts.</li>"}</ul>`,
      `<h2>Script</h2><ul>${versions || "<li>No script.</li>"}</ul>`,
      `<h2>Enquiries</h2><ul>${leadList || "<li>No enquiries.</li>"}</ul>`,
      form(clientId, csrf, "pause", "Pause"),
      form(clientId, csrf, "resume", "Resume"),
      form(clientId, csrf, "cancel", "Cancel at period end"),
      form(clientId, csrf, "retry", "Retry provisioning"),
      `<form method="post" action="/amber/admin/clients/${clientId}">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<input type="hidden" name="action" value="erase">`,
      `<label for="caller">Erase a caller number</label>`,
      `<input id="caller" name="value">`,
      `<button type="submit">Erase</button>`,
      END("form"),
      `<form method="post" action="/amber/admin/clients/${clientId}">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<input type="hidden" name="action" value="rerender">`,
      `<label for="assistant">Receptionist name</label>`,
      `<input id="assistant" name="value" value="${escapeHtml(row.assistant_name || "Amber")}">`,
      `<button type="submit">Save and re-render</button>`,
      END("form"),
      `<h2>Delete school</h2>`,
      `<p>This cannot be undone. Cancel the plan in Stripe first. Billing records and the free trial email are kept.</p>`,
      `<form method="post" action="/amber/admin/clients/${clientId}">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<input type="hidden" name="action" value="delete_school">`,
      `<label for="confirm-delete">Type ${escapeHtml(deletionConfirmText(row))} to confirm</label>`,
      `<input id="confirm-delete" name="confirm" autocomplete="off">`,
      `<button type="submit">Delete school</button>`,
      END("form"),
    ].join(""),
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
  if (notice === "retired-dry-run") {
    return "<p>The number was retired in dry-run mode. No Twilio or xAI call was made.</p>";
  }
  if (notice === "retired") return "<p>The number was released to Twilio and marked retired.</p>";
  if (notice === "already-retired") return "<p>That number is already retired.</p>";
  if (notice === "pool-ready") return "<p>The number is registered and available.</p>";
  if (notice === "pool-discarded") return "<p>The pending number was discarded. Nothing was changed in Twilio or xAI.</p>";
  return "";
}

function purgeForm(csrf: string): string {
  return `<form method="post" action="/amber/admin"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="purge"><button type="submit">Purge expired records</button>${END("form")}`;
}

function banner(): string {
  if (!receptionistConfig.provisioningDryRun) return "";
  return "<p>Dry-run is on. No number is bought.</p>";
}

function settings(): string {
  return `<p>Number type ${escapeHtml(receptionistConfig.numberType)}. Trial minutes are set in configuration. Top-up prices are confirmed.</p>`;
}

function showLogin(res: express.Response, runtime: ReceptionistRuntime): void {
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
    200,
    "Admin sign-in",
    [
      "<p>Enter the admin email address. If it is authorised, we will send a sign-in link.</p>",
      `<form method="post" action="/amber/admin/login">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<label for="email">Email address</label>`,
      `<input id="email" name="email" type="email" autocomplete="username">`,
      `<button type="submit">Send sign-in link</button>`,
      END("form"),
    ].join(""),
  );
}

async function requestAdminLink(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
  now: Date,
): Promise<void> {
  const nonce = readCookie(req, LOGIN_COOKIE);
  if (!nonce || !loginCsrfMatches(nonce, runtime.encryptionKey, String(req.body?.csrf ?? ""))) {
    send(res, 400, "Please try again", "<p>The form expired. Open the sign-in page again.</p>");
    return;
  }
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const visitor = req.ip || "unknown";
  const ipDecision = loginLimiter.allow(`admin-login:${visitor}`);
  const emailDecision = loginLimiter.allow(`admin-login-email:${email || "blank"}`);
  if (!ipDecision.ok || !emailDecision.ok) {
    const retry = Math.max(ipDecision.ok ? 0 : ipDecision.retryAfterSeconds, emailDecision.ok ? 0 : emailDecision.retryAfterSeconds);
    res.setHeader("Retry-After", String(retry || 1));
    send(res, 429, "Please wait a moment", "<p>Too many sign-in attempts. Try again shortly.</p>");
    return;
  }
  const token = await issueAdminLink(runtime.pool, email, now);
  if (token) await emailAdminLink(runtime, token);
  send(res, 200, "Check your email", `<p>${escapeHtml(LOGIN_CONFIRMATION)}</p>`);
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

function send(res: express.Response, status: number, title: string, body: string): void {
  sendAmberPage(res, status, title, body);
}
