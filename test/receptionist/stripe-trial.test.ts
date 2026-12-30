import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import { createApp } from "../../src/index.js";
import { shouldAnswerCaller } from "../../src/receptionist/calls/answer.js";
import { getClient } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { runBillingMaintenance } from "../../src/receptionist/stripe/maintenance.js";
import type { RetrievedCheckout, StripeGateway, SubscriptionSnapshot } from "../../src/receptionist/stripe/gateway.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const SECRET = "signing-secret-for-tests";

test("a free trial is one per email and school, and ending it holds the number for 24 hours", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY", "ADMIN_EMAIL", "TRIAL_DAYS", "TRIAL_NUMBER_HOLD_DAYS"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.ADMIN_EMAIL = "grant@example.test";
  delete process.env.TRIAL_DAYS;
  delete process.env.TRIAL_NUMBER_HOLD_DAYS;
  const start = new Date("2026-09-01T09:00:00.000Z");
  let now = start;
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe(new Date("2026-09-08T09:00:00.000Z"));
      const { base, close } = await listen(pool, stripe, mails, () => now);
      try {
        const first = await postEvent(base, trialEvent("evt_trial", "cus_trial", "sub_trial", "sam@alpha.test", "Alpha School", "RH2 0AB"), SECRET);
        assert.equal(first.status, 200);
        const client = await pool.query<{
          id: string;
          trial_ends_at: Date;
          subscription_status: string;
          plan: string;
        }>("select id, trial_ends_at, subscription_status, plan from clients");
        assert.equal(client.rows.length, 1);
        assert.equal(client.rows[0].plan, "entry");
        assert.equal(client.rows[0].subscription_status, "trialing");
        assert.equal(client.rows[0].trial_ends_at.toISOString(), "2026-09-08T09:00:00.000Z");
        const history = await pool.query<{ email: string; school_key: string }>(
          "select email, school_key from trial_history",
        );
        assert.equal(history.rows[0].email, "sam@alpha.test");
        assert.equal(history.rows[0].school_key, "school:alpha school|RH2");
        const started = mails.filter((mail) => mail.subject === "Your AI Call Assist free trial");
        assert.equal(started.length, 1);
        assert.match(started[0].text, /free trial/);
        assert.match(started[0].text, /No card has been taken/);
        const grantTrial = mails.filter((mail) => mail.subject === "New AI Call Assist free trial");
        assert.equal(grantTrial.length, 1);
        assert.match(grantTrial[0].text, /Plan: Entry/);
        assert.match(grantTrial[0].text, /Client: /);
        assert.match(grantTrial[0].text, /Email: sam@alpha.test/);

        stripe.retrieved = {
          id: "cs_trial",
          status: "complete",
          paymentStatus: "no_payment_required",
          mode: "subscription",
          customerId: "cus_trial",
          subscriptionId: "sub_trial",
          metadata: { plan: "entry", trial: "true" },
          email: "sam@alpha.test",
          name: "Alpha School",
          postcode: "RH2 0AB",
          termsAccepted: true,
          amountTotal: 0,
          currency: "gbp",
        };
        const welcome = await fetch(`${base}/amber/welcome?cs=cs_trial`, { redirect: "manual" });
        assert.equal(welcome.status, 302);
        assert.equal(welcome.headers.get("location"), "/amber/onboarding");

        const sameEmail = await postEvent(
          base,
          trialEvent("evt_trial_again", "cus_again", "sub_again", "Sam@Alpha.test", "Other", "SW1A 1AA"),
          SECRET,
        );
        assert.equal(sameEmail.status, 200);
        const sameSchool = await postEvent(
          base,
          trialEvent("evt_trial_school", "cus_school", "sub_school", "other@beta.test", "Alpha School", "RH2 0AB"),
          SECRET,
        );
        assert.equal(sameSchool.status, 200);
        const count = await pool.query<{ n: number }>("select count(*)::int as n from clients");
        assert.equal(count.rows[0].n, 1);
        assert.deepEqual(stripe.cancelled, ["sub_again", "sub_school"]);
        assert.equal(mails.filter((mail) => mail.subject === "AI Call Assist free trial").length, 2);

        const id = client.rows[0].id;
        for (const status of ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const) {
          await transitionClient(pool, { clientId: id, to: status, actor: "system" });
        }
        await pool.query(
          `insert into number_pool (e164, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
           values ('+441737000222', 'PN_trial', 'BU_trial', 'assigned', $1)`,
          [id],
        );
        now = new Date("2026-09-08T09:00:00.000Z");
        const paused = await postEvent(base, subscriptionEvent("evt_paused", "sub_trial", "cus_trial", "paused"), SECRET);
        assert.equal(paused.status, 200);
        const again = await postEvent(base, subscriptionEvent("evt_paused_2", "sub_trial", "cus_trial", "paused"), SECRET);
        assert.equal(again.status, 200);
        const lapsed = await getClient(pool, id);
        assert.ok(lapsed);
        assert.equal(lapsed.status, "paused");
        assert.ok(lapsed.trial_lapsed_at);
        assert.equal(shouldAnswerCaller(lapsed, true, now), false);
        const hold = await pool.query<{ state: string; held_until: Date }>(
          "select state, held_until from number_pool where last_client_id = $1",
          [id],
        );
        assert.equal(hold.rows[0].state, "held");
        assert.equal(hold.rows[0].held_until.toISOString(), "2026-09-09T09:00:00.000Z");
        assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist free trial has ended").length, 1);
        assert.match(mails.find((mail) => mail.subject === "Your AI Call Assist free trial has ended")?.text ?? "", /\/amber\/checkout\?plan=entry/);
        assert.match(mails.find((mail) => mail.subject === "Your AI Call Assist free trial has ended")?.text ?? "", /24 hours/);

        const later = new Date("2026-09-09T09:00:00.000Z");
        await runBillingMaintenance(pool, later, async (message) => {
          mails.push(message);
        });
        await runBillingMaintenance(pool, later, async (message) => {
          mails.push(message);
        });
        const closed = await getClient(pool, id);
        assert.equal(closed?.status, "closed");
        const pooled = await pool.query<{ state: string }>("select state from number_pool where last_client_id = $1", [id]);
        assert.equal(pooled.rows[0].state, "available");
        assert.equal(mails.filter((mail) => mail.subject === "AI Call Assist number returned").length, 1);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
  }
});

test("a card during the hold restores answering, and the trial reminder is sent once", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  let now = new Date("2026-10-01T09:00:00.000Z");
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe(new Date("2026-10-03T09:00:00.000Z"));
      const { base, close } = await listen(pool, stripe, mails, () => now);
      try {
        assert.equal(
          (await postEvent(base, trialEvent("evt_hold", "cus_hold", "sub_hold", "sam@hold.test", "Hold School", "BN1 1AA"), SECRET)).status,
          200,
        );
        const id = (await pool.query<{ id: string }>("select id from clients")).rows[0].id;
        for (const status of ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const) {
          await transitionClient(pool, { clientId: id, to: status, actor: "system" });
        }
        await pool.query(
          `insert into number_pool (e164, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
           values ('+441737000333', 'PN_hold', 'BU_hold', 'assigned', $1)`,
          [id],
        );
        now = new Date("2026-10-03T09:00:00.000Z");
        assert.equal((await postEvent(base, subscriptionEvent("evt_hold_pause", "sub_hold", "cus_hold", "paused"), SECRET)).status, 200);
        assert.equal(
          (await postEvent(base, subscriptionEvent("evt_hold_active", "sub_hold", "cus_hold", "active"), SECRET)).status,
          200,
        );
        const restored = await getClient(pool, id);
        assert.equal(restored?.status, "active");
        assert.equal(restored?.trial_lapsed_at, null);
        assert.equal(shouldAnswerCaller(restored!, false, now), true);
        const number = await pool.query<{ state: string; e164: string }>(
          "select state, e164 from number_pool where last_client_id = $1",
          [id],
        );
        assert.equal(number.rows[0].state, "assigned");
        assert.equal(number.rows[0].e164, "+441737000333");

        stripe.trialEnd = new Date("2026-10-02T09:00:00.000Z");
        assert.equal(
          (await postEvent(base, trialEvent("evt_soon", "cus_soon", "sub_soon", "soon@beta.test", "Beta School", "E1 6AN"), SECRET)).status,
          200,
        );
        await runBillingMaintenance(pool, new Date("2026-10-01T10:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        await runBillingMaintenance(pool, new Date("2026-10-01T11:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        const reminders = mails.filter((mail) => mail.subject === "Your AI Call Assist free trial ends soon");
        assert.equal(reminders.length, 1);
        assert.match(reminders[0].text, /To keep your existing number, add a card here/);
        assert.match(reminders[0].text, /\/amber\/checkout\?plan=entry/);
        assert.match(reminders[0].text, /local or non-geographic number/);
        assert.match(reminders[0].text, /please contact us at aicallassist@drivingschoolsolutions\.co\.uk/);
        assert.match(reminders[0].text, /aicallassist@drivingschoolsolutions\.co\.uk/);
        assert.match(reminders[0].text, /2 October 2026/);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
  }
});

function trialEvent(id: string, customer: string, subscription: string, email: string, name: string, postcode: string) {
  return {
    id,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${id}`,
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        payment_status: "no_payment_required",
        customer,
        subscription,
        customer_details: { email, name, address: { postal_code: postcode } },
        metadata: { plan: "entry", trial: "true" },
        consent: { terms_of_service: "accepted" },
        currency: "gbp",
        amount_total: 0,
      },
    },
  };
}

function subscriptionEvent(id: string, subscription: string, customer: string, status: string) {
  return {
    id,
    object: "event",
    type: "customer.subscription.updated",
    data: {
      object: {
        id: subscription,
        object: "subscription",
        customer,
        status,
        metadata: { plan: "entry", trial: "true" },
        trial_end: Date.parse("2026-09-08T09:00:00.000Z") / 1000,
        items: { data: [{ price: { id: "price_entry" } }] },
      },
    },
  };
}

async function postEvent(base: string, event: unknown, secret: string): Promise<Response> {
  const payload = JSON.stringify(event);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  return fetch(`${base}/amber/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
}

function fakeStripe(trialEnd: Date): StripeGateway & { cancelled: string[]; trialEnd: Date; retrieved?: RetrievedCheckout } {
  const gateway = {
    cancelled: [] as string[],
    trialEnd,
    retrieved: undefined as RetrievedCheckout | undefined,
    checkouts: [],
    async createCheckoutSession() {
      return { id: "cs_x", url: "https://checkout.stripe.test/pay/cs_x" };
    },
    async retrieveCheckoutSession() {
      return gateway.retrieved;
    },
    async retrieveSubscription(id: string): Promise<SubscriptionSnapshot> {
      return {
        id,
        customerId: "cus",
        status: "trialing",
        priceId: "price_entry",
        cancelAtPeriodEnd: false,
        trialEnd: gateway.trialEnd,
        feedback: null,
        comment: null,
        metadata: { trial: "true" },
      };
    },
    async createPortalSession() {
      return { url: "https://billing.stripe.test/session" };
    },
    async cancelSubscription(id: string) {
      gateway.cancelled.push(id);
    },
    async cancelAtPeriodEnd() {},
  };
  return gateway;
}

async function listen(pool: import("pg").Pool, stripe: StripeGateway, mails: ReceptionistMail[], now: () => Date) {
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
      welcomePoll: { attempts: 1, delayMs: 1 },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function saveEnv(names: string[]): Array<[string, string | undefined]> {
  return names.map((name) => [name, process.env[name]]);
}

function restoreEnv(saved: Array<[string, string | undefined]>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
