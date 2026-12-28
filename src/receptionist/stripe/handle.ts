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
import { flushOutbox, queueMail } from "./outbox.js";
import { billingLink, closeSubscription, noteCancellation, recordPaymentFailed, resumePaidClient } from "./billing.js";
import { cardLink, clearTrialHold, findTrialBlock, lapseTrial, preferLocalNumberText, recordTrial, trialHoldLabel, trialIdentity } from "./trial.js";

export type StripeHandlerDeps = {
  sendMail: (message: ReceptionistMail) => Promise<void>;
  now: () => Date;
  gateway?: StripeGateway;
};

/** The client row is not in Postgres yet. Checkout will replay the parked event. */
export class StripeClientNotReady extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeClientNotReady";
  }
}

/**
 * Apply one verified Stripe event. The event row is locked, so a second
 * delivery waits and then does nothing if the first finished. A thrown error
 * rolls the work back and leaves the event unprocessed, so Stripe retries.
 * If the client is not in the database yet, the payload is kept and
 * `processed_at` stays empty until checkout creates the client.
 */
export async function receiveStripeEvent(pool: pg.Pool, event: Stripe.Event, deps: StripeHandlerDeps): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const customerId = eventCustomerId(event);
    if (customerId) {
      await client.query("select pg_advisory_xact_lock(hashtext(current_schema() || ':stripe:' || $1))", [customerId]);
    }
    await client.query(
      `insert into stripe_events (event_id, type, payload) values ($1, $2, $3::jsonb)
       on conflict (event_id) do update set payload = coalesce(stripe_events.payload, excluded.payload)`,
      [event.id, event.type, JSON.stringify(event)],
    );
    const locked = await client.query<{ processed_at: Date | null }>(
      "select processed_at from stripe_events where event_id = $1 for update",
      [event.id],
    );
    if (locked.rows[0]?.processed_at) {
      await client.query("commit");
      return;
    }
    try {
      const notices = await dispatchEvent(client, event, deps);
      for (const notice of notices) await queueMail(client, notice);
      await client.query("update stripe_events set processed_at = now() where event_id = $1", [event.id]);
      await client.query("commit");
    } catch (err) {
      if (err instanceof StripeClientNotReady) {
        // Keep the payload and leave processed_at empty. A later checkout, or
        // the billing sweep, applies the event once the client row exists.
        await client.query("commit");
        return;
      }
      throw err;
    }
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
  // After the commit: a failed send stays queued and does not undo the payment or make Stripe resend.
  await flushOutbox(pool, deps.sendMail).catch((err: unknown) => {
    console.error("[outbox] flush failed", err instanceof Error ? err.message : "error");
  });
}

/**
 * Apply parked events whose client now exists. Safe to run twice: a finished
 * event is skipped by `processed_at`.
 */
export async function replayDeferredStripeEvents(pool: pg.Pool, deps: StripeHandlerDeps): Promise<void> {
  const pending = await pool.query<{ payload: Stripe.Event | null }>(
    `select payload from stripe_events
     where processed_at is null and payload is not null
     order by received_at, event_id`,
  );
  for (const row of pending.rows) {
    const event = asStripeEvent(row.payload);
    if (!event) continue;
    try {
      await receiveStripeEvent(pool, event, deps);
    } catch (err) {
      console.error("[stripe] deferred event failed", event.type, err instanceof Error ? err.message : "error");
    }
  }
}

async function dispatchEvent(db: pg.PoolClient, event: Stripe.Event, deps: StripeHandlerDeps): Promise<ReceptionistMail[]> {
  const object = asRecord(event.data?.object) ?? {};
  if (event.type === "checkout.session.completed") {
    const notices = await checkoutCompleted(db, object, deps);
    const replayed = await replayParkedForCheckout(db, object, deps, event.id);
    return [...notices, ...replayed];
  }
  if (event.type === "invoice.paid") return invoicePaid(db, object, deps.now());
  if (event.type === "invoice.payment_failed") return paymentFailed(db, object, deps.now());
  if (event.type === "customer.subscription.trial_will_end") return trialWillEnd(db, object, deps.now());
  if (event.type === "customer.subscription.updated") return subscriptionUpdated(db, object, deps.now());
  if (event.type === "customer.subscription.deleted") return subscriptionDeleted(db, object, deps.now());
  return [];
}

async function replayParkedForCheckout(
  db: pg.PoolClient,
  session: Record<string, unknown>,
  deps: StripeHandlerDeps,
  checkoutEventId: string,
): Promise<ReceptionistMail[]> {
  const customerId = idOf(session.customer) ?? "";
  const subscriptionId = idOf(session.subscription) ?? "";
  if (!customerId && !subscriptionId) return [];
  const found = await findClient(db, customerId || null, subscriptionId);
  if (!found) return [];
  const pending = await db.query<{ event_id: string; payload: Stripe.Event | null }>(
    `select event_id, payload from stripe_events
     where processed_at is null and payload is not null and event_id <> $1
     order by received_at, event_id`,
    [checkoutEventId],
  );
  const notices: ReceptionistMail[] = [];
  for (const row of pending.rows) {
    const parked = asStripeEvent(row.payload);
    if (!parked || !eventMatchesClient(parked, customerId, subscriptionId)) continue;
    await db.query("savepoint parked_stripe_event");
    try {
      const parkedNotices = await dispatchEvent(db, parked, deps);
      await db.query("update stripe_events set processed_at = now() where event_id = $1", [row.event_id]);
      await db.query("release savepoint parked_stripe_event");
      notices.push(...parkedNotices);
    } catch (err) {
      await db.query("rollback to savepoint parked_stripe_event");
      if (err instanceof StripeClientNotReady) continue;
      // Keep checkout successful. The parked event stays unprocessed for the sweep.
      console.error("[stripe] parked event failed", parked.type, err instanceof Error ? err.message : "error");
    }
  }
  return notices;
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
  const cardTrial = trial && metadata.card_trial === "true";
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
  const existing = await db.query<{
    id: string;
    stripe_subscription_id: string | null;
    status: string;
    subscription_status: string | null;
    trial_ends_at: Date | null;
    trial_converted_at: Date | null;
  }>(
    `select id, stripe_subscription_id, status, subscription_status, trial_ends_at, trial_converted_at
     from clients where lower(contact_email) = $1 order by created_at for update`,
    [email],
  );
  // A closed account cannot be reopened, so a school that comes back gets a new one.
  const open = existing.rows.find((row) => row.status !== "closed");
  const consent = asRecord(session.consent);
  const termsAt = consent?.terms_of_service === "accepted" ? now : null;

  const blockedBy = trial ? ((await findTrialBlock(db, identity)) ?? (existing.rows[0] ? "email" : undefined)) : undefined;
  if (trial && blockedBy) {
    if (!deps.gateway) throw new Error("Duplicate trial cannot be cancelled");
    await deps.gateway.cancelSubscription(subscriptionId);
    if (cardTrial) {
      await audit(db, null, "card_trial_blocked", { reason: blockedBy });
      return [cardTrialBlockedMail(email)];
    }
    return [
      {
        to: email,
        subject: "AI Call Assist free trial",
        text: "This email address, or this school, has already had an AI Call Assist free trial. A trial is one per school and one per email. You can take a paid plan from the pricing page.",
      },
    ];
  }

  // Anyone can type any email at checkout, so a running paid plan is never replaced by one.
  const paying =
    open &&
    ["active", "payment_failed", "cancelling"].includes(open.status) &&
    open.subscription_status !== "canceled" &&
    (!open.trial_ends_at || open.trial_converted_at) &&
    open.stripe_subscription_id !== subscriptionId;
  if (!trial && open && paying) {
    if (!deps.gateway) throw new Error("Second subscription cannot be cancelled");
    await deps.gateway.cancelSubscription(subscriptionId);
    await audit(db, open.id, "second_checkout_cancelled", {});
    const portal = await billingLink(db, open.id, now);
    return [
      {
        to: email,
        subject: "You already have an AI Call Assist plan",
        text: [
          "A new payment was started with this email address. Your existing plan has not been changed, and the new subscription has been cancelled.",
          portal ? `To change your plan or card:\n\n${portal}` : "Reply to this email if you want to change your plan or card.",
          "If you were charged, reply to this email and we will refund you.",
        ].join("\n\n"),
      },
      ...(grantAddress()
        ? [{ to: grantAddress(), subject: "Second checkout cancelled", text: `Check Stripe for a charge to refund.\n\nClient: ${open.id}` }]
        : []),
    ];
  }

  if (!trial && open) {
    const previous = open.stripe_subscription_id;
    await db.query(
      `update clients
       set stripe_customer_id = $2, stripe_subscription_id = $3, plan = $4,
           terms_accepted_at = coalesce(terms_accepted_at, $5),
           contact_name = coalesce(contact_name, $6), updated_at = now()
       where id = $1`,
      [open.id, customerId, subscriptionId, plan, termsAt, cleanName(stringOf(details?.name))],
    );
    await clearTrialHold(db, open.id);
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
       terms_accepted_at, subscription_status, trial_ends_at, trial_card_required, trial_started_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (stripe_customer_id) do nothing
     returning id`,
    [
      plan,
      email,
      cleanName(stringOf(details?.name)),
      customerId,
      subscriptionId,
      termsAt,
      subscriptionStatus,
      trialEnd,
      cardTrial,
      cardTrial ? now : null,
    ],
  );
  const created = inserted.rows[0];
  if (!created) return [];
  if (trial) await recordTrial(db, identity, created.id);
  if (cardTrial && trialEnd) await ensureTrialPeriod(db, created.id, plan, now, trialEnd);

  const { token, hash } = newToken();
  await db.query(
    `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'onboarding', $2, $3)`,
    [created.id, hash, addDays(now, 7)],
  );
  const base = receptionistConfig.publicBaseUrl;
  const link = base ? `${base}/amber/magic?t=${encodeURIComponent(token)}` : "";
  const price = formatMonthlyPrice(planByKey(plan)?.pricePence ?? 0);
  if (cardTrial) {
    const portal = await billingLink(db, created.id, now);
    return cardTrialStartMails({
      email,
      link,
      portal,
      price,
      clientId: created.id,
      grant: grantAddress(),
      goLive: receptionistConfig.trialClockStart === "go_live",
    });
  }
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
  const found = await db.query<{
    id: string;
    trial_ends_at: Date | null;
    trial_card_required: boolean;
    trial_converted_at: Date | null;
    trial_blocked_reason: string | null;
    status: string;
    contact_email: string;
    school_name: string | null;
  }>(
    `select id, trial_ends_at, trial_card_required, trial_converted_at, trial_blocked_reason, status, contact_email, school_name
     from clients
     where ($1 <> '' and stripe_subscription_id = $1) or ($2 <> '' and stripe_customer_id = $2)
     limit 1`,
    [subscriptionId, customerId ?? ""],
  );
  const row = found.rows[0];
  if (!row) throw new StripeClientNotReady("Subscription client is not ready");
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
  // A card-backed trial never pauses for a missing card: Checkout asks Stripe to cancel instead.
  if (status === "paused" && trial && !row.trial_card_required) return lapseTrial(db, row.id, now);
  const details = asRecord(subscription.cancellation_details);
  // Stripe can give a cancellation as a date in place of the older flag.
  const cancelAtPeriodEnd = subscription.cancel_at_period_end === true || typeof subscription.cancel_at === "number";
  let cancelRequested = false;
  if (row.trial_card_required) {
    cancelRequested = await noteCardTrialState(db, row.id, { status, cancelAtPeriodEnd, converted: row.trial_converted_at != null }, now);
  }
  if (cancelAtPeriodEnd || subscription.cancel_at_period_end === false) {
    await noteCancellation(db, row.id, {
      cancelAtPeriodEnd,
      feedback: textOrNull(details?.feedback),
      comment: textOrNull(details?.comment),
    });
  }
  if (status === "active" && !cancelAtPeriodEnd) await clearTrialHold(db, row.id);
  // A blocked duplicate or a rejected school has already had its own email.
  if (!cancelRequested || row.trial_blocked_reason || row.status === "rejected") return [];
  const ends = unixDate(subscription.cancel_at) ?? trialEnd ?? row.trial_ends_at;
  return [await cancelConfirmedMail(db, row, ends, now)];
}

async function paymentFailed(
  db: pg.PoolClient,
  invoice: Record<string, unknown>,
  now: Date,
): Promise<ReceptionistMail[]> {
  const customerId = idOf(invoice.customer);
  const subscriptionId = subscriptionIdOf(invoice);
  const found = await findClient(db, customerId, subscriptionId);
  if (!found) throw new StripeClientNotReady("Invoice client is not ready");
  return recordPaymentFailed(db, found, now);
}

async function subscriptionDeleted(
  db: pg.PoolClient,
  subscription: Record<string, unknown>,
  now: Date,
): Promise<ReceptionistMail[]> {
  const subscriptionId = stringOf(subscription.id);
  const customerId = idOf(subscription.customer);
  if (!subscriptionId && !customerId) return [];
  const found = await findClient(db, customerId, subscriptionId);
  if (!found) throw new StripeClientNotReady("Subscription client is not ready");
  const details = asRecord(subscription.cancellation_details);
  const state = await db.query<{
    trial_card_required: boolean;
    trial_converted_at: Date | null;
    payment_failed_at: Date | null;
    stripe_subscription_id: string | null;
    contact_email: string;
    school_name: string | null;
    trial_blocked_reason: string | null;
    status: string;
  }>(
    `select trial_card_required, trial_converted_at, payment_failed_at, stripe_subscription_id, contact_email, school_name,
            trial_blocked_reason, status
     from clients where id = $1`,
    [found],
  );
  const row = state.rows[0];
  // A card-backed trial that ends with no payment taken: cancelled in the trial, held for the short trial hold.
  const current = !subscriptionId || !row?.stripe_subscription_id || row.stripe_subscription_id === subscriptionId;
  const cancelledInTrial = Boolean(row?.trial_card_required && !row.trial_converted_at && !row.payment_failed_at && current);
  await closeSubscription(db, found, subscriptionId, now, {
    feedback: textOrNull(details?.feedback),
    comment: textOrNull(details?.comment),
    ...(cancelledInTrial ? { holdDays: receptionistConfig.trialNumberHoldDays } : {}),
  });
  if (!cancelledInTrial || !row) return [];
  await db.query("update clients set trial_cancelled_at = coalesce(trial_cancelled_at, $2), updated_at = now() where id = $1", [
    found,
    now,
  ]);
  await audit(db, found, "trial_cancelled", { card_backed: true });
  // A blocked duplicate or a rejected school has already had its own email.
  if (row.trial_blocked_reason || row.status === "rejected") return [];
  return [
    {
      to: row.contact_email,
      subject: "Your AI Call Assist free trial has been cancelled",
      text: [
        `The free trial for ${row.school_name || "your school"} has been cancelled and nothing has been charged.`,
        `If a number had been assigned, it is held for ${trialHoldLabel()} and then returned.`,
        cardLink() ? `You can start a paid plan any time:\n\n${cardLink()}` : "Reply to this email if you would like to start a paid plan.",
      ].join("\n\n"),
    },
  ];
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

/** Open the trial usage period if the client has none, so the trial cap applies even if the £0 invoice event is late. */
async function ensureTrialPeriod(db: pg.PoolClient, clientId: string, plan: PlanKey, start: Date, end: Date): Promise<void> {
  const existing = await db.query("select 1 from usage_periods where client_id = $1 limit 1", [clientId]);
  if ((existing.rowCount ?? 0) > 0) return;
  await openUsagePeriod(db, {
    clientId,
    periodStart: start,
    periodEnd: end,
    allowanceMinutes: planByKey(plan)?.allowanceMinutes ?? 0,
  });
}

function cardTrialBlockedMail(email: string): ReceptionistMail {
  const link = cardLink();
  return {
    to: email,
    subject: "AI Call Assist free trial",
    text: [
      "This email address, or this school, has already had an AI Call Assist free trial, so a second one cannot be started. Your card has not been charged and the new trial has been cancelled.",
      link
        ? `You can take a paid plan with no trial here:\n\n${link}`
        : "You can take a paid plan from the pricing page.",
    ].join("\n\n"),
  };
}

export function cardTrialStartMails(input: {
  email: string;
  link: string;
  portal: string;
  price: string;
  clientId: string;
  grant: string;
  goLive: boolean;
}): ReceptionistMail[] {
  const trialDays = receptionistConfig.trialDays;
  const notices: ReceptionistMail[] = [
    {
      to: input.email,
      subject: "Your AI Call Assist free trial",
      text: [
        `Thanks for starting an AI Call Assist free trial. Your card is saved and nothing is charged during the ${trialDays}-day trial, which includes ${receptionistConfig.trialMinutes} minutes.${input.goLive ? " The trial starts when your number goes live, so set-up time does not use it up." : ""}`,
        input.link
          ? `Use this link to set up your receptionist. It works for 7 days.\n\n${input.link}`
          : "Reply to this email and we will send your set-up link.",
        `Your number is assigned once set-up is approved. When the trial ends, ${input.price} is charged to your card unless you cancel first. There is no set-up fee, and no VAT is added.`,
        input.portal
          ? `Cancel any time before the trial ends and you pay nothing:\n\n${input.portal}`
          : "Reply to this email if you want to cancel before the trial ends.",
      ].join("\n\n"),
    },
  ];
  if (input.grant) {
    notices.push({
      to: input.grant,
      subject: "New AI Call Assist free trial",
      text: [
        "A school has started a card-backed AI Call Assist free trial.",
        "",
        "Plan: Entry",
        `Client: ${input.clientId}`,
        `Email: ${input.email}`,
      ].join("\n"),
    });
  }
  return notices;
}

/** One reminder, three days before a card-backed trial converts. The daily job skips these clients. */
async function trialWillEnd(db: pg.PoolClient, subscription: Record<string, unknown>, now: Date): Promise<ReceptionistMail[]> {
  const subscriptionId = stringOf(subscription.id);
  const customerId = idOf(subscription.customer);
  const found = await db.query<{
    id: string;
    plan: PlanKey;
    trial_card_required: boolean;
    trial_ends_at: Date | null;
    trial_cancelled_at: Date | null;
    trial_converted_at: Date | null;
    approved_at: Date | null;
    contact_email: string;
    school_name: string | null;
  }>(
    `select id, plan, trial_card_required, trial_ends_at, trial_cancelled_at, trial_converted_at, approved_at, contact_email, school_name
     from clients
     where ($1 <> '' and stripe_subscription_id = $1) or ($2 <> '' and stripe_customer_id = $2)
     limit 1`,
    [subscriptionId, customerId ?? ""],
  );
  const row = found.rows[0];
  if (!row) throw new StripeClientNotReady("Subscription client is not ready");
  if (!row.trial_card_required || row.trial_cancelled_at || row.trial_converted_at) return [];
  // Under the go-live clock the trial has not really started until the school is approved, so there is nothing to remind about.
  if (receptionistConfig.trialClockStart === "go_live" && !row.approved_at) return [];
  const already = await db.query("select 1 from audit_log where client_id = $1 and action = 'trial_reminder'", [row.id]);
  if ((already.rowCount ?? 0) > 0) return [];
  await audit(db, row.id, "trial_reminder", { source: "stripe" });
  const ends = unixDate(subscription.trial_end) ?? row.trial_ends_at;
  const price = formatMonthlyPrice(planByKey(row.plan)?.pricePence ?? 0);
  const portal = await billingLink(db, row.id, now);
  return [
    {
      to: row.contact_email,
      subject: "Your AI Call Assist free trial ends soon",
      text: cardTrialReminderText(row.school_name || "your school", ends ? formatDate(ends) : "the date shown in your billing page", price, portal),
    },
  ];
}

export function cardTrialReminderText(school: string, endsOn: string, price: string, portal: string): string {
  return [
    `The free trial for ${school} ends on ${endsOn}.`,
    `To keep your existing number, you do not need to do anything. After that, ${price} is charged to the card you gave when you signed up. No VAT is added.`,
    portal
      ? `To cancel before then and pay nothing, or to change the card:\n\n${portal}`
      : "Reply to this email if you want to cancel or change the card.",
    preferLocalNumberText(),
  ].join("\n\n");
}

/** Record that a card-backed trial converted, or that the school asked to cancel during the trial. */
async function noteCardTrialState(
  db: pg.PoolClient,
  clientId: string,
  input: { status: string; cancelAtPeriodEnd: boolean; converted: boolean },
  now: Date,
): Promise<boolean> {
  if (input.status === "active" && !input.converted) {
    await db.query("update clients set trial_converted_at = coalesce(trial_converted_at, $2) where id = $1", [clientId, now]);
    return false;
  }
  if (input.status !== "trialing") return false;
  if (input.cancelAtPeriodEnd) {
    const marked = await db.query(
      `update clients set trial_cancelled_at = $2 where id = $1 and trial_cancelled_at is null returning id`,
      [clientId, now],
    );
    if ((marked.rowCount ?? 0) === 0) return false;
    await audit(db, clientId, "trial_cancel_requested", {});
    return true;
  }
  await db.query("update clients set trial_cancelled_at = null where id = $1 and trial_cancelled_at is not null", [clientId]);
  return false;
}

/** Sent as soon as a school cancels, so they are not left waiting for the trial to end to hear back. */
async function cancelConfirmedMail(
  db: pg.PoolClient,
  row: { id: string; contact_email: string; school_name: string | null },
  ends: Date | null | undefined,
  now: Date,
): Promise<ReceptionistMail> {
  const portal = await billingLink(db, row.id, now);
  const school = row.school_name || "your school";
  return {
    to: row.contact_email,
    subject: "Your AI Call Assist cancellation is confirmed",
    text: [
      ends
        ? `We have your cancellation. The free trial for ${school} ends on ${formatDate(ends)}. Nothing will be charged.`
        : `We have your cancellation. The free trial for ${school} stops when it ends. Nothing will be charged.`,
      portal ? `Changed your mind? You can restart your plan before then:\n\n${portal}` : "Changed your mind? Reply to this email before then.",
    ].join("\n\n"),
  };
}

/** First charge after a card-backed trial. Sends the plan-started email once. */
async function planStarted(
  db: pg.PoolClient,
  row: { id: string; contact_email: string; school_name: string | null },
  plan: PlanKey,
  now: Date,
): Promise<ReceptionistMail[]> {
  await db.query("update clients set trial_converted_at = coalesce(trial_converted_at, $2) where id = $1", [row.id, now]);
  const already = await db.query("select 1 from audit_log where client_id = $1 and action = 'plan_started_notice'", [row.id]);
  if ((already.rowCount ?? 0) > 0) return [];
  await audit(db, row.id, "plan_started_notice", {});
  const definition = planByKey(plan);
  const portal = await billingLink(db, row.id, now);
  return [
    {
      to: row.contact_email,
      subject: "Your AI Call Assist plan has started",
      text: planStartedText(
        row.school_name || "your school",
        definition?.label ?? plan,
        formatMonthlyPrice(definition?.pricePence ?? 0),
        definition?.allowanceMinutes ?? 0,
        portal,
      ),
    },
  ];
}

export function planStartedText(school: string, planLabel: string, price: string, minutes: number, portal: string): string {
  return [
    `The free trial for ${school} has ended and your ${planLabel} plan has started.`,
    `You will be charged ${price}, with ${minutes} minutes included. There is no set-up fee, and no VAT is added.`,
    portal ? `You can manage or cancel the plan here:\n\n${portal}` : "Reply to this email if you need to change or cancel the plan.",
  ].join("\n\n");
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(date);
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

async function invoicePaid(db: pg.PoolClient, invoice: Record<string, unknown>, now: Date): Promise<ReceptionistMail[]> {
  const customerId = idOf(invoice.customer);
  const subscriptionId = subscriptionIdOf(invoice);
  if (!customerId || !subscriptionId) return [];
  const client = await db.query<{
    id: string;
    plan: PlanKey;
    trial_card_required: boolean;
    contact_email: string;
    school_name: string | null;
  }>(
    `select id, plan, trial_card_required, contact_email, school_name
     from clients where stripe_customer_id = $1 or stripe_subscription_id = $2 limit 1`,
    [customerId, subscriptionId],
  );
  const row = client.rows[0];
  if (!row) throw new StripeClientNotReady("Invoice client is not ready");

  const cardTrial = row.trial_card_required;
  const amountPaid = typeof invoice.amount_paid === "number" ? invoice.amount_paid : null;
  if (cardTrial && amountPaid === 0) {
    // The £0 invoice at the start of a card-backed trial is not a conversion and opens no paid period.
    const trialLine = invoiceLine(invoice);
    const found = await db.query<{ trial_ends_at: Date | null; trial_started_at: Date | null }>(
      "select trial_ends_at, trial_started_at from clients where id = $1",
      [row.id],
    );
    const ends = found.rows[0]?.trial_ends_at ?? trialLine?.end;
    if (ends) await ensureTrialPeriod(db, row.id, row.plan, found.rows[0]?.trial_started_at ?? now, ends);
    return [];
  }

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
  if (!cardTrial) return [];
  return planStarted(db, row, plan, now);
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

function eventCustomerId(event: Stripe.Event): string {
  const object = asRecord(event.data?.object) ?? {};
  return idOf(object.customer) ?? "";
}

function eventMatchesClient(event: Stripe.Event, customerId: string, subscriptionId: string): boolean {
  const object = asRecord(event.data?.object) ?? {};
  const eventCustomer = idOf(object.customer) ?? "";
  const eventSubscription =
    event.type.startsWith("customer.subscription.") ? stringOf(object.id) : subscriptionIdOf(object);
  if (customerId && eventCustomer && eventCustomer === customerId) return true;
  if (subscriptionId && eventSubscription && eventSubscription === subscriptionId) return true;
  return false;
}

function asStripeEvent(value: unknown): Stripe.Event | undefined {
  const record = asRecord(value);
  if (!record || typeof record.id !== "string" || typeof record.type !== "string") return undefined;
  return record as unknown as Stripe.Event;
}
