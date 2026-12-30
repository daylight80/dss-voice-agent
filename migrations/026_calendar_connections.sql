-- One connected calendar per school. Tokens are stored encrypted only.
create table calendar_connections (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null unique references clients(id) on delete cascade,
  provider text not null check (provider in ('google', 'microsoft', 'calendly')),
  status text not null default 'connected' check (status in ('connected', 'reconnect_needed')),
  account_label text,
  calendar_id text not null,
  calendar_name text not null,
  refresh_token_enc text not null,
  access_token_enc text,
  access_token_expires_at timestamptz,
  scopes text[] not null default '{}',
  offer_times boolean not null default true,
  add_provisional_entries boolean not null default true,
  lesson_minutes integer not null default 60 check (lesson_minutes between 30 and 180),
  gap_minutes integer not null default 0 check (gap_minutes between 0 and 60),
  days_ahead integer not null default 14 check (days_ahead between 1 and 28),
  minimum_notice_hours integer not null default 24 check (minimum_notice_hours between 0 and 168),
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_error_at timestamptz,
  last_error_code text
);

create table calendar_connect_requests (
  state_hash text primary key,
  client_id uuid not null references clients(id) on delete cascade,
  provider text not null,
  app_session_id uuid,
  code_verifier_enc text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);

create table calendar_entries (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  lead_id uuid references leads(id) on delete set null,
  call_id uuid references calls(id) on delete set null,
  provider text not null,
  provider_event_id text,
  kind text not null check (kind in ('lesson_enquiry', 'callback')),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  caller_phone text,
  status text not null check (status in ('provisional', 'failed')),
  purge_after timestamptz not null,
  created_at timestamptz not null default now()
);
create index calendar_entries_client on calendar_entries (client_id);
