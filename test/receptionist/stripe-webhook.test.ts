import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";
import { createApp } from "../../src/index.js";
import { newToken } from "../../src/receptionist/tokens.js";
import type { BuiltCheckout } from "../../src/receptionist/stripe/checkout.js";
import type { RetrievedCheckout, StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { resetCheckoutLimitsForTests } from "../../src/receptionist/stripe/http.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const SECRET = "signing-secret-for-tests";

test("webhooks reject a bad signature, create one client, and open the usage period", { skip: databaseSkip }, async () => {
  const saved = saveEnv([
    "PUBLIC_BASE_URL",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_ENTRY",
    "STRIPE_PRICE_PLAN200",
    "STRIPE_PRICE_PLAN300",
    "ADMIN_EMAIL",
    "TOPUP_EXPIRY_DAYS",
  ]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.STRIPE_PRICE_PLAN200 = "price_plan200";
  process.env.STRIPE_PRICE_PLAN300 = "price_plan300";
  process.env.ADMIN_EMAIL = "grant@example.test";
  process.env.TOPUP_EXPIRY_DAYS = "90";
  resetCheckoutLimitsForTests();
  const now = new Date("2026-06-15T09:00:00.000Z");
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe, mails, () => now);
      try {
        const bad = await postEvent(base, { id: "evt_bad", type: "checkout.session.completed", data: { object: {} } }, "not-the-secret");
        assert.equal(bad.status, 400);
        const none = await pool.query("select count(*)::int as n from stripe_events");
        assert.equal(none.rows[0].n, 0);

        const checkout = subscriptionEvent("evt_paid_entry", "cus_entry", "sub_entry", "entry", "Sam@School.test");
        const first = await postEvent(base, checkout, SECRET);
        assert.equal(first.status, 200);
        const second = await postEvent(base, checkout, SECRET);
        assert.equal(second.status, 200);
        const clients = await pool.query<{ n: number; email: string; plan: string; terms: Date | null }>(
          "select count(*)::int as n, min(contact_email) as email, min(plan) as plan, min(terms_accepted_at) as terms from clients",
        );
        assert.equal(clients.rows[0].n, 1);
        assert.equal(clients.rows[0].email, "sam@school.test");
        assert.equal(clients.rows[0].plan, "entry");
        assert.ok(clients.rows[0].terms);
        const setupMails = mails.filter((mail) => mail.subject === "Set up your AI Call Assist receptionist");
        assert.equal(setupMails.length, 1);
        assert.match(setupMails[0].text, /£29\.99 a month/);
        assert.match(setupMails[0].text, /no VAT/i);
        assert.match(setupMails[0].text, /no set-up fee/i);
        assert.match(setupMails[0].text, /\/amber\/magic\?t=/);
        const token = setupMails[0].text.match(/t=([^&\s]+)/)?.[1] ?? "";
        const stored = await pool.query<{ token_hash: string }>("select token_hash from magic_links");
        assert.equal(stored.rows.some((row) => row.token_hash === decodeURIComponent(token)), false);
        const grantMails = mails.filter((mail) => mail.to === "grant@example.test");
        assert.equal(grantMails.length, 1);
        assert.equal(grantMails[0].subject, "New AI Call Assist school");
        assert.match(grantMails[0].text, /Plan: Entry/);
        assert.match(grantMails[0].text, /Client: /);
        assert.match(grantMails[0].text, /Email: sam@school.test/);
        assert.equal(stripe.calls.length, 0);

        const ignored = await postEvent(base, { id: "evt_ping", type: "ping", data: { object: { id: "ping" } } }, SECRET);
        assert.equal(ignored.status, 200);

        const early = await postEvent(
          base,
          invoiceEvent("evt_early", "cus_missing", "sub_missing", "price_entry", "2026-06-01", "2026-07-01"),
          SECRET,
        );
        assert.equal(early.status, 500);
        const unprocessed = await pool.query<{ processed_at: Date | null }>(
          "select processed_at from stripe_events where event_id = 'evt_early'",
        );
        assert.equal(unprocessed.rows[0]?.processed_at ?? null, null);

        for (const plan of [
          { key: "plan200", price: "price_plan200", allowance: 200, customer: "cus_200", subscription: "sub_200" },
          { key: "plan300", price: "price_plan300", allowance: 300, customer: "cus_300", subscription: "sub_300" },
        ] as const) {
          const created = await postEvent(
            base,
            subscriptionEvent(`evt_${plan.key}`, plan.customer, plan.subscription, plan.key, `${plan.key}@school.test`),
            SECRET,
          );
          assert.equal(created.status, 200);
          const paid = await postEvent(
            base,
            invoiceEvent(`evt_inv_${plan.key}`, plan.customer, plan.subscription, plan.price, "2026-06-01", "2026-07-01"),
            SECRET,
          );
          assert.equal(paid.status, 200);
          const period = await pool.query<{ allowance_minutes: number }>(
            `select allowance_minutes from usage_periods p join clients c on c.id = p.client_id where c.stripe_customer_id = $1`,
            [plan.customer],
          );
          assert.equal(period.rows[0].allowance_minutes, plan.allowance);
        }

        const entryId = (
          await pool.query<{ id: string }>("select id from clients where stripe_customer_id = 'cus_entry'")
        ).rows[0].id;
        await pool.query(
          `insert into usage_periods (client_id, period_start, period_end, allowance_minutes, overage_minutes, overage_pence)
           values ($1, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 100, 2, 60)`,
          [entryId],
        );
        const entryInvoice = await postEvent(
          base,
          invoiceEvent("evt_inv_entry", "cus_entry", "sub_entry", "price_entry", "2026-06-01", "2026-07-01"),
          SECRET,
        );
        assert.equal(entryInvoice.status, 200);
        const entryPeriod = await pool.query<{ allowance_minutes: number }>(
          `select allowance_minutes from usage_periods where client_id = $1 and period_start = '2026-06-01T00:00:00Z'`,
          [entryId],
        );
        assert.equal(entryPeriod.rows[0].allowance_minutes, 100);
        const unbilled = await pool.query<{ method: string }>(
          "select meta->>'method' as method from audit_log where action = 'overage_unbilled'",
        );
        assert.equal(unbilled.rows[0].method, "unbilled_next_invoice");
        assert.equal(stripe.calls.length, 0);

        const replayInvoice = await postEvent(
          base,
          invoiceEvent("evt_inv_entry", "cus_entry", "sub_entry", "price_entry", "2026-06-01", "2026-07-01"),
          SECRET,
        );
        assert.equal(replayInvoice.status, 200);
        const periods = await pool.query<{ n: number }>(
          "select count(*)::int as n from usage_periods where client_id = $1",
          [entryId],
        );
        assert.equal(periods.rows[0].n, 2);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetCheckoutLimitsForTests();
  }
});

test("a top-up payment stores the price paid and the welcome page does not echo the session", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["PUBLIC_BASE_URL", "WP_PRODUCT_URL", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ENTRY", "TOPUP_PRICES_CONFIRMED"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.WP_PRODUCT_URL = "https://example.test/pricing";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  delete process.env.TOPUP_PRICES_CONFIRMED;
  resetCheckoutLimitsForTests();
  const now = new Date("2026-08-01T00:00:00.000Z");
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const stripe = fakeStripe();
      stripe.retrieved = {
        id: "cs_paid_hidden",
        status: "complete",
        paymentStatus: "paid",
        mode: "subscription",
        customerId: "cus_entry",
        subscriptionId: "sub_entry",
        metadata: { plan: "entry" },
        email: "sam@school.test",
        name: "Sam",
        postcode: null,
        termsAccepted: true,
        amountTotal: 2999,
        currency: "gbp",
      };
      const { base, close } = await listen(pool, stripe, mails, () => now);
      try {
        const created = await postEvent(
          base,
          subscriptionEvent("evt_for_topup", "cus_entry", "sub_entry", "entry", "sam@school.test"),
          SECRET,
        );
        assert.equal(created.status, 200);
        const client = await pool.query<{ id: string }>("select id from clients");
        const { token, hash } = newToken();
        await pool.query(
          `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'topup', $2, '2026-08-20')`,
          [client.rows[0].id, hash],
        );
        const topup = await fetch(`${base}/amber/topup?t=${encodeURIComponent(token)}&pack=50`, { redirect: "manual" });
        assert.equal(topup.status, 303);
        const session = stripe.checkouts.at(-1);
        assert.equal(session?.mode, "payment");
        assert.equal(session?.metadata.kind, "topup");
        assert.equal(session?.metadata.minutes, "50");
        assert.equal(session?.metadata.client_id, client.rows[0].id);
        const line = session?.lineItems[0];
        assert.ok(line && "priceData" in line);
        if (line && "priceData" in line) {
          assert.equal(line.priceData.unitAmount, 1500);
          assert.equal(line.priceData.productName, "AI Call Assist top-up, 50 minutes");
          assert.equal(line.priceData.currency, "gbp");
        }
        assert.equal(session?.automaticTax, false);

        const paid = topupEvent("evt_topup", client.rows[0].id, "cs_topup_1", 1400);
        assert.equal((await postEvent(base, paid, SECRET)).status, 200);
        assert.equal((await postEvent(base, paid, SECRET)).status, 200);
        const row = await pool.query<{ price_pence: number; expires_at: Date; n: number }>(
          "select price_pence, expires_at, count(*)::int as n from topups group by price_pence, expires_at",
        );
        assert.equal(row.rows.length, 1);
        assert.equal(row.rows[0].price_pence, 1400);
        assert.equal(row.rows[0].expires_at.toISOString().slice(0, 10), "2026-10-30");
        assert.equal(mails.filter((mail) => mail.subject.startsWith("AI Call Assist top-up")).length, 1);

        const welcome = await fetch(`${base}/amber/welcome?cs=cs_paid_hidden`, { redirect: "manual" });
        assert.equal(welcome.status, 302);
        assert.equal(welcome.headers.get("location"), "/amber/onboarding");
        const cookie = welcome.headers.get("set-cookie") ?? "";
        assert.match(cookie, /amber_session=/);
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /Secure/i);
        assert.match(cookie, /SameSite=Lax/i);
        assert.match(cookie, /Path=\/amber/);
        assert.equal(cookie.includes("cs_paid_hidden"), false);

        stripe.retrieved = { ...stripe.retrieved, status: "open", paymentStatus: "unpaid" };
        const unpaid = await fetch(`${base}/amber/welcome?cs=cs_paid_hidden`, { redirect: "manual" });
        assert.equal(unpaid.status, 200);
        const body = await unpaid.text();
        assert.equal(body.includes("cs_paid_hidden"), false);
        assert.match(body, /not complete/);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetCheckoutLimitsForTests();
  }
});

function subscriptionEvent(id: string, customer: string, subscription: string, plan: string, email: string) {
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
        payment_status: "paid",
        customer,
        subscription,
        customer_details: { email, name: "Sam Taylor" },
        metadata: { plan },
        consent: { terms_of_service: "accepted" },
        currency: "gbp",
        amount_total: 2999,
      },
    },
  };
}

function invoiceEvent(id: string, customer: string, subscription: string, price: string, start: string, end: string) {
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
              period: { start: Date.parse(`${start}T00:00:00.000Z`) / 1000, end: Date.parse(`${end}T00:00:00.000Z`) / 1000 },
              price: { id: price },
            },
          ],
        },
      },
    },
  };
}

function topupEvent(id: string, clientId: string, sessionId: string, amount: number) {
  return {
    id,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        mode: "payment",
        payment_status: "paid",
        currency: "gbp",
        amount_total: amount,
        metadata: { kind: "topup", minutes: "50", client_id: clientId },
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

function fakeStripe(): StripeGateway & { checkouts: BuiltCheckout[]; calls: string[]; retrieved?: RetrievedCheckout } {
  const checkouts: BuiltCheckout[] = [];
  const calls: string[] = [];
  const gateway: StripeGateway & { checkouts: BuiltCheckout[]; calls: string[]; retrieved?: RetrievedCheckout } = {
    checkouts,
    calls,
    async createCheckoutSession(input) {
      calls.push("createCheckoutSession");
      checkouts.push(input);
      return { id: `cs_${checkouts.length}`, url: "https://checkout.stripe.test/pay/cs_topup" };
    },
    async retrieveCheckoutSession() {
      calls.push("retrieveCheckoutSession");
      return gateway.retrieved;
    },
    async retrieveSubscription() {
      calls.push("retrieveSubscription");
      return undefined;
    },
    async createPortalSession() {
      calls.push("createPortalSession");
      return { url: "https://billing.stripe.test/session" };
    },
    async cancelSubscription() {
      calls.push("cancelSubscription");
    },
    async cancelAtPeriodEnd() {
      calls.push("cancelAtPeriodEnd");
    },
  };
  return gateway;
}

async function listen(
  pool: import("pg").Pool,
  stripe: StripeGateway,
  mails: ReceptionistMail[],
  now: () => Date,
) {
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
