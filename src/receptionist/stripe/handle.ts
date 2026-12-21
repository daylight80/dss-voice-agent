import pg from "pg";
import type Stripe from "stripe";
import { deliverEmail } from "../../notify.js";
import { openUsagePeriod, prepareOverageCharge, recordTopup } from "../calls/usage.js";
import { receptionistConfig } from "../config.js";
import { formatMonthlyPrice, isPlanKey, planByKey, type PlanKey, type TopupMinutes } from "../plans.js";
import type { ReceptionistMail } from "../runtime.js";
import { newToken } from "../tokens.js";
import { planForPriceId } from "./checkout.js";
import type { StripeGateway } from "./gateway.js";
import { closeSubscription, expireFailedPayments, noteCancellation, recordPaymentFailed, resumePaidClient } from "./billing.js";
import { clearTrialHold, findTrialBlock, lapseTrial, recordTrial, trialIdentity } from "./trial.js";

export type StripeHandlerDeps = {
  sendMail: (message: ReceptionistMail) => Promise<void>;
  now: () => Date;
  gateway?: StripeGateway;
};

/**
 * Apply one verified Stripe event. The event row is locked, so a second
 * delivery waits and then does nothing if the first finished. A thrown error
 * rolls the work back and leaves the event unprocessed, so Stripe retries.
 */
export async function receiveStripeEvent(pool: pg.Pool, event: Stripe.Event, deps: StripeHandlerDeps): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into stripe_events (event_id, type) values ($1, $2) on conflict (event_id) do nothing`,
      [event.id, event.type],
    );
    const locked = await client.query<{ processed_at: Date | null }>(
      "select processed_at from stripe_events where event_id = $1 for update",
      [event.id],
    );
    if (locked.rows[0]?.processed_at) {
      await client.query("commit");
      return;
    }
    const notices = await dispatchEvent(client, event, deps);
    for (const notice of notices) await deps.sendMail(notice);
    await client.query("update stripe_events set processed_at = now() where event_id = $1", [event.id]);
    await client.query("commit");
  } catch (err) {
    try {
      await client.query("rollback");
    } catch {
      // The transaction may already be closed.
    }
    throw err;
  } finally {
    client.release();
  }
}

async function dispatchEvent(db: pg.PoolClient, event: Stripe.Event, deps: StripeHandlerDeps): Promise<ReceptionistMail[]> {
  const object = asRecord(event.data?.object) ?? {};
  if (event.type === "checkout.session.completed") return checkoutCompleted(db, object, deps);
  if (event.type === "invoice.paid") return invoicePaid(db, object);
  if (event.type === "invoice.payment_failed") return paymentFailed(db, object, deps.now());
  if (event.type === "customer.subscription.updated") return subscriptionUpdated(db, object, deps.now());
  if (event.type === "customer.subscription.deleted") return subscriptionDeleted(db, object, deps.now());
  return [];
}

async function checkoutCompleted(
  db: pg.PoolClient,
  session: Record<string, unknown>,
  deps: StripeHandlerDeps,
): Promise<ReceptionistMail[]> {
  const now = deps.now();
  const mode = stringOf(session.mode);
  if (mode === "payment") return topupPaid(db, session, now);
  if (mode !== "subscription") return [];

  const customerId = idOf(session.customer);
  const subscriptionId = idOf(session.subscription);
  const details = asRecord(session.customer_details);
  const email = normaliseEmail(stringOf(details?.email));
  const metadata = asRecord(session.metadata) ?? {};
  const trial = metadata.trial === "true";
  const plan = trial ? "entry" : isPlanKey(stringOf(metadata.plan)) ? (stringOf(metadata.plan) as PlanKey) : undefined;
  if (!customerId || !subscriptionId || !email || !plan) {
    await audit(db, null, "stripe_checkout_ignored", { reason: "incomplete session" });
    return [];
  }

  const address = asRecord(details?.address);
  const identity = trialIdentity({
    email,
    name: stringOf(details?.name),
    postcode: stringOf(address?.postal_code),
    website: stringOf(metadata.website),
  });
  const existing = await db.query<{ id: string; stripe_subscription_id: string | null }>(
    `select id, stripe_subscription_id from clients where lower(contact_email) = $1 order by created_at limit 1 for update`,
    [email],
  );
  const consent = asRecord(session.consent);
  const termsAt = consent?.terms_of_service === "accepted" ? now : null;

  if (trial && ((await findTrialBlock(db, identity)) || existing.rows[0])) {
    if (!deps.gateway) throw new Error("Duplicate trial cannot be cancelled");
    await deps.gateway.cancelSubscription(subscriptionId);
    return [
      {
        to: email,
        subject: "AI Call Assist free trial",
        text: "This email address, or this school, has already had an AI Call Assist free trial. A trial is one per school and one per email. You can take a paid plan from the pricing page.",
      },
    ];
  }

  if (!trial && existing.rows[0]) {
    const previous = existing.rows[0].stripe_subscription_id;
    await db.query(
      `update clients
       set stripe_customer_id = $2, stripe_subscription_id = $3, plan = $4,
           terms_accepted_at = coalesce(terms_accepted_at, $5),
           contact_name = coalesce(contact_name, $6), updated_at = now()
       where id = $1`,
      [existing.rows[0].id, customerId, subscriptionId, plan, termsAt, cleanName(stringOf(details?.name))],
    );
    await clearTrialHold(db, existing.rows[0].id);
    if (previous && previous !== subscriptionId && deps.gateway) await deps.gateway.cancelSubscription(previous);
    const price = formatMonthlyPrice(planByKey(plan)?.pricePence ?? 0);
    return [
      {
        to: email,
        subject: "Your AI Call Assist card has been added",
        text: `Your plan is ${planByKey(plan)?.label ?? plan}, ${price}. There is no set-up fee, and no VAT is added. AI Call Assist will keep answering on the same number.`,
      },
    ];
  }

  let trialEnd: Date | null = null;
  let subscriptionStatus = trial ? "trialing" : "active";
  if (trial) {
    const snapshot = deps.gateway ? await deps.gateway.retrieveSubscription(subscriptionId) : undefined;
    trialEnd = snapshot?.trialEnd ?? addDays(now, receptionistConfig.trialDays);
    if (snapshot?.status) subscriptionStatus = snapshot.status;
  }

  const inserted = await db.query<{ id: string }>(
    `insert into clients (
       plan, contact_email, contact_name, stripe_customer_id, stripe_subscription_id,
       terms_accepted_at, subscription_status, trial_ends_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (stripe_customer_id) do nothing
     returning id`,
    [plan, email, cleanName(stringOf(details?.name)), customerId, subscriptionId, termsAt, subscriptionStatus, trialEnd],
  );
  const created = inserted.rows[0];
  if (!created) return [];
  if (trial) await recordTrial(db, identity, created.id);

  const { token, hash } = newToken();
  await db.query(
    `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'onboarding', $2, $3)`,
    [created.id, hash, addDays(now, 7)],
  );
  const base = receptionistConfig.publicBaseUrl;
  const link = base ? `${base}/amber/magic?t=${encodeURIComponent(token)}` : "";
  const price = formatMonthlyPrice(planByKey(plan)?.pricePence ?? 0);
  const intro = trial
    ? `You are on a ${receptionistConfig.trialDays}-day free trial of Entry. No card has been taken. The trial includes 30 minutes.`
    : `Your plan is ${planByKey(plan)?.label ?? plan}, ${price}. There is no set-up fee, and no VAT is added.`;
  const notices: ReceptionistMail[] = [
    {
      to: email,
      subject: trial ? "Your AI Call Assist free trial" : "Set up your AI Call Assist receptionist",
      text: [
        trial ? "Thanks for starting an AI Call Assist free trial." : "Thanks for choosing AI Call Assist.",
        link
          ? `Use this link to set up your receptionist. It works for 7 days.\n\n${link}`
          : "Reply to this email and we will send your set-up link.",
        intro,
        trial
          ? "Your number is assigned once set-up is approved. Add a card before the trial ends to keep it."
          : "You can cancel any time. The plan runs to the end of the paid month.",
      ].join("\n\n"),
    },
  ];
  const grant = grantAddress();
  if (grant) {
    notices.push({
      to: grant,
      subject: trial ? "New AI Call Assist free trial" : "New AI Call Assist school",
      text: [
        `A school has ${trial ? "started an AI Call Assist free trial" : "paid for AI Call Assist"}.`,
        "",
        `Plan: ${planByKey(plan)?.label ?? plan}`,
        `Client: ${created.id}`,
        `Email: ${email}`,
      ].join("\n"),
    });
  }
  return notices;
}

async function subscriptionUpdated(
  db: pg.PoolClient,
  subscription: Record<string, unknown>,
  now: Date,
): Promise<ReceptionistMail[]> {
  const subscriptionId = stringOf(subscription.id);
  const customerId = idOf(subscription.customer);
  if (!subscriptionId && !customerId) return [];
  const found = await db.query<{ id: string; trial_ends_at: Date | null }>(
    `select id, trial_ends_at from clients
     where ($1 <> '' and stripe_subscription_id = $1) or ($2 <> '' and stripe_customer_id = $2)
     limit 1`,
    [subscriptionId, customerId ?? ""],
  );
  const row = found.rows[0];
  if (!row) throw new Error("Subscription client is not ready");
  const status = stringOf(subscription.status);
  const trialEnd = unixDate(subscription.trial_end);
  const priceId = subscriptionPriceId(subscription);
  const plan = planForPriceId(priceId);
  await db.query(
    `update clients
     set subscription_status = $2,
         trial_ends_at = coalesce($3, trial_ends_at),
         plan = coalesce($4, plan),
         updated_at = now()
     where id = $1`,
    [row.id, status || null, trialEnd ?? null, plan ?? null],
  );
  if (plan) {
    await db.query(
      `update usage_periods set allowance_minutes = $2
       where client_id = $1 and period_start <= $3 and period_end > $3`,
      [row.id, planByKey(plan)?.allowanceMinutes ?? 0, now],
    );
  }
  const metadata = asRecord(subscription.metadata);
  const trial = metadata?.trial === "true" || row.trial_ends_at != null || trialEnd != null;
  if (status === "paused" && trial) return lapseTrial(db, row.id, now);
  const details = asRecord(subscription.cancellation_details);
  // Stripe can give a cancellation as a date in place of the older flag.
  const cancelAtPeriodEnd = subscription.cancel_at_period_end === true || typeof subscription.cancel_at === "number";
  if (cancelAtPeriodEnd || subscription.cancel_at_period_end === false) {
    await noteCancellation(db, row.id, {
      cancelAtPeriodEnd,
      feedback: textOrNull(details?.feedback),
      comment: textOrNull(details?.comment),
    });
  }
  if (status === "active" && !cancelAtPeriodEnd) await clearTrialHold(db, row.id);
  return [];
}

async function paymentFailed(
  db: pg.PoolClient,
  invoice: Record<string, unknown>,
  now: Date,
): Promise<ReceptionistMail[]> {
  const customerId = idOf(invoice.customer);
  const subscriptionId = subscriptionIdOf(invoice);
  const found = await findClient(db, customerId, subscriptionId);
  if (!found) throw new Error("Invoice client is not ready");
  return recordPaymentFailed(db, found, now);
}

async function subscriptionDeleted(
  db: pg.PoolClient,
  subscription: Record<string, unknown>,
  now: Date,
): Promise<ReceptionistMail[]> {
  const subscriptionId = stringOf(subscription.id);
  const customerId = idOf(subscription.customer);
  const found = await findClient(db, customerId, subscriptionId);
  if (!found) return [];
  const details = asRecord(subscription.cancellation_details);
  await closeSubscription(db, found, subscriptionId, now, {
    feedback: textOrNull(details?.feedback),
    comment: textOrNull(details?.comment),
  });
  return [];
}

async function findClient(db: pg.PoolClient, customerId: string | null, subscriptionId: string): Promise<string | undefined> {
  if (!customerId && !subscriptionId) return undefined;
  const found = await db.query<{ id: string }>(
    `select id from clients
     where ($1 <> '' and stripe_subscription_id = $1) or ($2 <> '' and stripe_customer_id = $2)
     limit 1`,
    [subscriptionId, customerId ?? ""],
  );
  return found.rows[0]?.id;
}

function textOrNull(value: unknown): string | null {
  const text = stringOf(value).replace(/\s+/g, " ").trim().slice(0, 500);
  return text || null;
}

function subscriptionPriceId(subscription: Record<string, unknown>): string {
  const items = asRecord(subscription.items);
  const data = items?.data;
  if (!Array.isArray(data)) return "";
  const first = asRecord(data[0]);
  const price = asRecord(first?.price);
  return typeof price?.id === "string" ? price.id : "";
}

async function topupPaid(db: pg.PoolClient, session: Record<string, unknown>, now: Date): Promise<ReceptionistMail[]> {
  const metadata = asRecord(session.metadata) ?? {};
  if (stringOf(metadata.kind) !== "topup") return [];
  const minutes = stringOf(metadata.minutes);
  const clientId = stringOf(metadata.client_id);
  const sessionId = stringOf(session.id);
  const currency = stringOf(session.currency).toLowerCase();
  const amount = typeof session.amount_total === "number" ? session.amount_total : null;
  if ((minutes !== "50" && minutes !== "100") || !clientId || !sessionId || currency !== "gbp" || amount == null) {
    await audit(db, clientId || null, "stripe_topup_ignored", { reason: "incomplete top-up" });
    return [];
  }
  const client = await db.query<{ plan: PlanKey; contact_email: string; school_name: string | null }>(
    "select plan, contact_email, school_name from clients where id = $1",
    [clientId],
  );
  const row = client.rows[0];
  if (!row) throw new Error("Top-up client is not ready");
  try {
    await recordTopup(db, {
      clientId,
      plan: row.plan,
      minutes: Number(minutes) as TopupMinutes,
      purchasedAt: now,
      stripeCheckoutSessionId: sessionId,
      pricePence: amount,
    });
  } catch (err) {
    if (isUnique(err)) return [];
    throw err;
  }
  const expires = addDays(now, receptionistConfig.topupExpiryDays).toISOString().slice(0, 10);
  return [
    {
      to: row.contact_email,
      subject: `AI Call Assist top-up for ${row.school_name || "your school"}`,
      text: [
        `${minutes} minutes have been added for ${row.school_name || "your school"}.`,
        `You paid ${formatPounds(amount)}. No VAT was added.`,
        `Unused minutes expire on ${expires}.`,
      ].join("\n\n"),
    },
  ];
}

async function invoicePaid(db: pg.PoolClient, invoice: Record<string, unknown>): Promise<ReceptionistMail[]> {
  const customerId = idOf(invoice.customer);
  const subscriptionId = subscriptionIdOf(invoice);
  if (!customerId || !subscriptionId) return [];
  const client = await db.query<{ id: string; plan: PlanKey }>(
    "select id, plan from clients where stripe_customer_id = $1 or stripe_subscription_id = $2 limit 1",
    [customerId, subscriptionId],
  );
  const row = client.rows[0];
  if (!row) throw new Error("Invoice client is not ready");

  const line = invoiceLine(invoice);
  if (!line) {
    await audit(db, row.id, "stripe_invoice_ignored", { reason: "no subscription line" });
    return [];
  }
  const plan = planForPriceId(line.priceId) ?? row.plan;
  const allowance = planByKey(plan)?.allowanceMinutes;
  if (!allowance) throw new Error("Invoice plan is not known");
  if (plan !== row.plan) {
    await db.query("update clients set plan = $2, updated_at = now() where id = $1", [row.id, plan]);
  }
  const opened = await openUsagePeriod(db, {
    clientId: row.id,
    periodStart: line.start,
    periodEnd: line.end,
    allowanceMinutes: allowance,
  });
  if (!opened) return [];
  const previous = await db.query<{ id: string }>(
    `select id from usage_periods
     where client_id = $1 and period_end <= $2 and period_start <> $2
     order by period_end desc
     limit 1`,
    [row.id, line.start],
  );
  if (previous.rows[0]) await prepareOverageCharge(db, previous.rows[0].id);
  await resumePaidClient(db, row.id);
  return [];
}

function invoiceLine(invoice: Record<string, unknown>): { start: Date; end: Date; priceId: string } | undefined {
  const lines = asRecord(invoice.lines);
  const data = lines?.data;
  if (!Array.isArray(data)) return undefined;
  for (const entry of data) {
    const line = asRecord(entry);
    if (!line) continue;
    const period = asRecord(line.period);
    const start = unixDate(period?.start);
    const end = unixDate(period?.end);
    const priceId = priceIdOf(line);
    if (start && end && priceId) return { start, end, priceId };
  }
  return undefined;
}

function priceIdOf(line: Record<string, unknown>): string {
  const price = asRecord(line.price);
  if (typeof price?.id === "string") return price.id;
  const pricing = asRecord(line.pricing);
  const details = asRecord(pricing?.price_details);
  if (typeof details?.price === "string") return details.price;
  return "";
}

function subscriptionIdOf(invoice: Record<string, unknown>): string {
  const direct = idOf(invoice.subscription);
  if (direct) return direct;
  const parent = asRecord(invoice.parent);
  const details = asRecord(parent?.subscription_details);
  return idOf(details?.subscription) ?? "";
}

export async function defaultStripeMail(message: ReceptionistMail): Promise<void> {
  await deliverEmail({
    to: message.to,
    bcc: message.bcc,
    ...(message.cc ? { cc: message.cc } : {}),
    ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    ...(message.from ? { from: message.from } : {}),
    business: "receptionist",
    subject: message.subject,
    text: message.text,
    ...(message.html ? { html: message.html } : {}),
    record: { type: "amber_billing" },
    logContext: { type: "amber_billing" },
  });
}

function grantAddress(): string {
  return receptionistConfig.adminFallbackEmail;
}

function formatPounds(pence: number): string {
  const pounds = Math.floor(Math.abs(pence) / 100);
  const rest = String(Math.abs(pence) % 100).padStart(2, "0");
  return `£${pounds}.${rest}`;
}

async function audit(
  db: pg.PoolClient,
  clientId: string | null,
  action: string,
  meta: Record<string, unknown>,
): Promise<void> {
  await db.query(`insert into audit_log (actor, action, client_id, meta) values ('system', $1, $2, $3::jsonb)`, [
    action,
    clientId,
    JSON.stringify(meta),
  ]);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function normaliseEmail(value: string): string {
  return value.trim().toLowerCase();
}

function cleanName(value: string): string | null {
  const cleaned = value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 200);
  return cleaned || null;
}

function unixDate(value: unknown): Date | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return new Date(value * 1000);
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idOf(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  const record = asRecord(value);
  return typeof record?.id === "string" ? record.id : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isUnique(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "23505";
}
