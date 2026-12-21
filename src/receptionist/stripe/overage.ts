import type pg from "pg";
import { receptionistConfig } from "../config.js";
import { withTransaction } from "../db/pool.js";
import type { OverageGateway, StripeGateway } from "./gateway.js";

/** The sweep waits this long, so the renewal invoice's own webhook gets there first. */
const SWEEP_DELAY_MS = 24 * 60 * 60 * 1000;

type Draft = { customerId: string; invoiceId: string };

/** True for a gateway that can charge extra minutes. Test stand-ins for other pages cannot. */
export function canChargeOverage(gateway: StripeGateway | undefined): gateway is StripeGateway & OverageGateway {
  return Boolean(gateway && "createOverageItem" in gateway);
}

/** The renewal invoice's draft, from an invoice.created event. It stays a draft for about an hour. */
export function renewalDraft(event: { type: string; data: { object: unknown } }): Draft | undefined {
  if (event.type !== "invoice.created") return undefined;
  const invoice = event.data.object as { id?: unknown; customer?: unknown; status?: unknown; billing_reason?: unknown };
  if (invoice.status !== "draft" || invoice.billing_reason !== "subscription_cycle") return undefined;
  if (typeof invoice.id !== "string" || typeof invoice.customer !== "string") return undefined;
  return { invoiceId: invoice.id, customerId: invoice.customer };
}

type Due = {
  id: string;
  client_id: string;
  period_start: Date;
  period_end: Date;
  overage_minutes: number;
  overage_pence: number;
  stripe_customer_id: string;
  stripe_subscription_id: string | null;
};

const day = (date: Date) =>
  date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });

/**
 * Put the extra minutes of finished periods on a Stripe invoice. With a draft,
 * that customer's periods go on it. Without one, only cancelled schools are
 * billed, so no line is ever left waiting for a renewal that may not come.
 * Safe to repeat.
 * Returns how many periods were charged.
 */
export async function chargeOverage(
  pool: pg.Pool,
  gateway: StripeGateway & OverageGateway,
  options: { now?: Date; draft?: Draft } = {},
): Promise<number> {
  const from = receptionistConfig.overageChargingFrom;
  if (!from) return 0;
  const now = options.now ?? new Date();
  const latestEnd = options.draft ? now : new Date(now.getTime() - SWEEP_DELAY_MS);
  const due = await pool.query<{ id: string }>(
    `select p.id from usage_periods p join clients c on c.id = p.client_id
     where p.overage_billed_at is null and p.overage_pence > 0
       and p.period_end >= $1 and p.period_end <= $2
       and c.stripe_customer_id is not null and ($3::text is null or c.stripe_customer_id = $3)
     order by p.period_end`,
    [from, latestEnd, options.draft?.customerId ?? null],
  );
  let charged = 0;
  for (const { id } of due.rows) {
    try {
      if (await chargePeriod(pool, gateway, id, now, options.draft)) charged += 1;
    } catch (err) {
      console.error("[overage] not charged", id, err instanceof Error ? err.message : "error");
    }
  }
  return charged;
}

async function chargePeriod(
  pool: pg.Pool,
  gateway: StripeGateway & OverageGateway,
  periodId: string,
  now: Date,
  draft?: Draft,
): Promise<boolean> {
  // The row stays locked while Stripe is called, so two runs cannot both charge it.
  return withTransaction(pool, async (db) => {
    const found = await db.query<Due>(
      `select p.id, p.client_id, p.period_start, p.period_end, p.overage_minutes, p.overage_pence,
              c.stripe_customer_id, c.stripe_subscription_id
       from usage_periods p join clients c on c.id = p.client_id
       where p.id = $1 and p.overage_billed_at is null
       for update of p skip locked`,
      [periodId],
    );
    const period = found.rows[0];
    if (!period) return false;

    const subscription = period.stripe_subscription_id
      ? await gateway.retrieveSubscription(period.stripe_subscription_id)
      : undefined;
    // "incomplete_expired" is final too: that subscription never started and will never renew.
    const cancelled = !subscription || subscription.status === "canceled" || subscription.status === "incomplete_expired";
    // An active school waits for its renewal draft.
    if (!cancelled && !draft) return false;

    let itemId = await gateway.findOverageItem(period.stripe_customer_id, period.id);
    const closing = cancelled ? await gateway.openClosingInvoice(period.stripe_customer_id, period.id) : undefined;
    if (!itemId) {
      const item = await gateway.createOverageItem({
        customerId: period.stripe_customer_id,
        periodId: period.id,
        amountPence: period.overage_pence,
        description: `AI Call Assist: ${period.overage_minutes} extra minutes, ${day(period.period_start)} to ${day(period.period_end)}`,
        invoiceId: closing?.id ?? draft?.invoiceId,
      });
      itemId = item.id;
    }
    if (closing) await gateway.sendInvoice(closing.id);

    await db.query("update usage_periods set overage_billed_at = $2, overage_invoice_item_id = $3 where id = $1", [
      period.id,
      now,
      itemId,
    ]);
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'overage_charged', $1, $2::jsonb)`,
      [
        period.client_id,
        JSON.stringify({ periodId: period.id, overagePence: period.overage_pence, invoiceItemId: itemId }),
      ],
    );
    return true;
  });
}
