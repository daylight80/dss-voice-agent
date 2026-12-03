/** The parts of Stripe used here, so tests need no network. */

import Stripe from "stripe";

export type CheckoutSession = {
  id: string;
  url?: string | null;
  mode?: string | null;
  status?: string | null;
  payment_status?: string | null;
  customer?: unknown;
  subscription?: unknown;
  amount_total?: number | null;
  metadata?: Record<string, string> | null;
  customer_details?: { email?: string | null; name?: string | null } | null;
  consent?: { terms_of_service?: string | null } | null;
};

export type Subscription = {
  id: string;
  customer?: unknown;
  cancel_at_period_end?: boolean;
  current_period_start?: number;
  current_period_end?: number;
  items?: { data: Array<{ price?: { id?: string }; current_period_start?: number; current_period_end?: number }> };
};

export type StripeEvent = { id: string; type: string; created: number; data: { object: unknown } };

export type StripeApi = {
  createCheckout: (params: Stripe.Checkout.SessionCreateParams) => Promise<CheckoutSession>;
  getCheckout: (id: string) => Promise<CheckoutSession>;
  getSubscription: (id: string) => Promise<Subscription>;
  cancelAtPeriodEnd: (id: string) => Promise<void>;
  /** Throws unless the signature matches the raw body. */
  readEvent: (rawBody: Buffer, signature: string) => StripeEvent;
};

export function stripeApi(secretKey: string, webhookSecret: string): StripeApi {
  const stripe = new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 2 });
  return {
    createCheckout: (params) => stripe.checkout.sessions.create(params),
    getCheckout: (id) => stripe.checkout.sessions.retrieve(id),
    getSubscription: async (id) => (await stripe.subscriptions.retrieve(id)) as unknown as Subscription,
    cancelAtPeriodEnd: async (id) => {
      await stripe.subscriptions.update(id, { cancel_at_period_end: true });
    },
    readEvent: (rawBody, signature) =>
      stripe.webhooks.constructEvent(rawBody, signature, webhookSecret) as unknown as StripeEvent,
  };
}
