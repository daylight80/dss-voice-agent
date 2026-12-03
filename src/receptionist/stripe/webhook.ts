/**
 * Stripe events drive plans, minutes and status. The Stripe account may carry
 * other products, so anything that is not an Amber price or customer is ignored.
 * Handlers are safe to run again: a failure returns 500 and Stripe retries.
 */

import type express from "express";
import { formatLondonDay } from "../../london-time.js";
import { createMagicLink } from "../approval/tokens.js";
import { addTopup, openPeriod } from "../calls/usage.js";
import { transition } from "../clients/state.js";
import { onboardingLink, paymentFailed, topupReceipt } from "../email/templates.js";
import { isPlanKey, PACK_SIZES, PLAN_KEYS, PLANS, type PackSize, type PlanKey } from "../plans.js";
import type { CheckoutSession, StripeEvent, Subscription } from "./api.js";
import type { BillingDeps } from "./billing.js";

type InvoiceLine = {
  period?: { start: number; end: number };
  price?: { id?: string } | null;
  pricing?: { price_details?: { price?: unknown } } | null;
};

type Invoice = {
  customer?: unknown;
  subscription?: unknown;
  billing_reason?: string;
  parent?: { subscription_details?: { subscription?: unknown } | null } | null;
  lines?: { data: InvoiceLine[] };
};

/** Stripe sends either an id or the whole object. */
const idOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : (value as { id?: string } | null | undefined)?.id;

const at = (seconds: number) => new Date(seconds * 1000);
const DAY_MS = 86_400_000;

function planForPrice(deps: BillingDeps, priceId: string | undefined): PlanKey | undefined {
  return PLAN_KEYS.find((plan) => priceId !== undefined && deps.billing.prices[plan] === priceId);
}

type Client = { id: string; status: string; contact_email: string; payment_failed_at: Date | null };

async function clientBy(deps: BillingDeps, column: "stripe_customer_id" | "stripe_subscription_id", value: unknown) {
  const id = idOf(value);
  if (!id) return undefined;
  const result = await deps.pool.query<Client>(
    `select id, status, contact_email, payment_failed_at from clients where ${column} = $1`,
    [id],
  );
  return result.rows[0];
}

/** Tell Grant. A failure here must not make Stripe redo the whole event. */
async function tellGrant(deps: BillingDeps, clientId: string, subject: string, text: string): Promise<void> {
  if (!deps.billing.notifyEmail) return;
  await deps
    .sendEmail({ clientId, to: deps.billing.notifyEmail, subject: `Amber: ${subject}`, text, copyGrant: false })
    .catch((err: unknown) => console.error("[stripe] could not tell Grant", (err as Error).message));
}

async function mustSend(deps: BillingDeps, message: Parameters<BillingDeps["sendEmail"]>[0]): Promise<void> {
  if (!(await deps.sendEmail(message))) throw new Error("email was not sent");
}

async function newSubscription(deps: BillingDeps, session: CheckoutSession, created: number): Promise<void> {
  const plan = session.metadata?.plan;
  const customer = idOf(session.customer);
  const subscriptionId = idOf(session.subscription);
  const email = session.customer_details?.email;
  if (!isPlanKey(plan) || !customer || !subscriptionId || !email) throw new Error("checkout session is incomplete");

  await deps.pool.query(
    `insert into clients (plan, contact_email, contact_name, stripe_customer_id, stripe_subscription_id,
                          terms_accepted_at, retention_days)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (stripe_customer_id) do nothing`,
    [plan, email, session.customer_details?.name ?? null, customer, subscriptionId,
      session.consent?.terms_of_service === "accepted" ? at(created) : null, deps.billing.retentionDays],
  );
  const client = (await clientBy(deps, "stripe_customer_id", customer))!;

  // Opened here as well as on invoice.paid, because Stripe does not promise which arrives first.
  const subscription = await deps.stripe.getSubscription(subscriptionId);
  const item = subscription.items?.data[0];
  const start = item?.current_period_start ?? subscription.current_period_start;
  const end = item?.current_period_end ?? subscription.current_period_end;
  if (!start || !end) throw new Error("subscription has no billing period");
  await openPeriod(deps.pool, client.id, plan, at(start), at(end));

  const token = await createMagicLink(deps.pool, client.id, "onboarding", new Date(deps.now().getTime() + 7 * DAY_MS));
  // The link signs the client in, so no copy goes to anyone else.
  await mustSend(deps, {
    clientId: client.id,
    to: email,
    copyGrant: false,
    ...onboardingLink(`${deps.billing.publicBaseUrl}/amber/magic?t=${token}`),
  });
  await tellGrant(deps, client.id, "new client", `A new client paid for the ${PLANS[plan].name} plan. Client id: ${client.id}`);
}

async function paidTopup(deps: BillingDeps, session: CheckoutSession): Promise<void> {
  const clientId = session.metadata?.client_id;
  const minutes = Number(session.metadata?.minutes) as PackSize;
  if (!clientId || !PACK_SIZES.includes(minutes) || session.amount_total == null) {
    throw new Error("top-up session is incomplete");
  }
  await addTopup(
    deps.pool,
    { clientId, minutes, pricePence: session.amount_total, checkoutSessionId: session.id },
    deps.billing.topupRollover,
    deps.now(),
  );
  const result = await deps.pool.query<{ contact_email: string; expires_at: Date | null }>(
    `select c.contact_email, t.expires_at from topups t join clients c on c.id = t.client_id
      where t.stripe_checkout_session_id = $1`,
    [session.id],
  );
  const row = result.rows[0];
  await mustSend(deps, {
    clientId,
    to: row.contact_email,
    ...topupReceipt(minutes, session.amount_total, row.expires_at ? formatLondonDay(row.expires_at) : undefined),
  });
}

async function invoicePaid(deps: BillingDeps, invoice: Invoice): Promise<void> {
  const priceOf = (line: InvoiceLine) => idOf(line.pricing?.price_details?.price) ?? line.price?.id;
  const line = invoice.lines?.data.find((l) => planForPrice(deps, priceOf(l)));
  if (!line) return;
  const plan = planForPrice(deps, priceOf(line))!;
  const client = await clientBy(deps, "stripe_customer_id", invoice.customer);
  if (!client) {
    // The first invoice can beat the checkout event, which opens that period itself.
    if (invoice.billing_reason === "subscription_create") return;
    throw new Error("no client for this invoice yet");
  }
  // Other invoices (a plan change part way through) cover part of a period and must not open one.
  if (line.period && ["subscription_create", "subscription_cycle"].includes(invoice.billing_reason ?? "")) {
    await openPeriod(deps.pool, client.id, plan, at(line.period.start), at(line.period.end));
  }
  if (client.payment_failed_at) {
    await transition(deps.pool, client.id, "active", { actor: "system", onlyFrom: ["payment_failed", "paused"] });
    await deps.pool.query("update clients set payment_failed_at = null where id = $1", [client.id]);
  }
}

async function invoiceFailed(deps: BillingDeps, invoice: Invoice): Promise<void> {
  const client = await clientBy(
    deps,
    "stripe_subscription_id",
    invoice.parent?.subscription_details?.subscription ?? invoice.subscription,
  );
  if (!client) return;
  // A client still being set up keeps its place; only a live one changes status.
  const moved = await transition(deps.pool, client.id, "payment_failed", {
    actor: "system",
    onlyFrom: ["active", "cancelling"],
  });
  if (moved) {
    await deps.pool.query("update clients set payment_failed_at = $2 where id = $1", [client.id, deps.now()]);
    await deps
      .sendEmail({ clientId: client.id, to: client.contact_email, ...paymentFailed(deps.billing.paymentGraceDays) })
      .catch((err: unknown) => console.error("[stripe] could not email the client", (err as Error).message));
  }
  await tellGrant(deps, client.id, "payment failed", `A payment failed. Client id: ${client.id}`);
}

async function subscriptionUpdated(deps: BillingDeps, subscription: Subscription): Promise<void> {
  const client = await clientBy(deps, "stripe_subscription_id", subscription.id);
  if (!client) return;
  const plan = planForPrice(deps, subscription.items?.data[0]?.price?.id);
  if (plan) {
    await deps.pool.query("update clients set plan = $2, updated_at = now() where id = $1", [client.id, plan]);
    await deps.pool.query(
      `update usage_periods set allowance_minutes = $2
        where client_id = $1 and period_start <= $3 and period_end > $3`,
      [client.id, PLANS[plan].minutes, deps.now()],
    );
  }
  if (subscription.cancel_at_period_end) {
    await transition(deps.pool, client.id, "cancelling", { actor: "system", onlyFrom: ["active"] });
  } else {
    await transition(deps.pool, client.id, "active", { actor: "system", onlyFrom: ["cancelling"] });
  }
}

async function subscriptionDeleted(deps: BillingDeps, subscription: Subscription): Promise<void> {
  const client = await clientBy(deps, "stripe_subscription_id", subscription.id);
  if (!client) return;
  await transition(deps.pool, client.id, "closed", { actor: "system" });
  // The number is released after this date by the teardown job.
  await deps.pool.query(
    "update client_numbers set release_after = $2 where client_id = $1 and released_at is null and release_after is null",
    [client.id, new Date(deps.now().getTime() + deps.billing.releaseGraceDays * DAY_MS)],
  );
  await tellGrant(deps, client.id, "client closed", `A subscription ended. Client id: ${client.id}`);
}

async function handle(deps: BillingDeps, event: StripeEvent): Promise<void> {
  const object = event.data.object;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = object as CheckoutSession;
      if (session.metadata?.app !== "amber") return;
      if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") return;
      if (session.mode === "subscription") return newSubscription(deps, session, event.created);
      if (session.mode === "payment" && session.metadata.kind === "topup") return paidTopup(deps, session);
      return;
    }
    case "invoice.paid":
      return invoicePaid(deps, object as Invoice);
    case "invoice.payment_failed":
      return invoiceFailed(deps, object as Invoice);
    case "customer.subscription.updated":
      return subscriptionUpdated(deps, object as Subscription);
    case "customer.subscription.deleted":
      return subscriptionDeleted(deps, object as Subscription);
  }
}

export function createStripeWebhook(deps: BillingDeps): express.RequestHandler {
  /** shortcut: stops overlapping repeats within one process, which is all there is. */
  const inFlight = new Set<string>();

  const run = async (req: express.Request, res: express.Response): Promise<void> => {
    let event: StripeEvent;
    try {
      const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
      if (!rawBody) throw new Error("empty body");
      event = deps.stripe.readEvent(rawBody, String(req.headers["stripe-signature"] ?? ""));
    } catch {
      console.error("[stripe] signature verification failed");
      res.status(400).json({ error: "invalid signature" });
      return;
    }
    if (inFlight.has(event.id)) {
      res.status(409).json({ error: "already being handled" });
      return;
    }
    inFlight.add(event.id);
    try {
      await deps.pool.query("insert into stripe_events (event_id, type) values ($1, $2) on conflict do nothing", [
        event.id,
        event.type,
      ]);
      const done = await deps.pool.query("select 1 from stripe_events where event_id = $1 and processed_at is not null", [
        event.id,
      ]);
      if (!done.rowCount) {
        await handle(deps, event);
        await deps.pool.query("update stripe_events set processed_at = now() where event_id = $1", [event.id]);
      }
      res.status(200).json({ received: true });
    } finally {
      inFlight.delete(event.id);
    }
  };

  return (req, res) => {
    run(req, res).catch((err: unknown) => {
      console.error("[stripe] event failed and will be retried", (err as Error).message);
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    });
  };
}
