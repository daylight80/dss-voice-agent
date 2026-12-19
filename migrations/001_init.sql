-- Amber per-school schema. The companion app shares this database.
-- The school id is client_id on every school-data table (the companion app's
-- tenant id). Money is integer pence. Phone numbers are E.164. Timestamps are
-- timestamptz. No destructive changes in version one.
--
-- number_pool is created before client_numbers so the pool foreign key can be
-- declared inline. The columns are the ones in the build spec.

create extension if not exists pgcrypto with schema public;

create type client_status as enum (
  'onboarding',
  'details_submitted',
  'provisioning',
  'provisioning_blocked',
  'testing',
  'awaiting_approval',
  'active',
  'paused',
  'payment_failed',
  'cancelling',
  'rejected',
  'closed'
);

create type plan_key as enum ('entry', 'plan200', 'plan300');

create table clients (
  id                         uuid primary key default gen_random_uuid(),
  status                     client_status not null default 'onboarding',
  plan                       plan_key not null,
  school_name                text,
  contact_name               text,
  contact_email              text not null,
  assistant_name             text,
  voice                      text not null default 'eve',
  transfer_number            text,
  notify_emails              text[] not null default '{}',
  facts                      jsonb not null default '{}'::jsonb,
  dualcontrol_form_key_enc   text,
  dualcontrol_linked         boolean not null default false,
  website_url                text,
  gbp_url                    text,
  no_website                 boolean not null default false,
  trial_ends_at              timestamptz,
  spending_limit_pence       integer,
  copy_dss                   boolean not null default false,
  retention_days             integer not null default 30,
  stripe_customer_id         text unique,
  stripe_subscription_id     text unique,
  terms_accepted_at          timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  approved_at                timestamptz,
  approved_by                text
);

-- A released number stays with DSS and is reused. It is not returned to Twilio
-- unless Grant retires it.
create table number_pool (
  id                  uuid primary key default gen_random_uuid(),
  e164                text not null unique,
  number_type         text not null default 'local',
  twilio_number_sid   text not null,
  twilio_bundle_sid   text not null,
  twilio_trunk_sid    text,
  xai_phone_id        text,
  state               text not null check (state in ('available', 'assigned', 'held', 'quarantine', 'retired')),
  held_until          timestamptz,
  last_client_id      uuid references clients (id),
  pooled_at           timestamptz,
  created_at          timestamptz not null default now()
);

create table client_numbers (
  id                      uuid primary key default gen_random_uuid(),
  client_id               uuid not null references clients (id),
  e164                    text not null unique,
  number_type             text not null default 'local',
  twilio_number_sid       text not null,
  twilio_bundle_sid       text not null,
  twilio_address_sid      text,
  twilio_trunk_sid        text,
  xai_phone_id            text,
  xai_webhook_secret_enc  text,
  status                  text not null default 'purchased',
  created_at              timestamptz not null default now(),
  release_after           timestamptz,
  released_at             timestamptz,
  from_pool               boolean not null default false,
  pool_id                 uuid references number_pool (id)
);

create index client_numbers_client_idx on client_numbers (client_id);

create table script_versions (
  id              uuid primary key default gen_random_uuid(),
  client_id       uuid not null references clients (id),
  version         integer not null,
  greeting        text not null,
  instructions    text not null,
  keyterms        text[] not null default '{}',
  facts_snapshot  jsonb not null,
  created_at      timestamptz not null default now(),
  approved_at     timestamptz,
  unique (client_id, version)
);

create table calls (
  id                uuid primary key default gen_random_uuid(),
  client_id         uuid not null references clients (id),
  xai_call_id       text not null unique,
  from_e164         text,
  to_e164           text,
  is_test           boolean not null default false,
  started_at        timestamptz not null,
  ended_at          timestamptz,
  duration_seconds  integer,
  billable_minutes  integer not null default 0,
  outcome           text,
  summary           text,
  transcript        jsonb,
  purge_after       timestamptz not null,
  created_at        timestamptz not null default now()
);

create index calls_client_started_idx on calls (client_id, started_at desc);

create table leads (
  id                  uuid primary key default gen_random_uuid(),
  client_id           uuid not null references clients (id),
  call_id             uuid references calls (id),
  type                text not null check (type in ('lead', 'callback', 'message')),
  is_test             boolean not null default false,
  name                text,
  phone               text,
  email               text,
  details             jsonb not null default '{}'::jsonb,
  emailed_at          timestamptz,
  dualcontrol_status  text not null default 'skipped',
  purge_after         timestamptz not null,
  created_at          timestamptz not null default now()
);

create index leads_client_created_idx on leads (client_id, created_at desc);

create table usage_periods (
  id                    uuid primary key default gen_random_uuid(),
  client_id             uuid not null references clients (id),
  period_start          timestamptz not null,
  period_end            timestamptz not null,
  allowance_minutes     integer not null,
  used_minutes          integer not null default 0,
  alert_80_sent_at      timestamptz,
  alert_cap_sent_at     timestamptz,
  overage_minutes       integer not null default 0,
  overage_pence         integer not null default 0,
  spending_limit_hit_at timestamptz,
  unique (client_id, period_start)
);

create table topups (
  id                          uuid primary key default gen_random_uuid(),
  client_id                   uuid not null references clients (id),
  minutes                     integer not null check (minutes in (50, 100)),
  price_pence                 integer not null,
  stripe_checkout_session_id  text not null unique,
  minutes_remaining           integer not null,
  purchased_at                timestamptz not null default now(),
  expires_at                  timestamptz not null
);

create table caller_memory (
  client_id     uuid not null references clients (id),
  caller_e164   text not null,
  name          text not null,
  last_call_at  timestamptz not null,
  primary key (client_id, caller_e164)
);

create table provisioning_steps (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid not null references clients (id),
  step        text not null,
  status      text not null check (status in ('pending', 'running', 'done', 'failed', 'skipped')),
  external_id text,
  error       text,
  attempts    integer not null default 0,
  updated_at  timestamptz not null default now(),
  unique (client_id, step)
);

create table approvals (
  id              uuid primary key default gen_random_uuid(),
  client_id       uuid not null references clients (id),
  script_version  integer not null,
  test_call_id    uuid references calls (id),
  requested_at    timestamptz not null default now(),
  decision        text check (decision in ('approved', 'rejected', 'changes_requested')),
  decided_at      timestamptz,
  decided_by      text,
  notes           text
);

create table magic_links (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid references clients (id),
  purpose     text not null check (purpose in ('onboarding', 'topup', 'admin', 'approval')),
  token_hash  text not null unique,
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table sessions (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid references clients (id),
  role        text not null check (role in ('client', 'admin')),
  csrf_secret text not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);

create table stripe_events (
  event_id      text primary key,
  type          text not null,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz
);

create table audit_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  actor      text not null,
  action     text not null,
  client_id  uuid,
  meta       jsonb not null default '{}'::jsonb
);

create table scan_runs (
  id              uuid primary key default gen_random_uuid(),
  client_id       uuid not null references clients (id),
  start_url       text not null,
  status          text not null check (status in ('queued', 'running', 'done', 'partial', 'failed', 'blocked')),
  failure_reason  text,
  pages_fetched   integer not null default 0,
  input_tokens    integer,
  output_tokens   integer,
  model           text,
  started_at      timestamptz not null default now(),
  finished_at     timestamptz,
  purge_after     timestamptz not null
);

create table scan_pages (
  id            uuid primary key default gen_random_uuid(),
  scan_run_id   uuid not null references scan_runs (id) on delete cascade,
  url           text not null,
  http_status   integer,
  content_type  text,
  bytes         integer,
  fetched_at    timestamptz not null default now(),
  unique (scan_run_id, url)
);

create table scan_facts (
  id             uuid primary key default gen_random_uuid(),
  scan_run_id    uuid not null references scan_runs (id) on delete cascade,
  client_id      uuid not null references clients (id),
  field          text not null,
  value          jsonb not null,
  source_url     text not null,
  evidence       text,
  confidence     text not null check (confidence in ('high', 'medium', 'low')),
  flag           text,
  school_action  text check (school_action in ('accepted', 'edited', 'removed')),
  created_at     timestamptz not null default now()
);

create index scan_facts_client_idx on scan_facts (client_id);

-- Row level security with no policies. anon and authenticated (when those
-- roles exist) cannot read the rows. The table owner, and a role with
-- BYPASSRLS, can. The service connects as that role. The Supabase service
-- role key is not used by Amber.
do $$
declare
  table_name text;
  schema_name text := current_schema();
begin
  for table_name in
    select tablename from pg_tables where schemaname = schema_name
  loop
    execute format('alter table %I.%I enable row level security', schema_name, table_name);
    execute format('revoke all on table %I.%I from public', schema_name, table_name);
  end loop;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute format('revoke all on all tables in schema %I from anon', schema_name);
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute format('revoke all on all tables in schema %I from authenticated', schema_name);
  end if;
end $$;
