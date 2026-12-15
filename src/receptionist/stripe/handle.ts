import pg from "pg";
import type Stripe from "stripe";
import { config } from "../../config.js";
import { deliverEmail } from "../../notify.js";
import { openUsagePeriod, prepareOverageCharge, recordTopup } from "../calls/usage.js";
import { receptionistConfig } from "../config.js";
import { formatMonthlyPrice, isPlanKey, planByKey, type PlanKey, type TopupMinutes } from "../plans.js";
import type { ReceptionistMail } from "../runtime.js";
import { newToken } from "../tokens.js";
import { planForPriceId } from "./checkout.js";

export type StripeHandlerDeps = {
  sendMail: (message: ReceptionistMail) => Promise<void>;
  now: () => Date;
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
  if (event.type === "checkout.session.completed") return checkoutCompleted(db, object, deps.now());
  if (event.type === "invoice.paid") return invoicePaid(db, object);
  return [];
}

async function checkoutCompleted(db: pg.PoolClient, session: Record<string, unknown>, now: Date): Promise<ReceptionistMail[]> {
  const mode = stringOf(session.mode);
  if (mode === "payment") return topupPaid(db, session, now);
  if (mode !== "subscription") return [];

  const customerId = idOf(session.customer);
  const subscriptionId = idOf(session.subscription);
  const details = asRecord(session.customer_details);
  const email = normaliseEmail(stringOf(details?.email));
  const metadata = asRecord(session.metadata) ?? {};
  const plan = isPlanKey(stringOf(metadata.plan)) ? (stringOf(metadata.plan) as PlanKey) : undefined;
  if (!customerId || !subscriptionId || !email || !plan) {
    await audit(db, null, "stripe_checkout_ignored", { reason: "incomplete session" });
    return [];
  }

  const consent = asRecord(session.consent);
  const termsAt = consent?.terms_of_service === "accepted" ? now : null;
  const inserted = await db.query<{ id: string }>(
    `insert into clients (
       plan, contact_email, contact_name, stripe_customer_id, stripe_subscription_id, terms_accepted_at, subscription_status
     ) values ($1, $2, $3, $4, $5, $6, 'active')
     on conflict (stripe_customer_id) do nothing
     returning id`,
    [plan, email, cleanName(stringOf(details?.name)), customerId, subscriptionId, termsAt],
  );
  const created = inserted.rows[0];
  if (!created) return [];

  const { token, hash } = newToken();
  await db.query(
    `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'onboarding', $2, $3)`,
    [created.id, hash, addDays(now, 7)],
  );
  const base = receptionistConfig.publicBaseUrl;
  const link = base ? `${base}/amber/magic?t=${encodeURIComponent(token)}` : "";
  const price = formatMonthlyPrice(planByKey(plan)?.pricePence ?? 0);
  const notices: ReceptionistMail[] = [
    {
      to: email,
      subject: "Set up your Amber receptionist",
      text: [
        "Thanks for choosing Amber.",
        link
          ? `Use this link to set up your receptionist. It works for 7 days.\n\n${link}`
          : "Reply to this email and we will send your set-up link.",
        `Your plan is ${planByKey(plan)?.label ?? plan}, ${price}. There is no set-up fee, and no VAT is added.`,
        "You can cancel any time. The plan runs to the end of the paid month.",
      ].join("\n\n"),
    },
  ];
  const grant = grantAddress();
  if (grant) {
    notices.push({
      to: grant,
      subject: "New Amber school",
      text: `A school has paid for Amber.\n\nPlan: ${planByKey(plan)?.label ?? plan}\nClient: ${created.id}`,
    });
  }
  return notices;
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
      subject: `Amber top-up for ${row.school_name || "your school"}`,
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
    subject: message.subject,
    text: message.text,
    record: { type: "amber_billing" },
    logContext: { type: "amber_billing" },
  });
}

function grantAddress(): string {
  return receptionistConfig.adminEmail || receptionistConfig.adminApprovalEmail || config.notifyToEmail || "";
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
