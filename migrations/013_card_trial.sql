-- Card-backed free trial: the card is taken at Checkout and charged when the trial ends.
-- Additive only. No card number, brand, last four digits or fingerprint is stored.
alter table clients
  add column if not exists trial_card_required boolean not null default false,
  add column if not exists trial_started_at timestamptz,
  add column if not exists trial_converted_at timestamptz,
  add column if not exists trial_cancelled_at timestamptz,
  add column if not exists trial_blocked_reason text;

alter table trial_history
  add column if not exists contact_mobile text;

create unique index if not exists trial_history_mobile_idx
  on trial_history (contact_mobile) where contact_mobile is not null;
