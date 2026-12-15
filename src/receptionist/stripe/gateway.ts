import Stripe from "stripe";
import type { BuiltCheckout } from "./checkout.js";

/**
 * The only Stripe calls Amber makes. Overage is not one of them: it stays on
 * the ledger. Tests pass a fake. Nothing in this file runs at import time.
 */
export type RetrievedCheckout = {
  id: string;
  status: string | null;
  paymentStatus: string | null;
  mode: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  metadata: Record<string, string>;
  email: string | null;
  name: string | null;
  postcode: string | null;
  termsAccepted: boolean;
  amountTotal: number | null;
  currency: string | null;
};

export type SubscriptionSnapshot = {
  id: string;
  customerId: string;
  status: string;
  priceId: string;
  cancelAtPeriodEnd: boolean;
  trialEnd: Date | null;
  feedback: string | null;
  comment: string | null;
  metadata: Record<string, string>;
};

export type StripeGateway = {
  createCheckoutSession(input: BuiltCheckout): Promise<{ id: string; url: string }>;
  retrieveCheckoutSession(id: string): Promise<RetrievedCheckout | undefined>;
  retrieveSubscription(id: string): Promise<SubscriptionSnapshot | undefined>;
  createPortalSession(input: { customerId: string; returnUrl: string; configurationId?: string }): Promise<{ url: string }>;
  cancelSubscription(id: string): Promise<void>;
  cancelAtPeriodEnd(id: string): Promise<void>;
};

export function createLiveStripeGateway(secretKey: string): StripeGateway {
  const stripe = new Stripe(secretKey);
  return {
    async createCheckoutSession(input) {
      const session = await stripe.checkout.sessions.create({
        mode: input.mode,
        line_items: input.lineItems.map(toStripeLine),
        locale: "en-GB",
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        metadata: input.metadata,
        billing_address_collection: "auto",
        consent_collection: { terms_of_service: "required" },
        custom_text: { submit: { message: input.submitMessage } },
        allow_promotion_codes: input.allowPromotionCodes,
        automatic_tax: { enabled: false },
        ...(input.paymentMethodCollection
          ? { payment_method_collection: input.paymentMethodCollection }
          : {}),
        ...(input.subscriptionData
          ? {
              subscription_data: {
                metadata: input.subscriptionData.metadata,
                ...(input.subscriptionData.trialPeriodDays
                  ? {
                      trial_period_days: input.subscriptionData.trialPeriodDays,
                      trial_settings: {
                        end_behavior: { missing_payment_method: "pause" as const },
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
      if (!session.url) throw new Error("Stripe did not return a checkout URL");
      return { id: session.id, url: session.url };
    },
    async retrieveCheckoutSession(id) {
      const session = await stripe.checkout.sessions.retrieve(id);
      return checkoutFromStripe(session);
    },
    async retrieveSubscription(id) {
      const subscription = await stripe.subscriptions.retrieve(id);
      return subscriptionFromStripe(subscription);
    },
    async createPortalSession(input) {
      const session = await stripe.billingPortal.sessions.create({
        customer: input.customerId,
        return_url: input.returnUrl,
        ...(input.configurationId ? { configuration: input.configurationId } : {}),
      });
      return { url: session.url };
    },
    async cancelSubscription(id) {
      await stripe.subscriptions.cancel(id);
    },
    async cancelAtPeriodEnd(id) {
      await stripe.subscriptions.update(id, { cancel_at_period_end: true });
    },
  };
}

function toStripeLine(line: BuiltCheckout["lineItems"][number]): Stripe.Checkout.SessionCreateParams.LineItem {
  if ("price" in line) return { price: line.price, quantity: 1 };
  return {
    quantity: 1,
    price_data: {
      currency: "gbp",
      unit_amount: line.priceData.unitAmount,
      product_data: { name: line.priceData.productName },
    },
  };
}

export function checkoutFromStripe(session: Stripe.Checkout.Session): RetrievedCheckout {
  const details = session.customer_details;
  return {
    id: session.id,
    status: session.status,
    paymentStatus: session.payment_status,
    mode: session.mode,
    customerId: idOf(session.customer),
    subscriptionId: idOf(session.subscription),
    metadata: session.metadata ?? {},
    email: details?.email ?? null,
    name: details?.name ?? null,
    postcode: details?.address?.postal_code ?? null,
    termsAccepted: session.consent?.terms_of_service === "accepted",
    amountTotal: session.amount_total,
    currency: session.currency,
  };
}

export function subscriptionFromStripe(subscription: Stripe.Subscription): SubscriptionSnapshot {
  const item = subscription.items?.data?.[0];
  const priceId = item?.price?.id ?? "";
  const details = subscription.cancellation_details;
  return {
    id: subscription.id,
    customerId: idOf(subscription.customer) ?? "",
    status: subscription.status,
    priceId,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    trialEnd: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
    feedback: details?.feedback ?? null,
    comment: details?.comment ?? null,
    metadata: subscription.metadata ?? {},
  };
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
  return null;
}
