import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../../src/index.js";
import {
  CHECKOUT_SUBMIT_MESSAGE,
  cardTrialSubmitMessage,
  planCheckout,
  type BuiltCheckout,
} from "../../src/receptionist/stripe/checkout.js";
import { createLiveStripeGateway, type StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { resetCheckoutLimitsForTests } from "../../src/receptionist/stripe/http.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const BASE = {
  plan: "plan300" as const,
  priceId: "price_entry",
  trialDays: 7,
  successUrl: "https://amber.example.test/amber/welcome?cs={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://drivingschoolsolutions.co.uk/#pricing",
  allowPromotionCodes: false,
};

test("a card-backed trial asks for a card now and never converts without one", () => {
  const built = planCheckout({ ...BASE, trial: true, trialRequiresCard: true, trialMinutes: 30 });
  assert.equal(built.mode, "subscription");
  assert.equal(built.paymentMethodCollection, "always");
  assert.equal(built.subscriptionData?.trialPeriodDays, 7);
  assert.equal(built.subscriptionData?.missingPaymentMethod, "cancel");
  assert.equal(built.metadata.plan, "entry");
  assert.equal(built.metadata.trial, "true");
  assert.equal(built.metadata.card_trial, "true");
  assert.deepEqual(built.subscriptionData?.metadata, built.metadata);
  assert.equal(built.automaticTax, false);
  assert.equal(built.termsOfService, "required");
  assert.equal(built.locale, "en-GB");
});

test("the card-backed trial message states the price, the limit and the way out", () => {
  const message = planCheckout({ ...BASE, trial: true, trialRequiresCard: true, trialMinutes: 30 }).submitMessage;
  assert.equal(message, cardTrialSubmitMessage(7, 30));
  for (const part of ["7 days free", "30 minutes", "£29.99 a month", "Cancel any time before the trial ends", "No set-up fee", "No VAT"]) {
    assert.ok(message.includes(part), part);
  }
  assert.ok(!/no card/i.test(message));
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(message));
});

test("with the switch off a trial is the no-card trial it always was", () => {
  for (const trialRequiresCard of [undefined, false]) {
    const built = planCheckout({ ...BASE, trial: true, trialRequiresCard });
    assert.equal(built.paymentMethodCollection, "if_required");
    assert.equal(built.subscriptionData?.missingPaymentMethod, "pause");
    assert.equal(built.metadata.card_trial, undefined);
    assert.equal(built.submitMessage, CHECKOUT_SUBMIT_MESSAGE);
  }
});

test("a paid plan is the same with the switch on or off", () => {
  const off = planCheckout({ ...BASE, trial: false });
  const on = planCheckout({ ...BASE, trial: false, trialRequiresCard: true });
  assert.deepEqual(on, off);
  assert.equal(on.paymentMethodCollection, undefined);
  assert.equal(on.subscriptionData?.trialPeriodDays, undefined);
  assert.equal(on.metadata.plan, "plan300");
});

test("the Stripe request carries the card and end behaviour of each kind of trial", async () => {
  const sent: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ id: "cs_test", url: "https://checkout.stripe.test/pay/cs_test" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const gateway = createLiveStripeGateway("sk_test_fake", fetchImpl);
  await gateway.createCheckoutSession(planCheckout({ ...BASE, trial: true, trialRequiresCard: true }));
  await gateway.createCheckoutSession(planCheckout({ ...BASE, trial: true }));
  await gateway.createCheckoutSession(planCheckout({ ...BASE, trial: false }));
  const [card, legacy, paid] = sent.map((body) => new URLSearchParams(body));
  assert.equal(card.get("payment_method_collection"), "always");
  assert.equal(card.get("subscription_data[trial_period_days]"), "7");
  assert.equal(card.get("subscription_data[trial_settings][end_behavior][missing_payment_method]"), "cancel");
  assert.equal(card.get("subscription_data[metadata][card_trial]"), "true");
  assert.equal(legacy.get("payment_method_collection"), "if_required");
  assert.equal(legacy.get("subscription_data[trial_settings][end_behavior][missing_payment_method]"), "pause");
  assert.equal(paid.get("payment_method_collection"), null);
  assert.equal(paid.get("subscription_data[trial_period_days]"), null);
  assert.equal(paid.get("automatic_tax[enabled]"), "false");
  for (const body of sent) assert.ok(!body.includes("sk_test_fake"));
});

test("the checkout route follows the switch and keeps trials to the Entry plan", { skip: databaseSkip }, async () => {
  const names = ["PUBLIC_BASE_URL", "WP_PRODUCT_URL", "STRIPE_PRICE_ENTRY", "STRIPE_PRICE_PLAN200", "STRIPE_PRICE_PLAN300", "TRIAL_ENABLED", "TRIAL_REQUIRES_CARD", "TRIAL_MINUTES"];
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.WP_PRODUCT_URL = "https://drivingschoolsolutions.co.uk/services/ai-voice-receptionist-for-driving-schools/";
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.STRIPE_PRICE_PLAN200 = "price_plan200";
  process.env.STRIPE_PRICE_PLAN300 = "price_plan300";
  delete process.env.TRIAL_ENABLED;
  delete process.env.TRIAL_MINUTES;
  resetCheckoutLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const checkouts: BuiltCheckout[] = [];
      const stripe: StripeGateway = {
        async createCheckoutSession(input) {
          checkouts.push(input);
          return { id: `cs_${checkouts.length}`, url: "https://checkout.stripe.test/pay/x" };
        },
        async retrieveCheckoutSession() {
          return undefined;
        },
        async retrieveSubscription() {
          return undefined;
        },
        async createPortalSession() {
          return { url: "https://billing.stripe.test/session" };
        },
        async cancelSubscription() {},
        async cancelAtPeriodEnd() {},
      };
      const app = createApp({ receptionist: { enabled: true, pool, encryptionKey: Buffer.alloc(32), stripe } });
      const server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      try {
        process.env.TRIAL_REQUIRES_CARD = "true";
        const on = await fetch(`${base}/amber/checkout?plan=plan200&trial=1`, { redirect: "manual" });
        assert.equal(on.status, 303);
        assert.equal(checkouts[0].paymentMethodCollection, "always");
        assert.equal(checkouts[0].subscriptionData?.missingPaymentMethod, "cancel");
        assert.deepEqual(checkouts[0].lineItems, [{ price: "price_entry", quantity: 1 }]);
        assert.equal(checkouts[0].metadata.plan, "entry");

        const paid = await fetch(`${base}/amber/checkout?plan=plan200`, { redirect: "manual" });
        assert.equal(paid.status, 303);
        assert.equal(checkouts[1].paymentMethodCollection, undefined);
        assert.deepEqual(checkouts[1].lineItems, [{ price: "price_plan200", quantity: 1 }]);

        process.env.TRIAL_REQUIRES_CARD = "false";
        const off = await fetch(`${base}/amber/checkout?plan=entry&trial=1`, { redirect: "manual" });
        assert.equal(off.status, 303);
        assert.equal(checkouts[2].paymentMethodCollection, "if_required");
        assert.equal(checkouts[2].subscriptionData?.missingPaymentMethod, "pause");

        process.env.TRIAL_ENABLED = "false";
        const closed = await fetch(`${base}/amber/checkout?plan=entry&trial=1`, { redirect: "manual" });
        assert.equal(closed.status, 400);
        assert.equal(checkouts.length, 3);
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
});

test("migration 013 adds the card trial columns without touching existing rows", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const columns = await pool.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
       where table_schema = current_schema()
         and ((table_name = 'clients' and column_name in ('trial_card_required','trial_started_at','trial_converted_at','trial_cancelled_at','trial_blocked_reason'))
           or (table_name = 'trial_history' and column_name = 'contact_mobile'))`,
    );
    assert.equal(columns.rowCount, 6);
    const flag = await pool.query<{ column_default: string; is_nullable: string }>(
      `select column_default, is_nullable from information_schema.columns
       where table_schema = current_schema() and table_name = 'clients' and column_name = 'trial_card_required'`,
    );
    assert.equal(flag.rows[0].is_nullable, "NO");
    assert.match(flag.rows[0].column_default, /false/);
    const forbidden = await pool.query(
      `select 1 from information_schema.columns
       where table_schema = current_schema() and table_name in ('clients','trial_history')
         and (column_name like '%card_number%' or column_name like '%last4%' or column_name like '%fingerprint%' or column_name like '%card_brand%')`,
    );
    assert.equal(forbidden.rowCount, 0);
  });
});
