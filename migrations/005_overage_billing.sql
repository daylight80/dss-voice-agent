-- Marks which finished periods have had their extra minutes sent to Stripe.
alter table usage_periods
  add column overage_billed_at timestamptz,
  add column overage_invoice_item_id text;
