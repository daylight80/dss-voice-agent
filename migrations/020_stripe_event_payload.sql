-- Keep the Stripe payload so an invoice or subscription event that arrives
-- before checkout.session.completed can be applied once the client exists.
alter table stripe_events
  add column if not exists payload jsonb;
