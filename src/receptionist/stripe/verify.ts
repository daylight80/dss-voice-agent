import Stripe from "stripe";

/** Local signature check. This does not call Stripe. */
export function constructStripeEvent(rawBody: Buffer, header: string | undefined, secret: string): Stripe.Event {
  if (!header) throw new Error("missing signature");
  return Stripe.webhooks.constructEvent(rawBody, header, secret);
}
