import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { resetCheckoutLimitsForTests } from "../../src/receptionist/stripe/http.js";
import type { RetrievedCheckout, StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { expireTrials, remindTrials } from "../../src/receptionist/stripe/trial.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const SECRET = "signing-secret-for-tests";
const ENV = [
  "PUBLIC_BASE_URL",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_ENTRY",
  "STRIPE_PRICE_PLAN200",
  "STRIPE_PRICE_PLAN300",
  "ADMIN_EMAIL",
  "TRIAL_NUMBER_HOLD_DAYS",
  "TRIAL_MINUTES",
  "TRIAL_DAYS",
];

function ts(iso: string): number {
  return Date.parse(iso) / 1000;
}

function checkout(id: string, customer: string, subscription: string, email: string, cardTrial = true, postcode = "SM5 2AB") {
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
        customer_details: { email, name: "Sam Taylor", address: { postal_code: postcode } },
        metadata: { plan: "entry", trial: "true", ...(cardTrial ? { card_trial: "true" } : {}) },
        consent: { terms_of_service: "accepted" },
      },
    },
  };
}

function invoice(id: string, customer: string, subscription: string, amountPaid: number, start: string, end: string) {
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
        lines: { data: [{ period: { start: ts(start), end: ts(end) }, price: { id: "price_entry" } }] },
      },
    },
  };
}

function subscriptionEvent(id: string, type: string, subscription: string, customer: string, fields: Record<string, unknown>) {
  return { id, object: "event", type, data: { object: { id: subscription, customer, ...fields } } };
}

test("a card-backed trial checkout creates one trialing client with a trial period and its emails", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails, stripe }) => {
    const first = await postEvent(base, checkout("evt_c1", "cus_1", "sub_1", "Sam@School.test"));
    assert.equal(first.status, 200);
    assert.equal((await postEvent(base, checkout("evt_c1", "cus_1", "sub_1", "Sam@School.test"))).status, 200);

    const clients = await pool.query(
      "select plan, subscription_status, trial_card_required, trial_started_at, trial_ends_at, contact_email from clients",
    );
    assert.equal(clients.rowCount, 1);
    const client = clients.rows[0];
    assert.equal(client.plan, "entry");
    assert.equal(client.subscription_status, "trialing");
    assert.equal(client.trial_card_required, true);
    assert.equal(client.contact_email, "sam@school.test");
    assert.ok(client.trial_started_at);
    assert.equal(client.trial_ends_at.toISOString(), "2026-06-22T09:00:00.000Z");

    const periods = await pool.query("select period_start, period_end, allowance_minutes from usage_periods");
    assert.equal(periods.rowCount, 1);
    assert.equal(periods.rows[0].period_end.toISOString(), "2026-06-22T09:00:00.000Z");

    const history = await pool.query("select email from trial_history");
    assert.equal(history.rowCount, 1);

    const start = mails.filter((mail) => mail.subject === "Your AI Call Assist free trial");
    assert.equal(start.length, 1);
    assert.match(start[0].text, /\/amber\/magic\?t=/);
    assert.match(start[0].text, /\/amber\/billing\/portal\?t=/);
    assert.match(start[0].text, /£29\.99 a month/);
    assert.equal(start[0].text.includes("a month a month"), false);
    assert.match(start[0].text, /30 minutes/);
    assert.doesNotMatch(start[0].text, /no card has been taken/i);
    assert.equal(mails.filter((mail) => mail.to === "grant@example.test").length, 1);
    assert.equal(stripe.cancelled.length, 0);
  });
});

test("the £0 trial invoice is not a conversion and adds no second period", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    await postEvent(base, checkout("evt_c2", "cus_2", "sub_2", "a@school.test"));
    const zero = await postEvent(base, invoice("evt_i0", "cus_2", "sub_2", 0, "2026-06-15", "2026-06-22"));
    assert.equal(zero.status, 200);
    const row = (await pool.query("select trial_converted_at from clients")).rows[0];
    assert.equal(row.trial_converted_at, null);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);
    assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist plan has started").length, 0);
  });
});

test("the £0 invoice opens the trial period if checkout completion had none", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    await postEvent(base, checkout("evt_c3", "cus_3", "sub_3", "b@school.test"));
    await pool.query("delete from usage_periods");
    assert.equal((await postEvent(base, invoice("evt_i3", "cus_3", "sub_3", 0, "2026-06-15", "2026-06-22"))).status, 200);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 1);
  });
});

test("the first paid invoice converts once, opens the full allowance and sends the plan-started email", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    await postEvent(base, checkout("evt_c4", "cus_4", "sub_4", "c@school.test"));
    const paid = invoice("evt_i4", "cus_4", "sub_4", 2999, "2026-06-22", "2026-07-22");
    assert.equal((await postEvent(base, paid)).status, 200);
    assert.equal((await postEvent(base, paid)).status, 200);
    const row = (await pool.query("select trial_converted_at from clients")).rows[0];
    assert.ok(row.trial_converted_at);
    const periods = await pool.query("select allowance_minutes from usage_periods order by period_start");
    assert.equal(periods.rowCount, 2);
    assert.equal(periods.rows[1].allowance_minutes, 100);
    const started = mails.filter((mail) => mail.subject === "Your AI Call Assist plan has started");
    assert.equal(started.length, 1);
    assert.match(started[0].text, /£29\.99 a month/);
    assert.equal(started[0].text.includes("a month a month"), false);
    assert.match(started[0].text, /100 minutes/);

    // A later monthly invoice does not send it again.
    await postEvent(base, invoice("evt_i4b", "cus_4", "sub_4", 2999, "2026-07-22", "2026-08-22"));
    assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist plan has started").length, 1);
  });
});

test("a repeat trial for the same email is cancelled before any charge and offered a paid plan", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails, stripe }) => {
    await postEvent(base, checkout("evt_d1", "cus_d1", "sub_d1", "dup@school.test"));
    const again = await postEvent(base, checkout("evt_d2", "cus_d2", "sub_d2", "Dup@School.test"));
    assert.equal(again.status, 200);
    assert.deepEqual(stripe.cancelled, ["sub_d2"]);
    assert.equal((await pool.query("select 1 from clients")).rowCount, 1);
    const audit = await pool.query("select meta from audit_log where action = 'card_trial_blocked'");
    assert.equal(audit.rowCount, 1);
    const blocked = mails.filter((mail) => mail.to === "dup@school.test" && /already had/.test(mail.text));
    assert.equal(blocked.length, 1);
    assert.match(blocked[0].text, /\/amber\/checkout\?plan=entry/);
    assert.match(blocked[0].text, /not been charged/);
    assert.doesNotMatch(JSON.stringify(audit.rows), /cs_|sub_|cus_/);
  });
});

test("a repeat trial for the same school is blocked even with a new email", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, stripe }) => {
    await postEvent(base, checkout("evt_s1", "cus_s1", "sub_s1", "one@school.test"));
    await postEvent(base, checkout("evt_s2", "cus_s2", "sub_s2", "two@school.test"));
    assert.deepEqual(stripe.cancelled, ["sub_s2"]);
    assert.equal((await pool.query("select 1 from clients")).rowCount, 1);
  });
});

test("trial_will_end sends one reminder and the daily job sends none for a card-backed trial", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails, now }) => {
    await postEvent(base, checkout("evt_r1", "cus_r1", "sub_r1", "r@school.test"));
    await pool.query("update clients set approved_at = now()");
    const event = subscriptionEvent("evt_r2", "customer.subscription.trial_will_end", "sub_r1", "cus_r1", {
      trial_end: ts("2026-06-22T09:00:00.000Z"),
    });
    assert.equal((await postEvent(base, event)).status, 200);
    const again = { ...event, id: "evt_r3" };
    assert.equal((await postEvent(base, again)).status, 200);
    const reminders = mails.filter((mail) => mail.subject === "Your AI Call Assist free trial ends soon");
    assert.equal(reminders.length, 1);
    assert.match(reminders[0].text, /22 June 2026/);
    assert.match(reminders[0].text, /£29\.99 a month/);
    assert.equal(reminders[0].text.includes("a month a month"), false);
    assert.match(reminders[0].text, /\/amber\/billing\/portal\?t=/);
    assert.match(reminders[0].text, /To keep your existing number, you do not need to do anything/);
    assert.match(reminders[0].text, /local or non-geographic number/);
    assert.match(reminders[0].text, /please contact us at aicallassist@drivingschoolsolutions\.co\.uk/);
    assert.match(reminders[0].text, /aicallassist@drivingschoolsolutions\.co\.uk/);

    await pool.query("update clients set trial_ends_at = $1", [new Date(now().getTime() + 24 * 3600 * 1000)]);
    await pool.query("delete from audit_log where action = 'trial_reminder'");
    const db = await pool.connect();
    try {
      assert.equal((await remindTrials(db, now())).length, 0);
    } finally {
      db.release();
    }
  });
});

test("no reminder is sent for a trial that is already cancelled", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    await postEvent(base, checkout("evt_x1", "cus_x1", "sub_x1", "x@school.test"));
    await postEvent(
      base,
      subscriptionEvent("evt_x2", "customer.subscription.updated", "sub_x1", "cus_x1", {
        status: "trialing",
        cancel_at_period_end: true,
        trial_end: ts("2026-06-22T09:00:00.000Z"),
      }),
    );
    await postEvent(base, subscriptionEvent("evt_x3", "customer.subscription.trial_will_end", "sub_x1", "cus_x1", {}));
    assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist free trial ends soon").length, 0);
  });
});

test("cancelling during the trial is recorded without an illegal status move, and can be withdrawn", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    await postEvent(base, checkout("evt_w1", "cus_w1", "sub_w1", "w@school.test"));
    const cancel = subscriptionEvent("evt_w2", "customer.subscription.updated", "sub_w1", "cus_w1", {
      status: "trialing",
      cancel_at_period_end: true,
      trial_end: ts("2026-06-22T09:00:00.000Z"),
    });
    assert.equal((await postEvent(base, cancel)).status, 200);
    let row = (await pool.query("select status, trial_cancelled_at, subscription_status from clients")).rows[0];
    assert.equal(row.status, "onboarding");
    assert.ok(row.trial_cancelled_at);
    assert.equal(row.subscription_status, "trialing");
    assert.equal((await pool.query("select 1 from audit_log where action = 'trial_cancel_requested'")).rowCount, 1);

    const withdraw = subscriptionEvent("evt_w3", "customer.subscription.updated", "sub_w1", "cus_w1", {
      status: "trialing",
      cancel_at_period_end: false,
      trial_end: ts("2026-06-22T09:00:00.000Z"),
    });
    assert.equal((await postEvent(base, withdraw)).status, 200);
    row = (await pool.query("select trial_cancelled_at from clients")).rows[0];
    assert.equal(row.trial_cancelled_at, null);
  });
});

test("cancelling during the trial emails one confirmation with the end date straight away", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    await postEvent(base, checkout("evt_c1", "cus_c1", "sub_c1", "c@school.test"));
    const cancel = (id: string) =>
      subscriptionEvent(id, "customer.subscription.updated", "sub_c1", "cus_c1", {
        status: "trialing",
        cancel_at_period_end: true,
        trial_end: ts("2026-06-22T09:00:00.000Z"),
      });
    assert.equal((await postEvent(base, cancel("evt_c2"))).status, 200);
    assert.equal((await postEvent(base, cancel("evt_c3"))).status, 200);
    const sent = mails.filter((mail) => mail.subject === "Your AI Call Assist cancellation is confirmed");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "c@school.test");
    assert.match(sent[0].text, /22 June 2026/);
    assert.match(sent[0].text, /Nothing will be charged/);
    assert.equal((await pool.query("select 1 from audit_log where action = 'trial_cancel_requested'")).rowCount, 1);
  });
});

test("a subscription deleted during the trial closes with no charge and a one-day hold", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails, now }) => {
    await postEvent(base, checkout("evt_t1", "cus_t1", "sub_t1", "t@school.test"));
    const deleted = subscriptionEvent("evt_t2", "customer.subscription.deleted", "sub_t1", "cus_t1", { status: "canceled" });
    assert.equal((await postEvent(base, deleted)).status, 200);
    const row = (
      await pool.query("select status, trial_cancelled_at, subscription_status, number_hold_reason, number_hold_until from clients")
    ).rows[0];
    assert.equal(row.status, "closed");
    assert.ok(row.trial_cancelled_at);
    assert.equal(row.subscription_status, "canceled");
    assert.equal(row.number_hold_reason, "cancellation");
    assert.equal(row.number_hold_until.getTime() - now().getTime(), 24 * 3600 * 1000);
    assert.equal((await pool.query("select 1 from audit_log where action = 'trial_cancelled'")).rowCount, 1);
    const sent = mails.filter((mail) => mail.subject === "Your AI Call Assist free trial has been cancelled");
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /nothing has been charged/);
  });
});

test("a subscription deleted after conversion is not recorded as a trial cancellation", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    await postEvent(base, checkout("evt_v1", "cus_v1", "sub_v1", "v@school.test"));
    await postEvent(base, invoice("evt_v2", "cus_v1", "sub_v1", 2999, "2026-06-22", "2026-07-22"));
    await postEvent(base, subscriptionEvent("evt_v3", "customer.subscription.deleted", "sub_v1", "cus_v1", { status: "canceled" }));
    const row = (await pool.query("select trial_cancelled_at from clients")).rows[0];
    assert.equal(row.trial_cancelled_at, null);
    assert.equal((await pool.query("select 1 from audit_log where action = 'trial_cancelled'")).rowCount, 0);
  });
});

test("trialing to active marks conversion even if the invoice event is late", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    await postEvent(base, checkout("evt_a1", "cus_a1", "sub_a1", "a1@school.test"));
    await postEvent(
      base,
      subscriptionEvent("evt_a2", "customer.subscription.updated", "sub_a1", "cus_a1", {
        status: "active",
        cancel_at_period_end: false,
        trial_end: ts("2026-06-22T09:00:00.000Z"),
      }),
    );
    const row = (await pool.query("select trial_converted_at, subscription_status from clients")).rows[0];
    assert.ok(row.trial_converted_at);
    assert.equal(row.subscription_status, "active");
  });
});

test("a failed first charge is recorded for a client still in onboarding without an illegal move", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    await postEvent(base, checkout("evt_f1", "cus_f1", "sub_f1", "f@school.test"));
    const failed = {
      id: "evt_f2",
      object: "event",
      type: "invoice.payment_failed",
      data: { object: { id: "in_f2", customer: "cus_f1", subscription: "sub_f1" } },
    };
    assert.equal((await postEvent(base, failed)).status, 200);
    const row = (await pool.query("select status, payment_failed_at from clients")).rows[0];
    assert.equal(row.status, "onboarding");
    assert.ok(row.payment_failed_at);
  });
});

test("an out-of-order subscription event is stored and applied when checkout completes", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base }) => {
    const early = subscriptionEvent("evt_o1", "customer.subscription.updated", "sub_o1", "cus_o1", {
      status: "trialing",
      cancel_at_period_end: false,
    });
    assert.equal((await postEvent(base, early)).status, 200);
    const parked = await pool.query("select processed_at from stripe_events where event_id = 'evt_o1'");
    assert.equal(parked.rows[0].processed_at, null);
    await postEvent(base, checkout("evt_o2", "cus_o1", "sub_o1", "o@school.test"));
    const done = await pool.query("select processed_at from stripe_events where event_id = 'evt_o1'");
    assert.ok(done.rows[0].processed_at);
    const row = (await pool.query("select subscription_status from clients")).rows[0];
    assert.equal(row.subscription_status, "trialing");
  });
});

test("the old trial lapse never touches a card-backed trial, and old no-card trials still lapse", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, now }) => {
    await postEvent(base, checkout("evt_e1", "cus_e1", "sub_e1", "card@school.test"));
    await postEvent(base, checkout("evt_e2", "cus_e2", "sub_e2", "old@other.test", false, "CR0 1AA"));
    await pool.query("update clients set trial_ends_at = $1", [new Date(now().getTime() - 3600 * 1000)]);
    const db = await pool.connect();
    try {
      await db.query("begin");
      await expireTrials(db, now());
      await db.query("commit");
    } finally {
      db.release();
    }
    const rows = await pool.query<{ contact_email: string; trial_lapsed_at: Date | null; trial_card_required: boolean }>(
      "select contact_email, trial_lapsed_at, trial_card_required from clients order by contact_email",
    );
    const card = rows.rows.find((row) => row.contact_email === "card@school.test");
    const old = rows.rows.find((row) => row.contact_email === "old@other.test");
    assert.equal(card?.trial_card_required, true);
    assert.equal(card?.trial_lapsed_at, null);
    assert.equal(old?.trial_card_required, false);
    assert.ok(old?.trial_lapsed_at);
  });
});

test("a no-card trial checkout is unchanged", { skip: databaseSkip }, async () => {
  await run(async ({ pool, base, mails }) => {
    await postEvent(base, checkout("evt_n1", "cus_n1", "sub_n1", "n@school.test", false));
    const row = (await pool.query("select trial_card_required, trial_started_at from clients")).rows[0];
    assert.equal(row.trial_card_required, false);
    assert.equal(row.trial_started_at, null);
    assert.equal((await pool.query("select 1 from usage_periods")).rowCount, 0);
    const start = mails.find((mail) => mail.subject === "Your AI Call Assist free trial");
    assert.match(start?.text ?? "", /No card has been taken/);
  });
});

test("the welcome page accepts a completed card-backed trial and opens onboarding", { skip: databaseSkip }, async () => {
  await run(async ({ base, stripe }) => {
    await postEvent(base, checkout("evt_wl", "cus_wl", "sub_wl", "wl@school.test"));
    stripe.retrieved = {
      id: "cs_wl",
      status: "complete",
      paymentStatus: "no_payment_required",
      mode: "subscription",
      customerId: "cus_wl",
      subscriptionId: "sub_wl",
      metadata: { plan: "entry", trial: "true", card_trial: "true" },
      email: "wl@school.test",
      name: "Sam Taylor",
      postcode: "SM5 2AB",
      termsAccepted: true,
      amountTotal: 0,
      currency: "gbp",
    };
    const welcome = await fetch(`${base}/amber/welcome?cs=cs_wl`, { redirect: "manual" });
    assert.equal(welcome.status, 302);
    assert.equal(welcome.headers.get("location"), "/amber/onboarding");
    assert.match(welcome.headers.get("set-cookie") ?? "", /amber_session=/);
    assert.equal((await welcome.text()).includes("cs_wl"), false);
  });
});

type Ctx = {
  pool: pg.Pool;
  base: string;
  mails: ReceptionistMail[];
  stripe: StripeGateway & { cancelled: string[]; retrieved?: RetrievedCheckout };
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
  delete process.env.TRIAL_NUMBER_HOLD_DAYS;
  delete process.env.TRIAL_MINUTES;
  delete process.env.TRIAL_DAYS;
  resetCheckoutLimitsForTests();
  const fixed = new Date("2026-06-15T09:00:00.000Z");
  const now = () => fixed;
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const cancelled: string[] = [];
      const stripe: StripeGateway & { cancelled: string[]; retrieved?: RetrievedCheckout } = {
        cancelled,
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
        async cancelSubscription(id) {
          cancelled.push(id);
        },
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
        await fn({ pool, base, mails, stripe, now });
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
