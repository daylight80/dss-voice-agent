-- Live view and take-over from the companion app.
-- Both are off by default and switched on per school.
alter table clients
  add column if not exists live_view_enabled boolean not null default false,
  add column if not exists takeover_enabled boolean not null default false;

-- One row per call while it is in progress. The row is removed when the call ends.
-- Turns are stored as a snapshot so the app can never see a gap or a duplicate.
create table live_calls (
  call_sid       text primary key,
  client_id      uuid not null references clients (id),
  caller_number  text,
  started_at     timestamptz not null,
  updated_at     timestamptz not null default now(),
  turns          jsonb not null default '[]'::jsonb,
  take_state     text not null default 'none' check (take_state in ('none', 'in_progress', 'done', 'failed')),
  taken_over_at  timestamptz
);

create index live_calls_client_idx on live_calls (client_id, started_at desc);

-- Set when a school took the call over from the app. Shown on the call afterwards.
alter table call_transcripts
  add column if not exists taken_over_at timestamptz;

do $$
declare
  schema_name text := current_schema();
begin
  execute format('alter table %I.live_calls enable row level security', schema_name);
  execute format('revoke all on table %I.live_calls from public', schema_name);
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute format('revoke all on table %I.live_calls from anon', schema_name);
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute format('revoke all on table %I.live_calls from authenticated', schema_name);
  end if;
end $$;
