import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import { createApp } from "../../src/index.js";
import { shouldAnswerCaller } from "../../src/receptionist/calls/answer.js";
import { getClient } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { requestCancelAtPeriodEnd } from "../../src/receptionist/stripe/billing.js";
import { receiveStripeEvent } from "../../src/receptionist/stripe/handle.js";
import { runBillingMaintenance } from "../../src/receptionist/stripe/maintenance.js";
import { flushOutbox } from "../../src/receptionist/stripe/outbox.js";
import type { StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { newToken } from "../../src/receptionist/tokens.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const SECRET = "signing-secret-for-tests";

test("portal cancellation stores the exit reason and holds the number for 30 days", { skip: databaseSkip }, async () => {
  const saved = saveEnv([
    "PUBLIC_BASE_URL",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_ENTRY",
    "STRIPE_PORTAL_CONFIGURATION_ID",
    "NUMBER_POOL_HOLD_DAYS",
  ]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.STRIPE_PORTAL_CONFIGURATION_ID = "bpc_portal_test";
  delete process.env.NUMBER_POOL_HOLD_DAYS;
  const now = new Date("2026-11-01T09:00:00.000Z");
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe, mails, () => now);
      try {
        assert.equal((await postEvent(base, paidEvent("evt_cancel_client", "cus_cancel", "sub_cancel", "sam@cancel.test"), SECRET)).status, 200);
        const id = (await pool.query<{ id: string }>("select id from clients")).rows[0].id;
        await activate(pool, id);
        await pool.query(
          `insert into number_pool (e164, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
           values ('+441737000444', 'PN_cancel', 'BU_cancel', 'assigned', $1)`,
          [id],
        );
        const { token, hash } = newToken();
        await pool.query(
          `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'billing', $2, '2026-12-01')`,
          [id, hash],
        );
        const page = await fetch(`${base}/amber/billing/portal?t=${encodeURIComponent(token)}`);
        const again = await fetch(`${base}/amber/billing/portal?t=${encodeURIComponent(token)}`);
        assert.equal(page.status, 200);
        assert.equal(again.status, 200);
        assert.equal(stripe.portals.length, 0);
        const billingHtml = await page.text();
        assert.match(billingHtml, /Manage billing/);
        assert.match(billingHtml, /\/amber\/static\/amber\.css\?v=/);
        assert.equal(billingHtml.includes("Georgia"), false);
        assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'self'[^;]*https:\/\/billing\.stripe\.com/);
        const post = await fetch(`${base}/amber/billing/portal?t=${encodeURIComponent(token)}`, { method: "POST", redirect: "manual" });
        assert.equal(post.status, 303);
        assert.equal(post.headers.get("location"), "https://billing.stripe.test/session");
        assert.equal(stripe.portals[0]?.customerId, "cus_cancel");
        assert.equal(stripe.portals[0]?.configurationId, "bpc_portal_test");

        assert.equal(
          (await postEvent(base, cancelEvent("evt_cancel", "sub_cancel", "cus_cancel", true, "too_expensive", "Too dear"), SECRET)).status,
          200,
        );
        const cancelling = await getClient(pool, id);
        assert.equal(cancelling?.status, "cancelling");
        assert.equal(shouldAnswerCaller(cancelling!, false, now), true);
        const reason = await pool.query<{ cancellation_reason: string; cancellation_comment: string }>(
          "select cancellation_reason, cancellation_comment from clients where id = $1",
          [id],
        );
        assert.equal(reason.rows[0].cancellation_reason, "too_expensive");
        assert.equal(reason.rows[0].cancellation_comment, "Too dear");

        assert.equal((await postEvent(base, deletedEvent("evt_deleted", "sub_cancel", "cus_cancel"), SECRET)).status, 200);
        const closed = await getClient(pool, id);
        assert.equal(closed?.status, "closed");
        const held = await pool.query<{ state: string; held_until: Date }>(
          "select state, held_until from number_pool where last_client_id = $1",
          [id],
        );
        assert.equal(held.rows[0].state, "held");
        assert.equal(held.rows[0].held_until.toISOString(), "2026-12-01T09:00:00.000Z");
        await runBillingMaintenance(pool, new Date("2026-12-02T09:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        const pooled = await pool.query<{ state: string }>("select state from number_pool where last_client_id = $1", [id]);
        assert.equal(pooled.rows[0].state, "available");
        await requestCancelAtPeriodEnd(stripe, "sub_admin");
        assert.deepEqual(stripe.periodEnds, ["sub_admin"]);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
  }
});

test("a failed payment is answered for 7 days, then paused, and a payment in the hold resumes", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY", "PAYMENT_FAILED_GRACE_DAYS", "FAILED_PAYMENT_NUMBER_HOLD_DAYS"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  delete process.env.PAYMENT_FAILED_GRACE_DAYS;
  delete process.env.FAILED_PAYMENT_NUMBER_HOLD_DAYS;
  let now = new Date("2026-11-01T09:00:00.000Z");
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe, mails, () => now);
      try {
        assert.equal((await postEvent(base, paidEvent("evt_pay_client", "cus_pay", "sub_pay", "sam@pay.test"), SECRET)).status, 200);
        const id = (await pool.query<{ id: string }>("select id from clients where stripe_customer_id = 'cus_pay'")).rows[0].id;
        await activate(pool, id);
        await pool.query(
          `insert into number_pool (e164, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
           values ('+441737000555', 'PN_pay', 'BU_pay', 'assigned', $1)`,
          [id],
        );
        assert.equal((await postEvent(base, failedEvent("evt_fail", "cus_pay", "sub_pay"), SECRET)).status, 200);
        assert.equal((await postEvent(base, failedEvent("evt_fail_2", "cus_pay", "sub_pay"), SECRET)).status, 200);
        const failed = await getClient(pool, id);
        assert.equal(failed?.status, "payment_failed");
        assert.equal(shouldAnswerCaller(failed!, false, now), true);
        assert.equal(mails.filter((mail) => mail.subject.startsWith("Payment failed for")).length, 1);
        assert.match(mails.find((mail) => mail.subject.startsWith("Payment failed for"))?.text ?? "", /keeps answering for 7 days/);

        await runBillingMaintenance(pool, new Date("2026-11-07T09:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        assert.equal((await getClient(pool, id))?.status, "payment_failed");
        await runBillingMaintenance(pool, new Date("2026-11-08T09:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        const paused = await getClient(pool, id);
        assert.equal(paused?.status, "paused");
        assert.equal(shouldAnswerCaller(paused!, false, new Date("2026-11-08T09:00:00.000Z")), false);
        const held = await pool.query<{ state: string; e164: string }>(
          "select state, e164 from number_pool where last_client_id = $1",
          [id],
        );
        assert.equal(held.rows[0].state, "held");
        assert.equal(mails.filter((mail) => mail.subject.startsWith("AI Call Assist has paused")).length, 1);

        now = new Date("2026-11-20T09:00:00.000Z");
        assert.equal((await postEvent(base, invoiceEvent("evt_recovered", "cus_pay", "sub_pay"), SECRET)).status, 200);
        const resumed = await getClient(pool, id);
        assert.equal(resumed?.status, "active");
        assert.equal(shouldAnswerCaller(resumed!, false, now), true);
        const number = await pool.query<{ state: string; e164: string }>(
          "select state, e164 from number_pool where last_client_id = $1",
          [id],
        );
        assert.equal(number.rows[0].state, "assigned");
        assert.equal(number.rows[0].e164, "+441737000555");
        assert.equal(stripe.calls.filter((call) => call !== "retrieveCheckoutSession").length, 0);

        assert.equal((await postEvent(base, paidEvent("evt_lapse_client", "cus_lapse", "sub_lapse", "sam@lapse.test"), SECRET)).status, 200);
        const lapseId = (await pool.query<{ id: string }>("select id from clients where stripe_customer_id = 'cus_lapse'")).rows[0].id;
        await activate(pool, lapseId);
        await pool.query(
          `insert into number_pool (e164, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
           values ('+441737000666', 'PN_lapse', 'BU_lapse', 'assigned', $1)`,
          [lapseId],
        );
        now = new Date("2026-11-01T09:00:00.000Z");
        assert.equal((await postEvent(base, failedEvent("evt_lapse_fail", "cus_lapse", "sub_lapse"), SECRET)).status, 200);
        await runBillingMaintenance(pool, new Date("2026-11-08T09:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        await runBillingMaintenance(pool, new Date("2026-12-09T09:00:00.000Z"), async (message) => {
          mails.push(message);
        });
        assert.equal((await getClient(pool, lapseId))?.status, "closed");
        const returned = await pool.query<{ state: string }>("select state from number_pool where last_client_id = $1", [lapseId]);
        assert.equal(returned.rows[0].state, "available");
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
  }
});

test("a school whose account is closed can pay again and is sent a set-up link", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe, mails, () => new Date("2026-11-01T09:00:00.000Z"));
      try {
        await postEvent(base, paidEvent("evt_first", "cus_first", "sub_first", "sam@back.test"), SECRET);
        await pool.query("update clients set status = 'closed'");
        mails.length = 0;
        const again = await postEvent(base, paidEvent("evt_again", "cus_again", "sub_again", "sam@back.test"), SECRET);
        assert.equal(again.status, 200);
        const rows = await pool.query<{ status: string; stripe_subscription_id: string }>(
          "select status, stripe_subscription_id from clients order by stripe_subscription_id",
        );
        assert.deepEqual(rows.rows, [
          { status: "onboarding", stripe_subscription_id: "sub_again" },
          { status: "closed", stripe_subscription_id: "sub_first" },
        ]);
        assert.ok(mails.some((mail) => mail.to === "sam@back.test" && mail.text.includes("/amber/magic?t=")));
        assert.ok(!stripe.calls.some((call) => call.startsWith("cancel:")));
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
  }
});

test("a second checkout with a paying school's email does not replace its plan", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe, mails, () => new Date("2026-11-01T09:00:00.000Z"));
      try {
        await postEvent(base, paidEvent("evt_owner", "cus_owner", "sub_owner", "sam@paid.test"), SECRET);
        await activate(pool, (await pool.query<{ id: string }>("select id from clients")).rows[0].id);
        mails.length = 0;
        const other = await postEvent(base, paidEvent("evt_other", "cus_other", "sub_other", "sam@paid.test"), SECRET);
        assert.equal(other.status, 200);
        const row = await pool.query("select stripe_subscription_id, stripe_customer_id from clients");
        assert.deepEqual(row.rows, [{ stripe_subscription_id: "sub_owner", stripe_customer_id: "cus_owner" }]);
        assert.deepEqual(stripe.calls.filter((call) => call.startsWith("cancel:")), ["cancel:sub_other"]);
        assert.ok(mails.some((mail) => mail.to === "sam@paid.test" && mail.text.includes("/amber/billing/portal?t=")));
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
  }
});

test("a failed email keeps the payment, lets the others go, and is sent on a later run", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY", "ADMIN_APPROVAL_EMAIL"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.ADMIN_APPROVAL_EMAIL = "grant@dss.test";
  try {
    await withSchema(async (pool) => {
      const sent: string[] = [];
      let down = true;
      const send = async (message: ReceptionistMail) => {
        if (down && message.to === "sam@mail.test") throw new Error("mail is down");
        sent.push(message.to);
      };
      await receiveStripeEvent(pool, paidEvent("evt_mail", "cus_mail", "sub_mail", "sam@mail.test") as never, {
        sendMail: send,
        now: () => new Date(),
      });
      assert.equal((await pool.query("select 1 from clients")).rows.length, 1);
      assert.deepEqual(sent, ["grant@dss.test"]);
      down = false;
      await pool.query("update email_outbox set next_try_at = now()");
      await flushOutbox(pool, send);
      assert.deepEqual(sent, ["grant@dss.test", "sam@mail.test"]);
      assert.equal((await pool.query("select 1 from email_outbox")).rows.length, 0);
    });
  } finally {
    restoreEnv(saved);
  }
});

async function activate(pool: import("pg").Pool, id: string): Promise<void> {
  for (const status of ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const) {
    await transitionClient(pool, { clientId: id, to: status, actor: "system" });
  }
}

function paidEvent(id: string, customer: string, subscription: string, email: string) {
  return {
    id,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${id}`,
        object: "checkout.session",
        mode: "subscription",
        payment_status: "paid",
        customer,
        subscription,
        customer_details: { email, name: "Sam" },
        metadata: { plan: "entry" },
        consent: { terms_of_service: "accepted" },
        currency: "gbp",
        amount_total: 2999,
      },
    },
  };
}

function cancelEvent(id: string, subscription: string, customer: string, cancel: boolean, feedback: string | null, comment: string | null) {
  return {
    id,
    object: "event",
    type: "customer.subscription.updated",
    data: {
      object: {
        id: subscription,
        object: "subscription",
        customer,
        status: "active",
        cancel_at_period_end: cancel,
        cancellation_details: { feedback, comment, reason: "cancellation_requested" },
        metadata: { plan: "entry" },
        items: { data: [{ price: { id: "price_entry" } }] },
      },
    },
  };
}

function deletedEvent(id: string, subscription: string, customer: string) {
  return {
    id,
    object: "event",
    type: "customer.subscription.deleted",
    data: {
      object: {
        id: subscription,
        object: "subscription",
        customer,
        status: "canceled",
        metadata: { plan: "entry" },
      },
    },
  };
}

function failedEvent(id: string, customer: string, subscription: string) {
  return {
    id,
    object: "event",
    type: "invoice.payment_failed",
    data: { object: { id: `in_${id}`, object: "invoice", customer, subscription, currency: "gbp" } },
  };
}

function invoiceEvent(id: string, customer: string, subscription: string) {
  return {
    id,
    object: "event",
    type: "invoice.paid",
    data: {
      object: {
        id: `in_${id}`,
        object: "invoice",
        customer,
        subscription,
        currency: "gbp",
        lines: {
          data: [
            {
              period: {
                start: Date.parse("2026-11-20T00:00:00.000Z") / 1000,
                end: Date.parse("2026-12-20T00:00:00.000Z") / 1000,
              },
              price: { id: "price_entry" },
            },
          ],
        },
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

function fakeStripe(): StripeGateway & {
  portals: Array<{ customerId: string; configurationId?: string }>;
  periodEnds: string[];
  calls: string[];
} {
  const portals: Array<{ customerId: string; configurationId?: string }> = [];
  const periodEnds: string[] = [];
  const calls: string[] = [];
  return {
    portals,
    periodEnds,
    calls,
    async createCheckoutSession() {
      calls.push("createCheckoutSession");
      return { id: "cs", url: "https://checkout.stripe.test/pay/cs" };
    },
    async retrieveCheckoutSession() {
      calls.push("retrieveCheckoutSession");
      return undefined;
    },
    async retrieveSubscription() {
      calls.push("retrieveSubscription");
      return undefined;
    },
    async createPortalSession(input) {
      calls.push("createPortalSession");
      portals.push(input);
      return { url: "https://billing.stripe.test/session" };
    },
    async cancelSubscription(id) {
      calls.push(`cancel:${id}`);
    },
    async cancelAtPeriodEnd(id) {
      calls.push("cancelAtPeriodEnd");
      periodEnds.push(id);
    },
  };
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
