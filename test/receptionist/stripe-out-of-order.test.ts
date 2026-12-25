import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { resetCheckoutLimitsForTests } from "../../src/receptionist/stripe/http.js";
import { replayDeferredStripeEvents } from "../../src/receptionist/stripe/handle.js";
import type { RetrievedCheckout, StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const SECRET = "signing-secret-for-tests";
const ENV = [
  "PUBLIC_BASE_URL",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_ENTRY",
  "STRIPE_PRICE_PLAN200",
  "STRIPE_PRICE_PLAN300",
  "ADMIN_EMAIL",
  "TRIAL_MINUTES",
  "TRIAL_DAYS",
];

function ts(iso: string): number {
  return Date.parse(iso) / 1000;
}

function paidCheckout(id: string, customer: string, subscription: string, email: string) {
  return {
    id,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${id}`,
        object: "checkout.session",
        mode: "subscription",
        customer,
        subscription,
        customer_details: { email, name: "Sam Taylor" },
        metadata: { plan: "entry" },
        consent: { terms_of_service: "accepted" },
      },
    },
  };
}

function trialCheckout(id: string, customer: string, subscription: string, email: string) {
  return {
    id,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${id}`,
        object: "checkout.session",
        mode: "subscription",
        customer,
        subscription,
        customer_details: { email, name: "Sam Taylor", address: { postal_code: "SM5 2AB" } },
        metadata: { plan: "entry", trial: "true", card_trial: "true" },
        consent: { terms_of_service: "accepted" },
      },
    },
  };
}

function invoice(
  id: string,
  customer: string,
  subscription: string,
  amountPaid: number,
  start: string,
  end: string,
  price = "price_entry",
) {
  return {
    id,
    object: "event",
    type: "invoice.paid",
    data: {
      object: {
        id: `in_${id}`,
        customer,
        subscription,
        amount_paid: amountPaid,
        lines: { data: [{ period: { start: ts(start), end: ts(end) }, price: { id: price } }] },
      },
    },
  };
}

function subscriptionEvent(id: string, type: string, subscription: string, customer: string, fields: Record<string, unknown>) {
  return { id, object: "event", type, data: { object: { id: subscription, customer, ...fields } } };
}

test("a paid invoice that arrives before checkout is stored, then opens the usage period", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    const early = await postEvent(base, invoice("evt_paid_early", "cus_paid", "sub_paid", 2999, "2026-06-15", "2026-07-15"));
    assert.equal(early.status, 200);
    assert.equal((await pool.query("select 1 from clients")).rowCount, 0);
    const parked = await pool.query<{ processed_at: Date | null; payload: unknown }>(
      "select processed_at, payload from stripe_events where event_id = 'evt_paid_early'",
    );
    assert.equal(parked.rows[0]?.processed_at ?? null, null);
    assert.ok(parked.rows[0]?.payload);

    assert.equal((await postEvent(base, paidCheckout("evt_paid_co", "cus_paid", "sub_paid", "paid@school.test"))).status, 200);
    const client = (await pool.query("select id, plan, contact_email from clients")).rows[0];
    assert.equal(client.plan, "entry");
    assert.equal(client.contact_email, "paid@school.test");
    const periods = await pool.query("select allowance_minutes, period_start, period_end from usage_periods");
    assert.equal(periods.rowCount, 1);
    assert.equal(periods.rows[0].allowance_minutes, 100);
    const done = await pool.query("select processed_at from stripe_events where event_id = 'evt_paid_early'");
    assert.ok(done.rows[0].processed_at);
    assert.equal(mails.filter((mail) => mail.subject === "Set up your AI Call Assist receptionist").length, 1);

    const replay = await postEvent(base, invoice("evt_paid_early", "cus_paid", "sub_paid", 2999, "2026-06-15", "2026-07-15"));
    assert.equal(replay.status, 200);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);

    const renewal = await postEvent(base, invoice("evt_paid_renew", "cus_paid", "sub_paid", 2999, "2026-07-15", "2026-08-15"));
    assert.equal(renewal.status, 200);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 2);
  });
});

test("a £0 trial invoice that arrives before checkout is not a conversion", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    const early = await postEvent(base, invoice("evt_trial_early", "cus_trial", "sub_trial", 0, "2026-06-15", "2026-06-22"));
    assert.equal(early.status, 200);
    assert.equal(
      (await pool.query("select processed_at from stripe_events where event_id = 'evt_trial_early'")).rows[0].processed_at,
      null,
    );

    assert.equal((await postEvent(base, trialCheckout("evt_trial_co", "cus_trial", "sub_trial", "trial@school.test"))).status, 200);
    const row = (await pool.query("select trial_converted_at, trial_card_required, subscription_status from clients")).rows[0];
    assert.equal(row.trial_card_required, true);
    assert.equal(row.trial_converted_at, null);
    assert.equal(row.subscription_status, "trialing");
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);
    assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist plan has started").length, 0);
    assert.ok((await pool.query("select processed_at from stripe_events where event_id = 'evt_trial_early'")).rows[0].processed_at);

    const convert = await postEvent(base, invoice("evt_trial_paid", "cus_trial", "sub_trial", 2999, "2026-06-22", "2026-07-22"));
    assert.equal(convert.status, 200);
    const converted = (await pool.query("select trial_converted_at from clients")).rows[0];
    assert.ok(converted.trial_converted_at);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 2);
    assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist plan has started").length, 1);
  });
});

test("concurrent paid invoice and checkout both succeed and open one usage period", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    const [invoiceRes, checkoutRes] = await Promise.all([
      postEvent(base, invoice("evt_conc_inv", "cus_conc", "sub_conc", 2999, "2026-06-15", "2026-07-15")),
      postEvent(base, paidCheckout("evt_conc_co", "cus_conc", "sub_conc", "conc@school.test")),
    ]);
    assert.equal(invoiceRes.status, 200);
    assert.equal(checkoutRes.status, 200);
    assert.equal((await pool.query("select 1 from clients")).rowCount, 1);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);
    const events = await pool.query<{ event_id: string; processed_at: Date | null }>(
      "select event_id, processed_at from stripe_events order by event_id",
    );
    assert.equal(events.rowCount, 2);
    assert.ok(events.rows.every((row) => row.processed_at));
  });
});

test("concurrent £0 trial invoice and checkout do not convert the trial", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    const [invoiceRes, checkoutRes] = await Promise.all([
      postEvent(base, invoice("evt_ct_inv", "cus_ct", "sub_ct", 0, "2026-06-15", "2026-06-22")),
      postEvent(base, trialCheckout("evt_ct_co", "cus_ct", "sub_ct", "ct@school.test")),
    ]);
    assert.equal(invoiceRes.status, 200);
    assert.equal(checkoutRes.status, 200);
    const row = (await pool.query("select trial_converted_at, trial_card_required from clients")).rows[0];
    assert.equal(row.trial_card_required, true);
    assert.equal(row.trial_converted_at, null);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);
    assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist plan has started").length, 0);
    const parked = await pool.query("select processed_at from stripe_events where processed_at is null");
    assert.equal(parked.rowCount, 0);
  });
});

test("out-of-order payment_failed, trial_will_end and subscription.deleted wait for the client", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    const failed = {
      id: "evt_sib_fail",
      object: "event",
      type: "invoice.payment_failed",
      data: { object: { id: "in_sib_fail", customer: "cus_sib", subscription: "sub_sib" } },
    };
    assert.equal((await postEvent(base, failed)).status, 200);
    assert.equal((await pool.query("select processed_at from stripe_events where event_id = 'evt_sib_fail'")).rows[0].processed_at, null);

    assert.equal((await postEvent(base, trialCheckout("evt_sib_co", "cus_sib", "sub_sib", "sib@school.test"))).status, 200);
    const afterFail = (await pool.query("select payment_failed_at, status from clients")).rows[0];
    assert.ok(afterFail.payment_failed_at);
    assert.equal(afterFail.status, "onboarding");
    assert.ok((await pool.query("select processed_at from stripe_events where event_id = 'evt_sib_fail'")).rows[0].processed_at);
    assert.equal(mails.filter((mail) => mail.to === "sib@school.test" && mail.subject.startsWith("Payment failed")).length, 1);
    assert.equal(mails.filter((mail) => mail.to === "grant@example.test" && mail.subject.startsWith("Payment failed")).length, 1);
  });

  await run(async ({ pool, base }) => {
    const reminder = subscriptionEvent("evt_sib_remind", "customer.subscription.trial_will_end", "sub_rem", "cus_rem", {
      trial_end: ts("2026-06-22T09:00:00.000Z"),
    });
    assert.equal((await postEvent(base, reminder)).status, 200);
    assert.equal(
      (await pool.query("select processed_at from stripe_events where event_id = 'evt_sib_remind'")).rows[0].processed_at,
      null,
    );
    await postEvent(base, trialCheckout("evt_sib_rem_co", "cus_rem", "sub_rem", "rem@school.test"));
    assert.equal((await pool.query("select 1 from clients")).rowCount, 1);
    assert.ok((await pool.query("select processed_at from stripe_events where event_id = 'evt_sib_remind'")).rows[0].processed_at);
  });

  await run(async ({ pool, base }) => {
    const deleted = subscriptionEvent("evt_sib_del", "customer.subscription.deleted", "sub_del", "cus_del", { status: "canceled" });
    assert.equal((await postEvent(base, deleted)).status, 200);
    assert.equal((await pool.query("select processed_at from stripe_events where event_id = 'evt_sib_del'")).rows[0].processed_at, null);
    await postEvent(base, trialCheckout("evt_sib_del_co", "cus_del", "sub_del", "del@school.test"));
    const row = (await pool.query("select status, trial_cancelled_at from clients")).rows[0];
    assert.equal(row.status, "closed");
    assert.ok(row.trial_cancelled_at);
    assert.ok((await pool.query("select processed_at from stripe_events where event_id = 'evt_sib_del'")).rows[0].processed_at);
  });
});

test("the billing sweep applies a parked invoice once the client exists", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails, now }) => {
    assert.equal((await postEvent(base, invoice("evt_sweep", "cus_sweep", "sub_sweep", 2999, "2026-06-15", "2026-07-15"))).status, 200);
    await pool.query(
      `insert into clients (plan, contact_email, stripe_customer_id, stripe_subscription_id, subscription_status)
       values ('entry', 'sweep@school.test', 'cus_sweep', 'sub_sweep', 'active')`,
    );
    await replayDeferredStripeEvents(pool, {
      sendMail: async (message) => {
        mails.push(message);
      },
      now,
    });
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);
    assert.ok((await pool.query("select processed_at from stripe_events where event_id = 'evt_sweep'")).rows[0].processed_at);
  });
});

test("a genuine webhook failure is still reported as 500 and left unprocessed", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    const topup = {
      id: "evt_topup_missing",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_topup_missing",
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          currency: "gbp",
          amount_total: 1500,
          metadata: { kind: "topup", minutes: "50", client_id: "00000000-0000-4000-8000-000000000001" },
        },
      },
    };
    assert.equal((await postEvent(base, topup)).status, 500);
    const stored = await pool.query("select processed_at from stripe_events where event_id = 'evt_topup_missing'");
    assert.equal(stored.rowCount, 0);
  });
});

type Ctx = {
  pool: pg.Pool;
  base: string;
  mails: ReceptionistMail[];
  now: () => Date;
};

async function run(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const saved = ENV.map((name) => [name, process.env[name]] as const);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.STRIPE_PRICE_PLAN200 = "price_plan200";
  process.env.STRIPE_PRICE_PLAN300 = "price_plan300";
  process.env.ADMIN_EMAIL = "grant@example.test";
  delete process.env.TRIAL_MINUTES;
  delete process.env.TRIAL_DAYS;
  resetCheckoutLimitsForTests();
  const fixed = new Date("2026-06-15T09:00:00.000Z");
  const now = () => fixed;
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe: StripeGateway & { retrieved?: RetrievedCheckout } = {
        async createCheckoutSession() {
          return { id: "cs_x", url: "https://checkout.stripe.test/x" };
        },
        async retrieveCheckoutSession() {
          return stripe.retrieved;
        },
        async retrieveSubscription(id) {
          return {
            id,
            customerId: "cus_any",
            status: "trialing",
            priceId: "price_entry",
            cancelAtPeriodEnd: false,
            trialEnd: new Date("2026-06-22T09:00:00.000Z"),
          } as Awaited<ReturnType<StripeGateway["retrieveSubscription"]>>;
        },
        async createPortalSession() {
          return { url: "https://billing.stripe.test/session" };
        },
        async cancelSubscription() {},
        async cancelAtPeriodEnd() {},
      };
      const app = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: Buffer.alloc(32),
          stripe,
          now,
          sendMail: async (message) => {
            mails.push(message);
          },
          welcomePoll: { attempts: 2, delayMs: 5 },
        },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      try {
        await fn({ pool, base, mails, now });
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetCheckoutLimitsForTests();
  }
}

async function postEvent(base: string, event: unknown): Promise<Response> {
  const payload = JSON.stringify(event);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  return fetch(`${base}/amber/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
}
