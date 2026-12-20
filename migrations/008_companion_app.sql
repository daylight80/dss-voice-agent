-- Companion app schema. Transcripts are text only and expire after 30 days.
-- No call audio is stored. Existing clients.voice stays the live voice column
-- and is kept in step with voice_id.

alter table clients
  add column if not exists voice_id text,
  add column if not exists availability_override text not null default 'answering',
  add column if not exists push_notifications_enabled boolean not null default true,
  add column if not exists email_notifications_enabled boolean not null default true;

update clients
set voice_id = case
  when voice in ('eve', 'sal', 'rex', 'leo', 'ara') then voice
  else 'eve'
end
where voice_id is null;

alter table clients
  alter column voice_id set default 'eve',
  alter column voice_id set not null;

alter table clients
  drop constraint if exists clients_voice_id_check,
  drop constraint if exists clients_availability_override_check;

alter table clients
  add constraint clients_voice_id_check
    check (voice_id in ('eve', 'sal', 'rex', 'leo', 'ara')),
  add constraint clients_availability_override_check
    check (availability_override in ('answering', 'on_lesson', 'out_of_hours'));

create or replace function clients_sync_voice()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.voice_id is null or new.voice_id = '' then
      new.voice_id := case
        when new.voice in ('eve', 'sal', 'rex', 'leo', 'ara') then new.voice
        else 'eve'
      end;
    elsif new.voice_id = 'eve' and new.voice in ('sal', 'rex', 'leo', 'ara') then
      new.voice_id := new.voice;
    end if;
    if new.voice_id not in ('eve', 'sal', 'rex', 'leo', 'ara') then
      new.voice_id := 'eve';
    end if;
    new.voice := new.voice_id;
    return new;
  end if;
  if new.voice_id is distinct from old.voice_id then
    new.voice := new.voice_id;
  elsif new.voice is distinct from old.voice then
    if new.voice in ('eve', 'sal', 'rex', 'leo', 'ara') then
      new.voice_id := new.voice;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists clients_sync_voice on clients;
create trigger clients_sync_voice
before insert or update of voice, voice_id on clients
for each row
execute procedure clients_sync_voice();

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
  add column if not exists code_hash text,
  add constraint magic_links_purpose_check
  check (purpose in ('onboarding', 'topup', 'admin', 'approval', 'billing', 'companion'));

create index if not exists magic_links_code_hash_idx
  on magic_links (client_id, code_hash)
  where code_hash is not null;

create table call_transcripts (
  id                   uuid primary key default gen_random_uuid(),
  client_id            uuid not null references clients (id),
  call_sid             text not null,
  caller_number        text,
  callback_number      text,
  call_reason          text not null default 'General',
  outcome              text not null check (outcome in ('enquiry', 'out_of_hours_message', 'transferred', 'other')),
  needs_you_headline   text,
  needs_you_summary    text,
  summary_headline     text,
  summary_body         text,
  transcript_turns     jsonb not null default '[]'::jsonb,
  dualcontrol_synced   boolean not null default false,
  started_at           timestamptz not null,
  duration_seconds     integer,
  expires_at           timestamptz not null,
  created_at           timestamptz not null default now(),
  unique (client_id, call_sid)
);

create index call_transcripts_client_started_idx
  on call_transcripts (client_id, started_at desc);
create index call_transcripts_expires_idx
  on call_transcripts (expires_at);

create table client_push_tokens (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid not null references clients (id),
  expo_push_token  text not null,
  platform         text not null check (platform in ('android', 'ios')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (client_id, expo_push_token)
);

create index client_push_tokens_client_idx on client_push_tokens (client_id);

create table client_app_sessions (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid not null references clients (id),
  token_hash  text not null unique,
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);

create index client_app_sessions_client_idx on client_app_sessions (client_id);

-- Text transcripts older than 30 days. Audio is never stored.
create or replace function purge_expired_call_transcripts(cutoff timestamptz default now())
returns integer
language plpgsql
as $$
declare
  removed integer;
begin
  delete from call_transcripts
  where expires_at <= cutoff
     or started_at <= cutoff - interval '30 days';
  get diagnostics removed = row_count;
  return removed;
end;
$$;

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
