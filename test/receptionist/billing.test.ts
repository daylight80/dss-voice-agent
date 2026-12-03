import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import Stripe from "stripe";
import { hashToken, signTopupToken, verifyTopupToken } from "../../src/receptionist/approval/tokens.js";
import { canTransition } from "../../src/receptionist/clients/state.js";
import type { SendEmail } from "../../src/receptionist/calls/usage.js";
import { billingConfig, type BillingConfig } from "../../src/receptionist/config.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import type { StripeApi } from "../../src/receptionist/stripe/api.js";
import { createBillingRouter, topupOffer } from "../../src/receptionist/stripe/billing.js";
import { pauseOverdue } from "../../src/receptionist/stripe/grace.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const NOW = new Date("2027-01-15T12:00:00Z");
const START = Date.parse("2027-01-15T00:00:00Z") / 1000;
const END = Date.parse("2027-02-15T00:00:00Z") / 1000;
const WEBHOOK_SECRET = crypto.randomBytes(24).toString("hex");

const env = {
  STRIPE_SECRET_KEY: "x",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_ENTRY: "price_entry",
  STRIPE_PRICE_PLAN200: "price_200",
  STRIPE_PRICE_PLAN300: "price_300",
  PUBLIC_BASE_URL: "https://amber.example.test/",
  APPROVAL_SIGNING_SECRET: crypto.randomBytes(32).toString("hex"),
  SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
  NOTIFY_TO_EMAIL: "agency@example.test",
};

type Sent = Parameters<SendEmail>[0];
type World = {
  url: string;
  pool: Pool;
  sent: Sent[];
  checkouts: Stripe.Checkout.SessionCreateParams[];
  billing: BillingConfig;
  event: (type: string, object: unknown, id?: string) => Promise<number>;
};

const signer = new Stripe("x");

async function withBilling(overrides: Record<string, string>, fn: (world: World) => Promise<void>, pool?: Pool) {
  const billing = billingConfig({ ...env, ...overrides });
  const sent: Sent[] = [];
  const checkouts: Stripe.Checkout.SessionCreateParams[] = [];
  const stripe: StripeApi = {
    createCheckout: async (params) => {
      checkouts.push(params);
      return { id: "cs_test_new", url: "https://checkout.stripe.test/pay" };
    },
    getCheckout: async (id) => ({
      id, status: id === "cs_test_unpaid" ? "open" : "complete", payment_status: "paid",
      customer: "cus_1", metadata: { app: "amber" },
    }),
    getSubscription: async (id) => ({
      id, items: { data: [{ current_period_start: START, current_period_end: END }] },
    }),
    cancelAtPeriodEnd: async () => {},
    readEvent: (raw, signature) => signer.webhooks.constructEvent(raw, signature, WEBHOOK_SECRET) as never,
  };
  const app = express();
  app.use(express.json({ verify: (req, _res, buffer) => void Object.assign(req, { rawBody: buffer }) }));
  app.use(createBillingRouter({
    pool: pool!, stripe, billing, now: () => NOW, pause: async () => {},
    sendEmail: async (message) => (sent.push(message), true),
  }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const event = async (type: string, object: unknown, id: string = crypto.randomUUID()) => {
    const payload = JSON.stringify({ id, type, created: START, data: { object } });
    const response = await fetch(`${url}/amber/stripe/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }),
      },
      body: payload,
    });
    return response.status;
  };
  try {
    await fn({ url, pool: pool!, sent, checkouts, billing, event });
  } finally {
    server.close();
  }
}

const withDbBilling = (overrides: Record<string, string>, fn: (world: World) => Promise<void>) =>
  inFreshSchema(async (pool) => {
    await migrate(pool);
    await withBilling(overrides, fn, pool);
  });

const get = (url: string) => fetch(url, { redirect: "manual" });
const rows = async (pool: Pool, sql: string) => (await pool.query(sql)).rows;
const status = async (pool: Pool) => (await rows(pool, "select status from clients"))[0].status;

const signup = (plan = "entry") => ({
  id: "cs_test_signup", mode: "subscription", payment_status: "paid", customer: "cus_1", subscription: "sub_1",
  metadata: { app: "amber", plan }, customer_details: { email: "school@example.test", name: "A School" },
  consent: { terms_of_service: "accepted" },
});

const invoice = (price: string, reason = "subscription_cycle", start = END, end = END + 2_419_200) => ({
  customer: "cus_1", billing_reason: reason,
  parent: { subscription_details: { subscription: "sub_1" } },
  lines: { data: [{ period: { start, end }, pricing: { price_details: { price } } }] },
});

test("billing settings: missing variables are named, and values are never shown", () => {
  assert.throws(() => billingConfig({ STRIPE_SECRET_KEY: "hidden-value" }), (err: Error) =>
    /STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ENTRY/.test(err.message) && !err.message.includes("hidden-value"));
  assert.throws(() => billingConfig({ ...env, APPROVAL_SIGNING_SECRET: "short" }), /32 characters/);
  assert.throws(() => billingConfig({ ...env, TOPUP_PRICES_JSON: "{}" }), /TOPUP_PRICES_JSON/);
  const billing = billingConfig(env);
  assert.equal(billing.publicBaseUrl, "https://amber.example.test");
  assert.deepEqual([billing.topupPricesConfirmed, billing.allowPromoCodes, billing.paymentGraceDays], [false, false, 7]);
});

test("a top-up link cannot be altered or used late, and offers wait for confirmed prices", () => {
  const secret = env.APPROVAL_SIGNING_SECRET;
  const token = signTopupToken("client-a", new Date(NOW.getTime() + 1000), secret);
  assert.equal(verifyTopupToken(token, secret, NOW), "client-a");
  assert.equal(verifyTopupToken(token.replace("client-a", "client-b"), secret, NOW), undefined);
  assert.equal(verifyTopupToken(token, secret, new Date(NOW.getTime() + 2000)), undefined);
  assert.equal(verifyTopupToken("nonsense", secret, NOW), undefined);
  assert.equal(topupOffer(billingConfig(env), "client-a", "entry", NOW), undefined);
  const offer = topupOffer(billingConfig({ ...env, TOPUP_PRICES_CONFIRMED: "true" }), "client-a", "entry", NOW);
  assert.match(offer!, /50 minutes for £15/);
});

test("status moves follow the rules, and a closed client stays closed", () => {
  assert.equal(canTransition("active", "payment_failed"), true);
  assert.equal(canTransition("onboarding", "active"), false);
  assert.equal(canTransition("provisioning", "closed"), true);
  assert.equal(canTransition("closed", "active"), false);
});

test("checkout goes to Stripe with the right price, no set-up fee and tax off", async () => {
  await withBilling({}, async ({ url, checkouts }) => {
    const response = await get(`${url}/amber/checkout?plan=entry`);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "https://checkout.stripe.test/pay");
    const params = checkouts[0];
    assert.deepEqual(params.line_items, [{ price: "price_entry", quantity: 1 }]);
    assert.deepEqual([params.locale, params.automatic_tax?.enabled, params.mode], ["en-GB", false, "subscription"]);
    assert.equal((await get(`${url}/amber/checkout?plan=gold`)).status, 400);
    assert.equal(checkouts.length, 1);
    const topup = await get(`${url}/amber/topup?t=anything&pack=50`);
    assert.match(await topup.text(), /not available yet/);
  });
});

test("an unsigned or wrongly signed event is refused", async () => {
  await withBilling({}, async ({ url }) => {
    const response = await fetch(`${url}/amber/stripe/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=bad" },
      body: "{}",
    });
    assert.equal(response.status, 400);
  });
});

test("a paid sign-up makes one client, one period and one link, however often it arrives", { skip }, async () => {
  await withDbBilling({}, async ({ url, pool, sent, event }) => {
    assert.equal(await event("checkout.session.completed", signup("plan200"), "evt_1"), 200);
    assert.equal(await event("checkout.session.completed", signup("plan200"), "evt_1"), 200);
    assert.equal(await event("invoice.paid", invoice("price_200", "subscription_create", START, END)), 200);

    assert.equal((await rows(pool, "select 1 from clients where terms_accepted_at is not null")).length, 1);
    assert.deepEqual(await rows(pool, "select allowance_minutes from usage_periods"), [{ allowance_minutes: 200 }]);
    const mail = sent.filter((m) => m.to === "school@example.test");
    assert.equal(mail.length, 1);
    assert.equal(mail[0].copyGrant, false);
    const token = /magic\?t=([\w-]+)/.exec(mail[0].text)![1];
    assert.deepEqual(await rows(pool, "select token_hash from magic_links"), [{ token_hash: hashToken(token) }]);
    assert.equal(sent.filter((m) => m.to === "agency@example.test").length, 1);

    const welcome = await get(`${url}/amber/welcome?cs=cs_test_abc`);
    assert.deepEqual([welcome.status, welcome.headers.get("location")], [302, "/amber/onboarding"]);
    assert.match(welcome.headers.get("set-cookie")!, /^amber_session=.*Path=\/amber;.*HttpOnly; Secure; SameSite=Lax/);
    assert.equal((await get(`${url}/amber/welcome?cs=cs_test_unpaid`)).status, 400);
    assert.equal((await get(`${url}/amber/welcome?cs=<script>`)).status, 400);
  });
});

test("each plan opens its own allowance, and other products are ignored", { skip }, async () => {
  await withDbBilling({}, async ({ pool, sent, event }) => {
    await event("checkout.session.completed", signup());
    await event("invoice.paid", invoice("price_300"));
    await event("invoice.paid", invoice("price_of_another_product", "subscription_cycle", END * 2, END * 2 + 60));
    assert.equal(await event("checkout.session.completed", { ...signup(), customer: "cus_2", metadata: {} }), 200);
    assert.deepEqual(
      (await rows(pool, "select allowance_minutes from usage_periods order by period_start")).map((r) => r.allowance_minutes),
      [100, 300],
    );
    assert.equal((await rows(pool, "select 1 from clients")).length, 1);
    assert.equal(sent.filter((m) => m.to === "school@example.test").length, 1);
  });
});

test("a failed payment warns, pauses after the grace days, and a later payment restores", { skip }, async () => {
  await withDbBilling({}, async ({ pool, sent, event }) => {
    await event("checkout.session.completed", signup());
    // Still being set up: the status must not move.
    await event("invoice.payment_failed", invoice("price_entry"));
    assert.equal(await status(pool), "onboarding");

    await pool.query("update clients set status = 'active'");
    await event("invoice.payment_failed", invoice("price_entry"));
    assert.equal(await status(pool), "payment_failed");
    assert.equal(sent.filter((m) => /did not go through/.test(m.subject)).length, 1);

    assert.equal(await pauseOverdue(pool, 7, new Date(NOW.getTime() + 6 * 86_400_000)), 0);
    assert.equal(await pauseOverdue(pool, 7, new Date(NOW.getTime() + 8 * 86_400_000)), 1);
    assert.equal(await status(pool), "paused");

    await event("invoice.paid", invoice("price_entry"));
    assert.equal(await status(pool), "active");

    // A pause Grant made by hand is not undone by a payment.
    await pool.query("update clients set status = 'paused'");
    await event("invoice.paid", invoice("price_entry"));
    assert.equal(await status(pool), "paused");
  });
});

test("cancelling, changing plan and closing", { skip }, async () => {
  await withDbBilling({}, async ({ pool, event }) => {
    await event("checkout.session.completed", signup());
    await pool.query("update clients set status = 'active'");
    const subscription = (cancel: boolean) =>
      ({ id: "sub_1", cancel_at_period_end: cancel, items: { data: [{ price: { id: "price_200" } }] } });
    await event("customer.subscription.updated", subscription(true));
    assert.equal(await status(pool), "cancelling");
    assert.deepEqual(await rows(pool, "select plan from clients"), [{ plan: "plan200" }]);
    assert.deepEqual(await rows(pool, "select allowance_minutes from usage_periods"), [{ allowance_minutes: 200 }]);
    await event("customer.subscription.updated", subscription(false));
    assert.equal(await status(pool), "active");
    await event("customer.subscription.deleted", subscription(false));
    assert.equal(await status(pool), "closed");
  });
});

test("a top-up records the price actually paid and lasts to the end of the period", { skip }, async () => {
  await withDbBilling({ TOPUP_PRICES_CONFIRMED: "true" }, async ({ url, pool, sent, checkouts, billing, event }) => {
    await event("checkout.session.completed", signup());
    await pool.query("update clients set status = 'active'");
    const id = (await rows(pool, "select id from clients"))[0].id;

    const token = signTopupToken(id, new Date(NOW.getTime() + 60_000), billing.signingSecret);
    assert.equal((await get(`${url}/amber/topup?t=${token}&pack=50`)).status, 303);
    assert.equal(checkouts[0].line_items![0].price_data!.unit_amount, 1500);
    assert.equal((await get(`${url}/amber/topup?t=${token}&pack=75`)).status, 400);

    const paid = {
      id: "cs_test_topup", mode: "payment", payment_status: "paid", amount_total: 1200,
      metadata: { app: "amber", kind: "topup", client_id: id, minutes: "50" },
    };
    await event("checkout.session.completed", paid);
    await event("checkout.session.async_payment_succeeded", paid);
    assert.deepEqual(await rows(pool, "select minutes, price_pence, expires_at from topups"), [
      { minutes: 50, price_pence: 1200, expires_at: new Date(END * 1000) },
    ]);
    assert.match(sent.at(-1)!.text, /You paid £12\./);
  });
});
