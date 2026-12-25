import type express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import { getClient } from "../clients/repo.js";
import { receptionistConfig } from "../config.js";
import { isPlanKey, topupPricePence, type PlanKey, type TopupMinutes } from "../plans.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { hashToken, newToken } from "../tokens.js";
import { escapeHtml, sendPage, sendParagraphs } from "../web/html.js";
import { planCheckout, priceIdFor, topupCheckout } from "./checkout.js";
import { defaultStripeMail, receiveStripeEvent } from "./handle.js";
import { canChargeOverage, chargeOverage, renewalDraft } from "./overage.js";
import { constructStripeEvent } from "./verify.js";

let checkoutLimiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);
let trialLimiter = createRateLimiter([{ windowMs: 60 * 60_000, max: 5 }]);
let pageLimiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);

export function resetCheckoutLimitsForTests(): void {
  checkoutLimiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);
  trialLimiter = createRateLimiter([{ windowMs: 60 * 60_000, max: 5 }]);
  pageLimiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);
}

/**
 * GET /amber/checkout?plan=entry|plan200|plan300
 * An anonymous visit creates a Checkout Session and nothing in the database.
 * trial=1 starts the 7-day Entry trial. It asks for a card only when TRIAL_REQUIRES_CARD is on.
 */
export async function handleCheckout(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const planRaw = String(req.query.plan ?? "");
  if (!isPlanKey(planRaw)) {
    sendParagraphs(res, 400, "That plan is not available", ["Choose Entry, 200 Minutes or 300 Minutes."]);
    return;
  }
  const trial = req.query.trial === "1";
  if (trial && !receptionistConfig.trialEnabled) {
    sendParagraphs(res, 400, "A free trial is not available", ["You can still take a paid plan."]);
    return;
  }

  const visitor = req.ip || "unknown";
  const decision = (trial ? trialLimiter : checkoutLimiter).allow(`checkout:${visitor}`);
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    sendParagraphs(res, 429, "Please wait a moment", ["Too many checkout attempts. Try again shortly."]);
    return;
  }

  const plan: PlanKey = trial ? "entry" : planRaw;
  const priceId = priceIdFor(plan);
  const base = receptionistConfig.publicBaseUrl;
  const cancelUrl = cancelTarget();
  if (!runtime.stripe || !priceId || !base || !cancelUrl) {
    sendParagraphs(res, 503, "Checkout is not available yet", ["Please try again later, or reply to your AI Call Assist email."]);
    return;
  }

  const built = planCheckout({
    plan,
    priceId,
    trial,
    trialDays: receptionistConfig.trialDays,
    trialRequiresCard: receptionistConfig.trialRequiresCard,
    trialMinutes: receptionistConfig.trialMinutes,
    trialClockStart: receptionistConfig.trialClockStart,
    successUrl: `${base}/amber/welcome?cs={CHECKOUT_SESSION_ID}`,
    cancelUrl,
    allowPromotionCodes: receptionistConfig.stripeAllowPromoCodes,
  });
  try {
    const session = await runtime.stripe.createCheckoutSession(built);
    res.redirect(303, session.url);
  } catch (err) {
    console.error("[stripe] checkout session failed", err instanceof Error ? err.message : "error");
    sendParagraphs(res, 502, "Checkout is not available yet", ["Please try again later."]);
  }
}

function cancelTarget(): string {
  const product = receptionistConfig.wpProductUrl;
  if (!product) return "";
  return product.includes("#") ? product : `${product}#pricing`;
}

/** POST /amber/stripe/webhook. A bad signature is 400. A handler failure is 500 so Stripe retries. An invoice or subscription event that arrives before the client exists is stored and applied when checkout completes. */
export async function handleStripeWebhook(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const secret = receptionistConfig.stripeWebhookSecret;
  if (!secret) {
    res.status(503).json({ error: "webhook not configured" });
    return;
  }
  const header = req.header("stripe-signature") ?? undefined;
  const raw = (req as express.Request & { rawBody?: Buffer }).rawBody ?? Buffer.from("");
  let event;
  try {
    event = constructStripeEvent(raw, header, secret);
  } catch {
    res.status(400).json({ error: "invalid signature" });
    return;
  }
  try {
    await receiveStripeEvent(runtime.pool, event, {
      sendMail: runtime.sendMail ?? defaultStripeMail,
      now: runtime.now ?? (() => new Date()),
      gateway: runtime.stripe,
    });
    const draft = renewalDraft(event);
    // A failure here is left to the hourly sweep, so Stripe is not told to hold the invoice.
    if (draft && canChargeOverage(runtime.stripe)) {
      await chargeOverage(runtime.pool, runtime.stripe, { now: runtime.now?.(), draft }).catch((err: unknown) => {
        console.error("[overage] renewal charge failed", err instanceof Error ? err.message : "error");
      });
    }
    res.status(200).json({ received: true });
  } catch (err) {
    console.error("[stripe] webhook failed", event.type, err instanceof Error ? err.message : "error");
    res.status(500).json({ error: "webhook failed" });
  }
}

/**
 * GET /amber/welcome?cs=...
 * The session id is never written into the page or the log.
 */
export async function handleWelcome(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  if (!allowPage(req, res)) return;
  const sessionId = typeof req.query.cs === "string" ? req.query.cs : "";
  if (!sessionId || !runtime.stripe) {
    sendParagraphs(res, 400, "This link is not complete", ["Open the link from the payment page again."]);
    return;
  }
  let session;
  try {
    session = await runtime.stripe.retrieveCheckoutSession(sessionId);
  } catch (err) {
    console.error("[stripe] welcome lookup failed", err instanceof Error ? err.message : "error");
    sendParagraphs(res, 502, "We could not confirm the payment", ["Check your email for your set-up link."]);
    return;
  }
  if (!session || session.status !== "complete" || !session.customerId) {
    sendParagraphs(res, 200, "This payment is not complete", ["You can return to the pricing page and try again."]);
    return;
  }
  const trialComplete = session.metadata.trial === "true" && session.paymentStatus === "no_payment_required";
  if (session.paymentStatus !== "paid" && !trialComplete) {
    sendParagraphs(res, 200, "This payment is not complete", ["You can return to the pricing page and try again."]);
    return;
  }
  const poll = runtime.welcomePoll ?? { attempts: 20, delayMs: 500 };
  const clientId = await waitForClient(runtime, session.customerId, poll);
  if (!clientId) {
    sendParagraphs(res, 200, "Thanks", ["Thanks. Check your email for your set-up link."]);
    return;
  }
  const now = runtime.now?.() ?? new Date();
  const { token: csrf } = newToken();
  const created = await runtime.pool.query<{ id: string }>(
    `insert into sessions (client_id, role, csrf_secret, expires_at) values ($1, 'client', $2, $3) returning id`,
    [clientId, csrf, new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)],
  );
  res.cookie("amber_session", created.rows[0].id, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/amber",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
  res.redirect(302, "/amber/onboarding");
}

/** GET /amber/topup?t=...&pack=50|100 */
export async function handleTopup(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  if (!receptionistConfig.topupPricesConfirmed) {
    sendParagraphs(res, 200, "Top-ups are not available yet", ["Top-up packs are not on sale at the moment."]);
    return;
  }
  if (!allowPage(req, res)) return;
  const pack = typeof req.query.pack === "string" ? req.query.pack : "";
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (pack !== "50" && pack !== "100") {
    sendParagraphs(res, 400, "That top-up is not available", ["Choose 50 or 100 minutes."]);
    return;
  }
  const minutes = Number(pack) as TopupMinutes;
  const now = runtime.now?.() ?? new Date();
  const link = await runtime.pool.query<{ client_id: string; expires_at: Date }>(
    `select client_id, expires_at from magic_links
     where token_hash = $1 and purpose = 'topup' and client_id is not null`,
    [hashToken(token)],
  );
  const row = link.rows[0];
  if (!row || new Date(row.expires_at).getTime() <= now.getTime()) {
    sendParagraphs(res, 400, "This link has expired", ["Use the latest top-up link in your AI Call Assist email."]);
    return;
  }
  const client = await getClient(runtime.pool, row.client_id);
  const base = receptionistConfig.publicBaseUrl;
  const cancelUrl = cancelTarget();
  if (!client || !runtime.stripe || !base || !cancelUrl) {
    sendParagraphs(res, 503, "Top-ups are not available yet", ["Please try again later."]);
    return;
  }
  const built = topupCheckout({
    clientId: client.id,
    minutes,
    unitAmount: topupPricePence(client.plan, minutes),
    successUrl: `${base}/amber/topup/thanks`,
    cancelUrl,
  });
  try {
    const session = await runtime.stripe.createCheckoutSession(built);
    res.redirect(303, session.url);
  } catch (err) {
    console.error("[stripe] top-up session failed", err instanceof Error ? err.message : "error");
    sendParagraphs(res, 502, "Top-ups are not available yet", ["Please try again later."]);
  }
}

export function handleTopupThanks(_req: express.Request, res: express.Response): void {
  sendParagraphs(res, 200, "Thanks", ["Thanks. Your top-up minutes will be added shortly."]);
}

/** GET has no side effect. POST opens the Stripe Customer Portal, where the school can cancel. */
export async function handleBillingPortal(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  if (!allowPage(req, res)) return;
  const token = typeof req.query.t === "string" ? req.query.t : "";
  const now = runtime.now?.() ?? new Date();
  const link = await runtime.pool.query<{ client_id: string; expires_at: Date }>(
    `select client_id, expires_at from magic_links
     where token_hash = $1 and purpose = 'billing' and client_id is not null`,
    [hashToken(token)],
  );
  const row = link.rows[0];
  if (!row || new Date(row.expires_at).getTime() <= now.getTime()) {
    sendParagraphs(res, 400, "This link has expired", ["Use the latest billing link in your AI Call Assist email."]);
    return;
  }
  if (req.method === "GET") {
    const action = `/amber/billing/portal?t=${encodeURIComponent(token)}`;
    sendPage(
      res,
      200,
      "Manage billing",
      `<p>You can update your card or cancel. The plan runs to the end of the paid month. There is no refund for a part month.</p>
<form method="post" action="${escapeHtml(action)}">
<button type="submit">Manage billing</button>
</form>`,
    );
    return;
  }
  const client = await runtime.pool.query<{ stripe_customer_id: string | null }>(
    "select stripe_customer_id from clients where id = $1",
    [row.client_id],
  );
  const customerId = client.rows[0]?.stripe_customer_id;
  const base = receptionistConfig.publicBaseUrl;
  if (!runtime.stripe || !customerId || !base) {
    sendParagraphs(res, 503, "Billing is not available yet", ["Please try again later."]);
    return;
  }
  try {
    const session = await runtime.stripe.createPortalSession({
      customerId,
      returnUrl: `${base}/amber/billing/return`,
      ...(receptionistConfig.stripePortalConfigurationId
        ? { configurationId: receptionistConfig.stripePortalConfigurationId }
        : {}),
    });
    res.redirect(303, session.url);
  } catch (err) {
    console.error("[stripe] portal session failed", err instanceof Error ? err.message : "error");
    sendParagraphs(res, 502, "Billing is not available yet", ["Please try again later."]);
  }
}

export function handleBillingReturn(_req: express.Request, res: express.Response): void {
  sendParagraphs(res, 200, "Billing", ["You can close this page and return to your email."]);
}

function allowPage(req: express.Request, res: express.Response): boolean {
  const decision = pageLimiter.allow(`page:${req.ip || "unknown"}`);
  if (decision.ok) return true;
  res.setHeader("Retry-After", String(decision.retryAfterSeconds));
  sendParagraphs(res, 429, "Please wait a moment", ["Too many attempts. Try again shortly."]);
  return false;
}

async function waitForClient(
  runtime: ReceptionistRuntime,
  customerId: string,
  poll: { attempts: number; delayMs: number },
): Promise<string | undefined> {
  for (let attempt = 0; attempt < poll.attempts; attempt += 1) {
    const found = await runtime.pool.query<{ id: string }>(
      "select id from clients where stripe_customer_id = $1",
      [customerId],
    );
    if (found.rows[0]) return found.rows[0].id;
    if (attempt < poll.attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, poll.delayMs));
    }
  }
  return undefined;
}
