import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import type { BuiltCheckout } from "../../src/receptionist/stripe/checkout.js";
import { CHECKOUT_SUBMIT_MESSAGE } from "../../src/receptionist/stripe/checkout.js";
import type { StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { resetCheckoutLimitsForTests } from "../../src/receptionist/stripe/http.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

test("checkout redirects to a subscription session and does not write a row", { skip: databaseSkip }, async () => {
  const saved = saveEnv([
    "PUBLIC_BASE_URL",
    "WP_PRODUCT_URL",
    "STRIPE_PRICE_ENTRY",
    "STRIPE_PRICE_PLAN200",
    "STRIPE_PRICE_PLAN300",
    "STRIPE_ALLOW_PROMO_CODES",
    "TRIAL_ENABLED",
    "TRIAL_DAYS",
  ]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.WP_PRODUCT_URL = "https://drivingschoolsolutions.co.uk/services/ai-voice-receptionist-for-driving-schools/";
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  process.env.STRIPE_PRICE_PLAN200 = "price_plan200";
  process.env.STRIPE_PRICE_PLAN300 = "price_plan300";
  delete process.env.STRIPE_ALLOW_PROMO_CODES;
  delete process.env.TRIAL_ENABLED;
  delete process.env.TRIAL_DAYS;
  resetCheckoutLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe);
      try {
        const response = await fetch(`${base}/amber/checkout?plan=entry`, { redirect: "manual" });
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "https://checkout.stripe.test/pay/cs_entry");
        const session = stripe.checkouts[0];
        assert.ok(session);
        assert.equal(session.mode, "subscription");
        assert.equal(session.locale, "en-GB");
        assert.equal(session.automaticTax, false);
        assert.equal(session.allowPromotionCodes, false);
        assert.equal(session.termsOfService, "required");
        assert.equal(session.submitMessage, CHECKOUT_SUBMIT_MESSAGE);
        assert.equal(session.paymentMethodCollection, undefined);
        assert.deepEqual(session.lineItems, [{ price: "price_entry", quantity: 1 }]);
        assert.equal(session.successUrl, "https://amber.example.test/amber/welcome?cs={CHECKOUT_SESSION_ID}");
        assert.equal(
          session.cancelUrl,
          "https://drivingschoolsolutions.co.uk/services/ai-voice-receptionist-for-driving-schools/#pricing",
        );
        assert.equal(session.metadata.plan, "entry");
        assert.equal(session.subscriptionData?.trialPeriodDays, undefined);
        const clients = await pool.query("select count(*)::int as n from clients");
        assert.equal(clients.rows[0].n, 0);

        const unknown = await fetch(`${base}/amber/checkout?plan=franchise`, { redirect: "manual" });
        assert.equal(unknown.status, 400);
        assert.equal(stripe.checkouts.length, 1);
        const unknownBody = await unknown.text();
        assert.equal(unknownBody.includes("franchise"), false);

        const trial = await fetch(`${base}/amber/checkout?plan=plan200&trial=1`, { redirect: "manual" });
        assert.equal(trial.status, 303);
        const trialSession = stripe.checkouts[1];
        assert.equal(trialSession.paymentMethodCollection, "if_required");
        assert.equal(trialSession.subscriptionData?.trialPeriodDays, 7);
        assert.equal(trialSession.subscriptionData?.missingPaymentMethod, "pause");
        assert.deepEqual(trialSession.lineItems, [{ price: "price_entry", quantity: 1 }]);
        assert.equal(trialSession.metadata.plan, "entry");
        assert.equal(trialSession.metadata.trial, "true");
        assert.equal(trialSession.submitMessage.toLowerCase().includes("set-up fee"), true);
        assert.equal(trialSession.lineItems.length, 1);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetCheckoutLimitsForTests();
  }
});

test("checkout is rate limited and stays closed while the module is off", async () => {
  resetCheckoutLimitsForTests();
  const saved = saveEnv(["PUBLIC_BASE_URL", "WP_PRODUCT_URL", "STRIPE_PRICE_ENTRY"]);
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  process.env.WP_PRODUCT_URL = "https://example.test/pricing";
  process.env.STRIPE_PRICE_ENTRY = "price_entry";
  try {
    const closed = createApp();
    const closedServer = closed.listen(0, "127.0.0.1");
    await once(closedServer, "listening");
    const closedPort = portOf(closedServer);
    const missing = await fetch(`http://127.0.0.1:${closedPort}/amber/checkout?plan=entry`);
    assert.equal(missing.status, 404);
    await closeServer(closedServer);

    if (databaseSkip) return;
    await withSchema(async (pool) => {
      const stripe = fakeStripe();
      const { base, close } = await listen(pool, stripe);
      try {
        let limited = 0;
        for (let i = 0; i < 31; i += 1) {
          const response = await fetch(`${base}/amber/checkout?plan=entry`, { redirect: "manual" });
          if (response.status === 429) limited += 1;
        }
        assert.equal(limited > 0, true);
        assert.equal(stripe.checkouts.length, 30);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetCheckoutLimitsForTests();
  }
});

function fakeStripe(): StripeGateway & { checkouts: BuiltCheckout[] } {
  const checkouts: BuiltCheckout[] = [];
  return {
    checkouts,
    async createCheckoutSession(input) {
      checkouts.push(input);
      return { id: `cs_${checkouts.length}`, url: `https://checkout.stripe.test/pay/cs_${input.metadata.plan ?? "topup"}` };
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
}

async function listen(pool: import("pg").Pool, stripe: StripeGateway) {
  const app = createApp({
    receptionist: { enabled: true, pool, encryptionKey: Buffer.alloc(32), stripe },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    base: `http://127.0.0.1:${portOf(server)}`,
    close: () => closeServer(server),
  };
}

function portOf(server: import("node:net").Server): number {
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

function once(server: import("node:net").Server, event: "listening"): Promise<void> {
  return new Promise((resolve) => server.once(event, () => resolve()));
}

function closeServer(server: import("node:net").Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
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
