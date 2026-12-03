-- Version one schema for the receptionist module (spec section 6.1).
-- All timestamps are timestamptz, all money is integer pence, all phone numbers are E.164.

create extension if not exists pgcrypto;

create type client_status as enum (
  'onboarding',            -- paid, details not yet submitted
  'details_submitted',
  'provisioning',
  'provisioning_blocked',  -- needs Grant (for example bundle not approved)
  'testing',
  'awaiting_approval',
  'active',
  'paused',                -- by Grant, or cap policy, or payment failed beyond grace
  'payment_failed',
  'cancelling',            -- cancel at period end requested
  'rejected',
  'closed'
);

create type plan_key as enum ('entry', 'plan200', 'plan300');

create table clients (
  id                       uuid primary key default gen_random_uuid(),
  status                   client_status not null default 'onboarding',
  plan                     plan_key not null,
  school_name              text,
  contact_name             text,
  contact_email            text not null,
  assistant_name           text,
  voice                    text not null default 'eve',
  transfer_number          text,
  notify_emails            text[] not null default '{}',
  facts                    jsonb not null default '{}'::jsonb,
  dualcontrol_form_key_enc text,
  copy_dss                 boolean not null default false,
  retention_days           integer not null default 30,
  stripe_customer_id       text unique,
  stripe_subscription_id   text unique,
  terms_accepted_at        timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  approved_at              timestamptz,
  approved_by              text
);

create table client_numbers (
  id                     uuid primary key default gen_random_uuid(),
  client_id              uuid not null references clients(id),
  e164                   text not null unique,
  number_type            text not null default 'mobile',
  twilio_number_sid      text not null,
  twilio_bundle_sid      text not null,
  twilio_address_sid     text,
  twilio_trunk_sid       text,
  xai_phone_id           text,
  xai_webhook_secret_enc text,
  status                 text not null default 'purchased',  -- purchased, compliant, attached, registered, active, released
  created_at             timestamptz not null default now(),
  release_after          timestamptz,
  released_at            timestamptz
);

create table script_versions (
  id             uuid primary key default gen_random_uuid(),
  client_id      uuid not null references clients(id),
  version        integer not null,
  greeting       text not null,
  instructions   text not null,
  keyterms       text[] not null default '{}',
  facts_snapshot jsonb not null,
  created_at     timestamptz not null default now(),
  approved_at    timestamptz,
  unique (client_id, version)
);

create table calls (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid not null references clients(id),
  xai_call_id      text not null unique,
  from_e164        text,
  to_e164          text,
  is_test          boolean not null default false,
  started_at       timestamptz not null,
  ended_at         timestamptz,
  duration_seconds integer,
  billable_minutes integer not null default 0,
  outcome          text,
  summary          text,
  transcript       jsonb,
  purge_after      timestamptz not null,
  created_at       timestamptz not null default now()
);
create index on calls (client_id, started_at desc);

create table leads (
  id                 uuid primary key default gen_random_uuid(),
  client_id          uuid not null references clients(id),
  call_id            uuid references calls(id),
  type               text not null check (type in ('lead','callback','message')),
  is_test            boolean not null default false,
  name               text,
  phone              text,
  email              text,
  details            jsonb not null default '{}'::jsonb,
  emailed_at         timestamptz,
  dualcontrol_status text not null default 'skipped',  -- skipped, sent, failed
  purge_after        timestamptz not null,
  created_at         timestamptz not null default now()
);
create index on leads (client_id, created_at desc);

create table usage_periods (
  id                uuid primary key default gen_random_uuid(),
  client_id         uuid not null references clients(id),
  period_start      timestamptz not null,
  period_end        timestamptz not null,
  allowance_minutes integer not null,
  used_minutes      integer not null default 0,
  alert_80_sent_at  timestamptz,
  alert_cap_sent_at timestamptz,
  unique (client_id, period_start)
);

create table topups (
  id                         uuid primary key default gen_random_uuid(),
  client_id                  uuid not null references clients(id),
  minutes                    integer not null check (minutes in (50, 100)),
  price_pence                integer not null,
  stripe_checkout_session_id text not null unique,
  minutes_remaining          integer not null,
  purchased_at               timestamptz not null default now(),
  expires_at                 timestamptz  -- null when TOPUP_ROLLOVER is true
);

create table caller_memory (
  client_id    uuid not null references clients(id),
  caller_e164  text not null,
  name         text not null,
  last_call_at timestamptz not null,
  primary key (client_id, caller_e164)
);

create table provisioning_steps (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid not null references clients(id),
  step        text not null,
  status      text not null check (status in ('pending','running','done','failed','skipped')),
  external_id text,
  error       text,
  attempts    integer not null default 0,
  updated_at  timestamptz not null default now(),
  unique (client_id, step)
);

create table approvals (
  id             uuid primary key default gen_random_uuid(),
  client_id      uuid not null references clients(id),
  script_version integer not null,
  test_call_id   uuid references calls(id),
  requested_at   timestamptz not null default now(),
  decision       text check (decision in ('approved','rejected','changes_requested')),
  decided_at     timestamptz,
  decided_by     text,
  notes          text
);

create table magic_links (
  id         uuid primary key default gen_random_uuid(),
  client_id  uuid references clients(id),
  purpose    text not null check (purpose in ('onboarding','topup','admin','approval')),
  token_hash text not null unique,  -- sha-256 of the token, never the token
  expires_at timestamptz not null,
  used_at    timestamptz
);

create table sessions (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid references clients(id),
  role        text not null check (role in ('client','admin')),
  csrf_secret text not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);

create table stripe_events (
  event_id     text primary key,
  type         text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

create table audit_log (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  actor     text not null,  -- 'system', 'grant', 'adi:<client id>'
  action    text not null,
  client_id uuid,
  meta      jsonb not null default '{}'::jsonb  -- never secrets, never transcripts
);
