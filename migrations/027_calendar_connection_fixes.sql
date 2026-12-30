-- A connection is finished by the browser and app session that started it.
alter table calendar_connect_requests add column browser_nonce_hash text;
-- Requests made before this have no browser to match, so they cannot be completed.
delete from calendar_connect_requests;

-- Tokens held, encrypted, until the app that started the connection confirms it.
create table calendar_pending_connections (
  completion_hash text primary key,
  client_id uuid not null references clients(id) on delete cascade,
  provider text not null,
  app_session_id uuid not null,
  access_token_enc text not null,
  refresh_token_enc text not null,
  access_token_expires_at timestamptz not null,
  scopes text[] not null,
  expires_at timestamptz not null,
  claimed_at timestamptz
);

-- Which "AI Call Assist" calendar each account already has, so reconnecting reuses it. No tokens.
create table calendar_remembered_calendars (
  client_id uuid not null references clients(id) on delete cascade,
  provider text not null,
  calendar_id text not null,
  account_label text,
  updated_at timestamptz not null default now(),
  unique (client_id, provider, calendar_id)
);

insert into calendar_remembered_calendars (client_id, provider, calendar_id, account_label, updated_at)
select client_id, provider, calendar_id, account_label, updated_at from calendar_connections;
