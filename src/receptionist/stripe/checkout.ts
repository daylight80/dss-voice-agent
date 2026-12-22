import { PLANS, type PlanKey } from "../plans.js";
import { receptionistConfig } from "../config.js";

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

/** Shown on the Stripe payment page. No VAT is added, and there is no set-up fee. */
export const CHECKOUT_SUBMIT_MESSAGE =
  "Monthly plan. Cancel any time; your plan runs to the end of the paid month. No refunds for part months. No set-up fee. No VAT is added.";

/**
 * Shown on the Stripe payment page for a card-backed free trial. The card is taken now and charged
 * when the trial ends, so the price and the way out are stated here, before the school agrees.
 */
export function cardTrialSubmitMessage(
  trialDays: number,
  trialMinutes: number,
  clockStart: "go_live" | "checkout" = "checkout",
): string {
  const price = `£${(PLANS.entry.pricePence / 100).toFixed(2)}`;
  const start = clockStart === "go_live" ? ", starting when your number goes live" : "";
  return `${trialDays} days free (up to ${trialMinutes} minutes)${start}, then ${price} a month charged to this card. Cancel any time before the trial ends and you pay nothing. No set-up fee. No VAT is added.`;
}

export type CheckoutLine =
  | { price: string; quantity: 1 }
  | { quantity: 1; priceData: { currency: "gbp"; unitAmount: number; productName: string } };

export type BuiltCheckout = {
  mode: "subscription" | "payment";
  lineItems: CheckoutLine[];
  locale: "en-GB";
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
  subscriptionData?: {
    metadata: Record<string, string>;
    trialPeriodDays?: number;
    /** "pause" is the no-card trial. "cancel" is the card-backed trial, which must never convert without a card. */
    missingPaymentMethod?: "pause" | "cancel";
  };
  /** "if_required" is the no-card trial, "always" the card-backed trial. Omitted on a paid plan. */
  paymentMethodCollection?: "if_required" | "always";
  billingAddressCollection: "auto";
  termsOfService: "required";
  submitMessage: string;
  allowPromotionCodes: boolean;
  automaticTax: false;
};

export function planCheckout(input: {
  plan: PlanKey;
  priceId: string;
  trial: boolean;
  trialDays: number;
  /** Collect the card at Checkout and charge it when the trial ends. Only meaningful with `trial`. */
  trialRequiresCard?: boolean;
  trialMinutes?: number;
  trialClockStart?: "go_live" | "checkout";
  successUrl: string;
  cancelUrl: string;
  allowPromotionCodes: boolean;
}): BuiltCheckout {
  const plan: PlanKey = input.trial ? "entry" : input.plan;
  const cardTrial = input.trial && input.trialRequiresCard === true;
  const metadata: Record<string, string> = { plan };
  if (input.trial) metadata.trial = "true";
  if (cardTrial) metadata.card_trial = "true";
  return {
    mode: "subscription",
    lineItems: [{ price: input.priceId, quantity: 1 }],
    locale: "en-GB",
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    metadata,
    subscriptionData: input.trial
      ? {
          metadata,
          trialPeriodDays: input.trialDays,
          missingPaymentMethod: cardTrial ? ("cancel" as const) : ("pause" as const),
        }
      : { metadata },
    ...(input.trial
      ? { paymentMethodCollection: cardTrial ? ("always" as const) : ("if_required" as const) }
      : {}),
    billingAddressCollection: "auto",
    termsOfService: "required",
    submitMessage: cardTrial ? cardTrialSubmitMessage(input.trialDays, input.trialMinutes ?? 30, input.trialClockStart) : CHECKOUT_SUBMIT_MESSAGE,
    allowPromotionCodes: input.allowPromotionCodes,
    automaticTax: false,
  };
}

export function topupCheckout(input: {
  clientId: string;
  minutes: 50 | 100;
  unitAmount: number;
  successUrl: string;
  cancelUrl: string;
}): BuiltCheckout {
  return {
    mode: "payment",
    lineItems: [
      {
        quantity: 1,
        priceData: {
          currency: "gbp",
          unitAmount: input.unitAmount,
          productName: `AI Call Assist top-up, ${input.minutes} minutes`,
        },
      },
    ],
    locale: "en-GB",
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    metadata: { client_id: input.clientId, kind: "topup", minutes: String(input.minutes) },
    billingAddressCollection: "auto",
    termsOfService: "required",
    submitMessage: "One-off top-up. No VAT is added.",
    allowPromotionCodes: false,
    automaticTax: false,
  };
}
