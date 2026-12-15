import type express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import { receptionistConfig } from "../config.js";
import { isPlanKey, planByKey, type PlanKey } from "../plans.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { sendParagraphs } from "../web/html.js";
import { planCheckout } from "./checkout.js";

let checkoutLimiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);
let trialLimiter = createRateLimiter([{ windowMs: 60 * 60_000, max: 5 }]);

export function resetCheckoutLimitsForTests(): void {
  checkoutLimiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);
  trialLimiter = createRateLimiter([{ windowMs: 60 * 60_000, max: 5 }]);
}

/**
 * GET /amber/checkout?plan=entry|plan200|plan300
 * An anonymous visit creates a Checkout Session and nothing in the database.
 * trial=1 starts the 7-day Entry trial and does not ask for a card.
 */
export async function handleCheckout(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const planRaw = String(req.query.plan ?? "");
  if (!isPlanKey(planRaw)) {
    sendParagraphs(res, 400, "That plan is not available", ["Choose Entry, 200 Minutes or 300 Minutes."]);
    return;
  }
  const trial = req.query.trial === "1";
  if (trial && !receptionistConfig.trialEnabled) {
    sendParagraphs(res, 400, "A free trial is not available", ["You can still take a paid plan."]);
    return;
  }

  const visitor = req.ip || "unknown";
  const decision = (trial ? trialLimiter : checkoutLimiter).allow(`checkout:${visitor}`);
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    sendParagraphs(res, 429, "Please wait a moment", ["Too many checkout attempts. Try again shortly."]);
    return;
  }

  const plan: PlanKey = trial ? "entry" : planRaw;
  const priceId = priceIdFor(plan);
  const base = receptionistConfig.publicBaseUrl;
  const cancelUrl = cancelTarget();
  if (!runtime.stripe || !priceId || !base || !cancelUrl) {
    sendParagraphs(res, 503, "Checkout is not available yet", ["Please try again later, or reply to your Amber email."]);
    return;
  }

  const built = planCheckout({
    plan,
    priceId,
    trial,
    trialDays: receptionistConfig.trialDays,
    successUrl: `${base}/amber/welcome?cs={CHECKOUT_SESSION_ID}`,
    cancelUrl,
    allowPromotionCodes: receptionistConfig.stripeAllowPromoCodes,
  });
  try {
    const session = await runtime.stripe.createCheckoutSession(built);
    res.redirect(303, session.url);
  } catch (err) {
    console.error("[stripe] checkout session failed", err instanceof Error ? err.message : "error");
    sendParagraphs(res, 502, "Checkout is not available yet", ["Please try again later."]);
  }
}

export function priceIdFor(plan: PlanKey): string {
  if (plan === "entry") return receptionistConfig.stripePriceEntry;
  if (plan === "plan200") return receptionistConfig.stripePricePlan200;
  return receptionistConfig.stripePricePlan300;
}

export function planForPriceId(priceId: string): PlanKey | undefined {
  if (!priceId) return undefined;
  if (priceId === receptionistConfig.stripePriceEntry) return "entry";
  if (priceId === receptionistConfig.stripePricePlan200) return "plan200";
  if (priceId === receptionistConfig.stripePricePlan300) return "plan300";
  return undefined;
}

export function monthlyLabel(plan: PlanKey): string {
  const found = planByKey(plan);
  return found ? `${found.label}` : plan;
}

function cancelTarget(): string {
  const product = receptionistConfig.wpProductUrl;
  if (!product) return "";
  return product.includes("#") ? product : `${product}#pricing`;
}
