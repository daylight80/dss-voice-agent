/** The public billing routes: buy a plan, come back from Stripe, buy minutes. */

import express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import { signTopupToken, verifyTopupToken } from "../approval/tokens.js";
import type { SendEmail } from "../calls/usage.js";
import type { BillingConfig } from "../config.js";
import type { Pool } from "../db/pool.js";
import { startSession } from "../onboarding/session.js";
import { isPlanKey, PACK_SIZES, type PackSize, type PlanKey } from "../plans.js";
import { pounds } from "../script/render.js";
import { sendPage } from "../web/html.js";
import type { CheckoutSession, StripeApi } from "./api.js";
import { createStripeWebhook } from "./webhook.js";

export type BillingDeps = {
  pool: Pool;
  stripe: StripeApi;
  sendEmail: SendEmail;
  billing: BillingConfig;
  now: () => Date;
  /** Test hook for the short wait on the welcome page. */
  pause?: () => Promise<void>;
};

const CHECKOUT_TERMS =
  "Monthly plan. Cancel with 30 days' notice; your plan ends on your next monthly payment date. No set-up fee. No VAT is added.";

/** Top-up lines for a warning email. Nothing until the prices are confirmed. */
export function topupOffer(billing: BillingConfig, clientId: string, plan: PlanKey, now: Date): string | undefined {
  if (!billing.topupPricesConfirmed) return undefined;
  const token = signTopupToken(clientId, new Date(now.getTime() + 14 * 86_400_000), billing.signingSecret);
  return [
    "Buy more minutes:",
    ...PACK_SIZES.map(
      (pack) =>
        `${pack} minutes for ${pounds(billing.topupPrices[plan][pack])}: ${billing.publicBaseUrl}/amber/topup?t=${token}&pack=${pack}`,
    ),
  ].join("\n");
}

export function createBillingRouter(deps: BillingDeps): express.Router {
  const { billing } = deps;
  const router = express.Router();
  const limiter = createRateLimiter([
    { windowMs: 60_000, max: 10 },
    { windowMs: 3_600_000, max: 60 },
  ]);
  const pause = deps.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 1000)));
  const cancelUrl = `${billing.productUrl}#pricing`;

  /** Rate limit, then turn any failure into a plain page. */
  const page =
    (run: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
    (req, res) => {
      const decision = limiter.allow(req.ip ?? "unknown");
      if (!decision.ok) {
        res.set("Retry-After", String(decision.retryAfterSeconds));
        sendPage(res, 429, "Please wait", "Too many requests. Try again in a few minutes.");
        return;
      }
      run(req, res).catch((err: unknown) => {
        console.error("[billing] page failed", (err as Error).message);
        if (!res.headersSent) sendPage(res, 502, "Something went wrong", "Please try again in a few minutes.");
      });
    };

  const toStripe = (res: express.Response, session: CheckoutSession) => {
    if (!session.url) throw new Error("Stripe returned no checkout address");
    res.redirect(303, session.url);
  };

  // Nothing is written here: anyone can request this address.
  router.get(
    "/amber/checkout",
    page(async (req, res) => {
      const plan = req.query.plan;
      if (!isPlanKey(plan)) {
        sendPage(res, 400, "Unknown plan", "Please go back and choose a plan.");
        return;
      }
      toStripe(
        res,
        await deps.stripe.createCheckout({
          mode: "subscription",
          line_items: [{ price: billing.prices[plan], quantity: 1 }],
          locale: "en-GB",
          success_url: `${billing.publicBaseUrl}/amber/welcome?cs={CHECKOUT_SESSION_ID}`,
          cancel_url: cancelUrl,
          metadata: { app: "amber", plan },
          subscription_data: { metadata: { app: "amber", plan } },
          billing_address_collection: "auto",
          consent_collection: { terms_of_service: "required" },
          custom_text: { submit: { message: CHECKOUT_TERMS } },
          allow_promotion_codes: billing.allowPromoCodes,
          automatic_tax: { enabled: false },
        }),
      );
    }),
  );

  router.get(
    "/amber/welcome",
    page(async (req, res) => {
      const id = String(req.query.cs ?? "");
      const session = /^cs_(test|live)_[A-Za-z0-9]{1,200}$/.test(id) ? await deps.stripe.getCheckout(id) : undefined;
      const paid =
        session?.status === "complete" &&
        (session.payment_status === "paid" || session.payment_status === "no_payment_required") &&
        session.metadata?.app === "amber";
      if (!paid) {
        sendPage(res, 400, "We could not confirm that payment", "If you have paid, check your email for your set-up link.");
        return;
      }
      for (let attempt = 0; attempt < 10; attempt++) {
        const found = await deps.pool.query<{ id: string; status: string }>(
          "select id, status from clients where stripe_customer_id = $1",
          [session.customer],
        );
        const client = found.rows[0];
        if (!client) {
          await pause();
          continue;
        }
        // Only while there are details to give: an old copy of this address must not sign anyone in later.
        if (client.status !== "onboarding") break;
        await startSession(res, deps.pool, client.id, billing.sessionSecret, deps.now());
        res.redirect(302, "/amber/onboarding");
        return;
      }
      sendPage(res, 200, "Thank you", "Check your email for your set-up link.");
    }),
  );

  router.get(
    "/amber/topup",
    page(async (req, res) => {
      if (!billing.topupPricesConfirmed) {
        sendPage(res, 200, "Top-ups are not available yet", "Please email us if you need more minutes.");
        return;
      }
      const pack = Number(req.query.pack) as PackSize;
      const clientId = verifyTopupToken(String(req.query.t ?? ""), billing.signingSecret, deps.now());
      if (!clientId || !PACK_SIZES.includes(pack)) {
        sendPage(res, 400, "That link does not work", "It may have expired. Please email us.");
        return;
      }
      const result = await deps.pool.query<{ plan: PlanKey; stripe_customer_id: string | null }>(
        "select plan, stripe_customer_id from clients where id = $1 and status in ('active', 'cancelling')",
        [clientId],
      );
      const client = result.rows[0];
      if (!client) {
        sendPage(res, 400, "Top-ups are not available", "Your account cannot buy minutes at the moment. Please email us.");
        return;
      }
      toStripe(
        res,
        await deps.stripe.createCheckout({
          mode: "payment",
          customer: client.stripe_customer_id ?? undefined,
          line_items: [
            {
              price_data: {
                currency: "gbp",
                unit_amount: billing.topupPrices[client.plan][pack],
                product_data: { name: `Amber top-up, ${pack} minutes` },
              },
              quantity: 1,
            },
          ],
          locale: "en-GB",
          success_url: `${billing.publicBaseUrl}/amber/topup/done`,
          cancel_url: cancelUrl,
          metadata: { app: "amber", kind: "topup", client_id: clientId, minutes: String(pack) },
          automatic_tax: { enabled: false },
        }),
      );
    }),
  );

  router.get("/amber/topup/done", (_req, res) => {
    sendPage(res, 200, "Thank you", "Your extra minutes will be added shortly. We will email you.");
  });

  router.post("/amber/stripe/webhook", createStripeWebhook(deps));
  return router;
}
