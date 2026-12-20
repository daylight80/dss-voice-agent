-- The owner's mobile is collected during onboarding, after Stripe Checkout.
-- Checkout itself stays email-only. Existing schools keep a null value until
-- they submit set-up details.
alter table clients add column contact_mobile text;
