import type express from "express";
import { deleteAccountPage } from "./delete-account.js";
import { weeklySummaryOff } from "./weekly-summary.js";
import { qualificationFromDetails } from "../calls/qualification.js";
import { createRateLimiter } from "../../mirra-guard.js";
import { getClient } from "../clients/repo.js";
import { receptionistConfig } from "../config.js";
import { topupPricePence, type TopupMinutes } from "../plans.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { topupCheckout } from "../stripe/checkout.js";
import {
  bearerToken,
  consumeCompanionProof,
  createAppSession,
  findClientByOwnerEmail,
  issueCompanionLink,
  neutralAuthResponse,
  readAppSession,
  revokeAppSession,
  type CompanionSession,
} from "./auth.js";
import { checkPasswordLogin, passwordProblem, setPassword } from "./password.js";
import { readAppScan, startAppScan } from "./scan.js";
import { mountCalendarRoutes } from "../calendar/routes.js";
import { companionCallUrl } from "./email.js";
import { getLiveCall, listLiveCalls, takeLiveCall } from "./live.js";
import { loadCompanionProfile } from "./profile.js";
import { applyCompanionSettings, type SettingsPatch } from "./settings.js";
import { LEAD_LABELS, type LeadLabel } from "./transcripts.js";

let linkLimiter = createRateLimiter([
  { windowMs: 15 * 60_000, max: 5 },
  { windowMs: 60 * 60_000, max: 12 },
]);
let verifyLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 10 }]);
let verifyEmailLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 10 }]);
let passwordIpLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 20 }]);
let passwordEmailLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 8 }]);
let apiLimiter = createRateLimiter([{ windowMs: 60_000, max: 60 }]);
// The app asks about a live call every second or two, so it has its own allowance.
let liveLimiter = createRateLimiter([{ windowMs: 60_000, max: 150 }]);

export function resetCompanionLimitsForTests(): void {
  linkLimiter = createRateLimiter([
    { windowMs: 15 * 60_000, max: 5 },
    { windowMs: 60 * 60_000, max: 12 },
  ]);
  verifyLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 10 }]);
  verifyEmailLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 10 }]);
  passwordIpLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 20 }]);
  passwordEmailLimiter = createRateLimiter([{ windowMs: 15 * 60_000, max: 8 }]);
  apiLimiter = createRateLimiter([{ windowMs: 60_000, max: 60 }]);
  liveLimiter = createRateLimiter([{ windowMs: 60_000, max: 150 }]);
}

export function mountCompanionApi(router: express.Router, runtime?: ReceptionistRuntime): void {
  router.use("/api/amber", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  const guard = (res: express.Response, run: () => Promise<void>) => {
    if (!runtime?.enabled) {
      res.status(404).json({ error: "not found" });
      return;
    }
    void run().catch((err: unknown) => {
      console.error("[companion] request failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).json({ error: "Something went wrong." });
    });
  };

  router.post("/api/amber/auth/request-link", (req, res) => guard(res, () => requestLink(req, res, runtime!)));
  router.post("/api/amber/auth/verify", (req, res) => guard(res, () => verify(req, res, runtime!)));
  router.post("/api/amber/auth/password-login", (req, res) => guard(res, () => passwordLogin(req, res, runtime!)));
  router.post("/api/amber/password", (req, res) => guard(res, () => changePassword(req, res, runtime!)));
  router.post("/api/amber/auth/logout", (req, res) => guard(res, () => logout(req, res, runtime!)));
  router.get("/api/amber/me", (req, res) => guard(res, () => me(req, res, runtime!)));
  router.get("/api/amber/calls", (req, res) => guard(res, () => listCalls(req, res, runtime!)));
  router.get("/api/amber/calls/:id", (req, res) => guard(res, () => callDetail(req, res, runtime!)));
  router.patch("/api/amber/calls/:id/label", (req, res) => guard(res, () => setCallLabel(req, res, runtime!)));
  router.patch("/api/amber/settings", (req, res) => guard(res, () => patchSettings(req, res, runtime!)));
  mountCalendarRoutes(router, guard, requireSession, runtime);
  router.get("/amber/delete-account", (_req, res) => deleteAccountPage(res));
  router.get("/amber/weekly-summary/off", (req, res) => guard(res, () => weeklySummaryOff(req, res, runtime!)));
  router.post("/amber/weekly-summary/off", (req, res) => guard(res, () => weeklySummaryOff(req, res, runtime!)));
  router.post("/api/amber/scan", (req, res) => guard(res, () => startScan(req, res, runtime!)));
  router.get("/api/amber/scan/:id", (req, res) => guard(res, () => scanResult(req, res, runtime!)));
  router.get("/api/amber/live", (req, res) => guard(res, () => liveList(req, res, runtime!)));
  router.get("/api/amber/live/:callSid", (req, res) => guard(res, () => liveDetail(req, res, runtime!)));
  router.post("/api/amber/live/:callSid/take", (req, res) => guard(res, () => liveTake(req, res, runtime!)));
  router.post("/api/amber/push-token", (req, res) => guard(res, () => pushToken(req, res, runtime!)));
  router.post("/api/amber/topup", (req, res) => guard(res, () => topup(req, res, runtime!)));
  router.post("/api/amber/billing-portal", (req, res) => guard(res, () => billingPortal(req, res, runtime!)));
}

async function requestLink(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const visitor = req.ip || "unknown";
  const decision = linkLimiter.allow(`companion-link:${visitor}`);
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    res.status(429).json({ error: "Please wait a moment and try again." });
    return;
  }
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  const now = runtime.now?.() ?? new Date();
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const client = await findClientByOwnerEmail(runtime.pool, email);
    if (client) {
      const issued = await issueCompanionLink(runtime.pool, client.id, now);
      const name = client.assistant_name || "Amber";
      const school = client.school_name || "your school";
      const text = [
        `Sign in to ${name} for ${school}.`,
        "",
        `Enter this code in the AI Call Assist app within 15 minutes: ${issued.code}`,
        "",
        "If you did not ask to sign in, you can ignore this email.",
      ].join("\n");
      try {
        if (runtime.sendMail) {
          await runtime.sendMail({
            to: client.contact_email,
            subject: `Your ${name} sign-in code`,
            text,
          });
        }
      } catch (err) {
        console.error("[companion] sign-in email failed", err instanceof Error ? err.name : "error");
      }
    }
  }
  res.status(200).json(neutralAuthResponse());
}

async function verify(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const visitor = req.ip || "unknown";
  const byIp = verifyLimiter.allow(`companion-verify:${visitor}`);
  // Per account too, so a 6-digit code cannot be guessed from many addresses.
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const decision = byIp.ok && email ? verifyEmailLimiter.allow(`companion-verify-email:${email}`) : byIp;
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    res.status(429).json({ error: "Please wait a moment and try again." });
    return;
  }
  const now = runtime.now?.() ?? new Date();
  const consumed = await consumeCompanionProof(
    runtime.pool,
    {
      token: typeof req.body?.token === "string" ? req.body.token : undefined,
      email: typeof req.body?.email === "string" ? req.body.email : undefined,
      code: typeof req.body?.code === "string" ? req.body.code : undefined,
    },
    now,
  );
  if (!consumed.ok) {
    res.status(401).json({ error: "That sign-in link or code is not valid." });
    return;
  }
  const session = await createAppSession(runtime.pool, consumed.clientId, now);
  res.status(200).json({
    token: session.token,
    token_type: "Bearer",
    expires_at: session.expiresAt.toISOString(),
  });
}

async function passwordLogin(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const byIp = passwordIpLimiter.allow(`companion-password:${req.ip || "unknown"}`);
  const decision = byIp.ok ? passwordEmailLimiter.allow(`companion-password-email:${email.toLowerCase()}`) : byIp;
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    res.status(429).json({ error: "Too many attempts. Wait a few minutes, or sign in with an emailed code." });
    return;
  }
  const clientId = await checkPasswordLogin(runtime.pool, email, password);
  if (!clientId) {
    res.status(401).json({ error: "That email or password is not right." });
    return;
  }
  const session = await createAppSession(runtime.pool, clientId, runtime.now?.() ?? new Date());
  res.status(200).json({
    token: session.token,
    token_type: "Bearer",
    expires_at: session.expiresAt.toISOString(),
  });
}

async function changePassword(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const problem = passwordProblem(password);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  await setPassword(runtime.pool, {
    clientId: session.clientId,
    sessionId: session.id,
    password,
    now: runtime.now?.() ?? new Date(),
  });
  res.status(200).json({ ok: true });
}

async function startScan(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const started = await startAppScan(runtime.pool, session.clientId, runtime.now?.() ?? new Date(), runtime.scan);
  if (!started.ok) {
    res.status(started.status).json({ error: started.error });
    return;
  }
  res.status(202).json({ scan_id: started.scanId });
}

async function scanResult(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const id = String(req.params.id ?? "");
  const found = /^[0-9a-f-]{36}$/i.test(id) ? await readAppScan(runtime.pool, session.clientId, id) : undefined;
  if (!found) {
    res.status(404).json({ error: "not found" });
    return;
  }
  res.status(200).json(found);
}

async function logout(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const pushToken = typeof req.body?.expo_push_token === "string" ? req.body.expo_push_token.trim() : "";
  if (pushToken) {
    await runtime.pool.query("delete from client_push_tokens where client_id = $1 and expo_push_token = $2", [
      session.clientId,
      pushToken,
    ]);
  }
  await revokeAppSession(runtime.pool, session.id, runtime.now?.() ?? new Date());
  res.status(200).json({ ok: true });
}

async function me(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const profile = await loadCompanionProfile(runtime.pool, session.clientId, runtime.now?.() ?? new Date());
  if (!profile) {
    res.status(404).json({ error: "not found" });
    return;
  }
  const { stripe_customer_id: _customer, plan_key: _plan, ...body } = profile;
  res.status(200).json(body);
}

/** Flags from every lead on the call, so a later note cannot hide an urgent one. */
const LEAD_FLAGS_SQL = `(select jsonb_build_object(
              'urgent', bool_or(l.details->>'urgency' = 'urgent_today'),
              'short_notice', bool_or(l.details->>'short_notice_test' = 'true'),
              'out_of_area', bool_or(l.details->>'out_of_area' = 'true'),
              'category', (array_agg(l.details->>'call_category' order by l.created_at desc)
                           filter (where l.details->>'call_category' is not null))[1])
              from leads l join calls c on c.id = l.call_id
             where c.xai_call_id = call_transcripts.call_sid and c.client_id = call_transcripts.client_id) as lead_flags`;

async function listCalls(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const now = runtime.now?.() ?? new Date();
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const outcome = typeof req.query.outcome === "string" ? req.query.outcome : "";
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const label = typeof req.query.label === "string" ? req.query.label : "";
  if (label && !LEAD_LABELS.includes(label as LeadLabel)) {
    res.status(400).json({ error: "Choose new, contacted, booked or not_interested." });
    return;
  }
  if (outcome && !["enquiry", "out_of_hours_message", "transferred", "other"].includes(outcome)) {
    res.status(400).json({ error: "Choose enquiry, out_of_hours_message, transferred or other." });
    return;
  }
  const outOfArea = typeof req.query.out_of_area === "string" ? req.query.out_of_area : "";
  if (outOfArea && outOfArea !== "true" && outOfArea !== "false") {
    res.status(400).json({ error: "Choose true or false for out_of_area." });
    return;
  }
  const result = await runtime.pool.query(
    `select id, call_sid, caller_number, callback_number, call_reason, outcome,
            needs_you_headline, needs_you_summary, summary_headline, summary_body,
            dualcontrol_synced, started_at, duration_seconds, expires_at, lead_label,
            (select l.details from leads l join calls c on c.id = l.call_id
              where c.xai_call_id = call_transcripts.call_sid and c.client_id = call_transcripts.client_id
              order by l.created_at desc limit 1) as lead_details,
            ${LEAD_FLAGS_SQL}
     from call_transcripts
     where client_id = $1
       and started_at >= $2
       and expires_at > $3
       and ($4 = '' or outcome = $4)
       and ($6 = '' or lead_label = $6)
       and (
         $5 = ''
         or caller_number ilike '%' || $5 || '%'
         or callback_number ilike '%' || $5 || '%'
         or call_reason ilike '%' || $5 || '%'
         or coalesce(summary_headline, '') ilike '%' || $5 || '%'
         or coalesce(summary_body, '') ilike '%' || $5 || '%'
         or coalesce(needs_you_headline, '') ilike '%' || $5 || '%'
       )
     order by started_at desc`,
    [session.clientId, since, now, outcome, q, label],
  );
  const calls = result.rows.map(publicCall);
  res.status(200).json({ calls: outOfArea ? calls.filter((call) => String(call.out_of_area) === outOfArea) : calls });
}

async function callDetail(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const id = String(req.params.id ?? "");
  const now = runtime.now?.() ?? new Date();
  const result = await runtime.pool.query(
    `select id, call_sid, caller_number, callback_number, call_reason, outcome,
            needs_you_headline, needs_you_summary, summary_headline, summary_body,
            transcript_turns, dualcontrol_synced, started_at, duration_seconds, expires_at, taken_over_at, lead_label,
            (select l.details from leads l join calls c on c.id = l.call_id
              where c.xai_call_id = call_transcripts.call_sid and c.client_id = call_transcripts.client_id
              order by l.created_at desc limit 1) as lead_details,
            ${LEAD_FLAGS_SQL}
     from call_transcripts
     where id = $1 and client_id = $2 and expires_at > $3`,
    [id, session.clientId, now],
  );
  const row = result.rows[0];
  if (!row) {
    res.status(404).json({ error: "not found" });
    return;
  }
  res.status(200).json({
    ...publicCall(row),
    taken_over_from_app: row.taken_over_at != null,
    transcript_turns: Array.isArray(row.transcript_turns) ? row.transcript_turns : [],
  });
}

async function setCallLabel(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const label = (req.body as { label?: unknown } | undefined)?.label;
  if (typeof label !== "string" || !LEAD_LABELS.includes(label as LeadLabel)) {
    res.status(400).json({ error: "Choose new, contacted, booked or not_interested." });
    return;
  }
  const now = runtime.now?.() ?? new Date();
  // Only the label changes. The summary, transcript, outcome and expiry are left alone.
  const result = await runtime.pool.query<{ id: string; lead_label: string }>(
    `update call_transcripts set lead_label = $3
     where id = $1 and client_id = $2 and expires_at > $4
     returning id, lead_label`,
    [String(req.params.id ?? ""), session.clientId, label, now],
  );
  const row = result.rows[0];
  if (!row) {
    res.status(404).json({ error: "not found" });
    return;
  }
  res.status(200).json({ id: row.id, lead_label: row.lead_label });
}

async function patchSettings(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const body = (req.body ?? {}) as SettingsPatch;
  const updated = await applyCompanionSettings(runtime.pool, session.clientId, body, runtime.now?.() ?? new Date(), runtime.encryptionKey);
  if (!updated.ok) {
    res.status(400).json({ error: "Check the settings and try again.", errors: updated.errors });
    return;
  }
  const profile = await loadCompanionProfile(runtime.pool, session.clientId, runtime.now?.() ?? new Date());
  if (!profile) {
    res.status(404).json({ error: "not found" });
    return;
  }
  const { stripe_customer_id: _customer, plan_key: _plan, ...rest } = profile;
  res.status(200).json(rest);
}

async function pushToken(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const token = typeof req.body?.expo_push_token === "string" ? req.body.expo_push_token.trim() : "";
  const platform = typeof req.body?.platform === "string" ? req.body.platform.trim().toLowerCase() : "";
  if (!token.startsWith("ExponentPushToken[") && !token.startsWith("ExpoPushToken[")) {
    res.status(400).json({ error: "Enter a valid Expo push token." });
    return;
  }
  if (platform !== "android" && platform !== "ios") {
    res.status(400).json({ error: "Choose android or ios." });
    return;
  }
  // A phone is signed in to one school at a time.
  await runtime.pool.query("delete from client_push_tokens where expo_push_token = $1 and client_id <> $2", [
    token,
    session.clientId,
  ]);
  await runtime.pool.query(
    `insert into client_push_tokens (client_id, expo_push_token, platform)
     values ($1, $2, $3)
     on conflict (client_id, expo_push_token)
     do update set platform = excluded.platform, updated_at = now()`,
    [session.clientId, token, platform],
  );
  res.status(200).json({ ok: true });
}

async function topup(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  if (!receptionistConfig.topupPricesConfirmed) {
    res.status(503).json({ error: "Top-ups are not available yet." });
    return;
  }
  const pack = Number(req.body?.pack ?? req.body?.minutes);
  if (pack !== 50 && pack !== 100) {
    res.status(400).json({ error: "Choose a 50-minute or 100-minute pack." });
    return;
  }
  const minutes = pack as TopupMinutes;
  const client = await getClient(runtime.pool, session.clientId);
  const base = receptionistConfig.publicBaseUrl;
  if (!client || !runtime.stripe || !base) {
    res.status(503).json({ error: "Top-ups are not available yet." });
    return;
  }
  const built = topupCheckout({
    clientId: client.id,
    minutes,
    unitAmount: topupPricePence(client.plan, minutes),
    successUrl: `${base}/amber/topup/thanks`,
    cancelUrl: companionCallUrl(base),
  });
  try {
    const checkout = await runtime.stripe.createCheckoutSession(built);
    res.status(200).json({ url: checkout.url });
  } catch (err) {
    console.error("[companion] top-up session failed", err instanceof Error ? err.message : "error");
    res.status(502).json({ error: "Top-ups are not available yet." });
  }
}

async function billingPortal(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime);
  if (!session) return;
  const client = await runtime.pool.query<{ stripe_customer_id: string | null }>(
    "select stripe_customer_id from clients where id = $1",
    [session.clientId],
  );
  const customerId = client.rows[0]?.stripe_customer_id;
  const base = receptionistConfig.publicBaseUrl;
  if (!runtime.stripe || !customerId || !base) {
    res.status(503).json({ error: "Billing is not available yet." });
    return;
  }
  try {
    const portal = await runtime.stripe.createPortalSession({
      customerId,
      returnUrl: `${base}/amber/billing/return`,
      ...(receptionistConfig.stripePortalConfigurationId
        ? { configurationId: receptionistConfig.stripePortalConfigurationId }
        : {}),
    });
    res.status(200).json({ url: portal.url });
  } catch (err) {
    console.error("[companion] portal session failed", err instanceof Error ? err.message : "error");
    res.status(502).json({ error: "Billing is not available yet." });
  }
}

async function liveList(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime, liveLimiter);
  if (!session) return;
  const calls = await listLiveCalls(runtime.pool, session.clientId, runtime.now?.() ?? new Date());
  res.status(200).json({ calls });
}

async function liveDetail(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime, liveLimiter);
  if (!session) return;
  const since = Number.parseInt(String(req.query.since ?? "0"), 10);
  const call = await getLiveCall(
    runtime.pool,
    session.clientId,
    String(req.params.callSid ?? ""),
    runtime.now?.() ?? new Date(),
    Number.isFinite(since) && since > 0 ? since : 0,
  );
  if (!call) {
    res.status(404).json({ error: "not found" });
    return;
  }
  res.status(200).json(call);
}

async function liveTake(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await requireSession(req, res, runtime, liveLimiter);
  if (!session) return;
  // The body is ignored on purpose: the app cannot choose where the call goes.
  const result = await takeLiveCall(runtime.pool, {
    clientId: session.clientId,
    callSid: String(req.params.callSid ?? ""),
    now: runtime.now?.() ?? new Date(),
    fetchImpl: runtime.fetchImpl,
    announceDelayMs: runtime.liveAnnounceDelayMs,
  });
  res.status(result.status).json(result.body);
}

async function requireSession(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
  limiter: typeof apiLimiter = apiLimiter,
): Promise<CompanionSession | undefined> {
  const visitor = req.ip || "unknown";
  const decision = limiter.allow(`companion-api:${visitor}`);
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    res.status(429).json({ error: "Please wait a moment and try again." });
    return undefined;
  }
  const session = await readAppSession(runtime.pool, bearerToken(req.header("authorization")), runtime.now?.() ?? new Date());
  if (!session) {
    res.status(401).json({ error: "Sign in to continue." });
    return undefined;
  }
  return session;
}

function publicCall(row: Record<string, unknown>) {
  const flags = (row.lead_flags ?? {}) as { urgent?: boolean | null; category?: string | null; short_notice?: boolean | null; out_of_area?: boolean | null };
  return {
    urgency: flags.urgent ? "urgent_today" : "normal",
    call_category: flags.category ?? null,
    short_notice_test: flags.short_notice === true,
    out_of_area: flags.out_of_area === true,
    id: row.id,
    call_sid: row.call_sid,
    caller_number: row.caller_number,
    callback_number: row.callback_number,
    call_reason: row.call_reason,
    outcome: row.outcome,
    needs_you_headline: row.needs_you_headline,
    needs_you_summary: row.needs_you_summary,
    summary_headline: row.summary_headline,
    summary_body: row.summary_body,
    dualcontrol_synced: row.dualcontrol_synced,
    started_at: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
    duration_seconds: row.duration_seconds,
    expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
    lead_label: row.lead_label ?? "new",
    qualification: qualificationFromDetails(row.lead_details),
  };
}
