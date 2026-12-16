-- Columns and the trial ledger used by Stripe webhooks.
-- A spending limit, when set, is a whole number of pounds from £0 to £100, stored as pence.
-- Null still means the school has not set a limit.

alter table clients
  add column payment_failed_at timestamptz,
  add column cancellation_reason text,
  add column cancellation_comment text,
  add column subscription_status text,
  add column trial_lapsed_at timestamptz,
  add column number_hold_until timestamptz,
  add column number_hold_reason text;

alter table clients
  add constraint clients_number_hold_reason_check
  check (number_hold_reason is null or number_hold_reason in ('trial', 'payment_failed', 'cancellation'));

alter table clients
  add constraint clients_spending_limit_pence_check
  check (
    spending_limit_pence is null
    or (
      spending_limit_pence >= 0
      and spending_limit_pence <= 10000
      and spending_limit_pence % 100 = 0
    )
  );

do $$
declare
  constraint_name text;
begin
  select con.conname into constraint_name
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace nsp on nsp.oid = rel.relnamespace
  where nsp.nspname = current_schema()
    and rel.relname = 'magic_links'
    and con.contype = 'c'
    and pg_get_constraintdef(con.oid) like '%purpose%';
  if constraint_name is not null then
    execute format('alter table magic_links drop constraint %I', constraint_name);
  end if;
end $$;

alter table magic_links
  add constraint magic_links_purpose_check
  check (purpose in ('onboarding', 'topup', 'admin', 'approval', 'billing'));

create table trial_history (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  school_key text,
  client_id uuid references clients (id),
  created_at timestamptz not null default now()
);

create unique index trial_history_email_idx on trial_history (email);
create unique index trial_history_school_key_idx on trial_history (school_key) where school_key is not null;

create index clients_contact_email_idx on clients (lower(contact_email));
