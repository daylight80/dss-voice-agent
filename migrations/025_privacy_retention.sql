-- Closure dates, so audit and free-trial records can be deleted two years after an account closes.
-- Nothing is deleted here. Every statement is safe to run again.
alter table clients
  add column if not exists closed_at timestamptz,
  add column if not exists closed_at_fallback boolean not null default false;
alter table trial_history add column if not exists retention_from timestamptz;
alter table audit_log add column if not exists retention_from timestamptz;

-- Every route to closed or rejected, and back again if a school is reopened by hand.
create or replace function set_client_closed_at() returns trigger language plpgsql as $$
begin
  if new.status in ('closed', 'rejected') then
    new.closed_at := coalesce(new.closed_at, now());
  else
    new.closed_at := null;
    new.closed_at_fallback := false;
  end if;
  return new;
end $$;
drop trigger if exists clients_closed_at on clients;
create trigger clients_closed_at before insert or update of status on clients
  for each row execute function set_client_closed_at();

-- Two calendar years, counted in UTC.
create or replace function retention_expired(since timestamptz, at_time timestamptz)
returns boolean language sql immutable as $$
  select since is not null and (since at time zone 'UTC') + interval '2 years' <= (at_time at time zone 'UTC')
$$;

-- The Formula Jon account and schools linked to the live DSS or Formula Jon numbers.
create or replace function retention_protected(school uuid)
returns boolean language sql stable as $$
  select coalesce(school = '8b5f88fd-d88b-4ab4-8459-8ccdfeeb98dc', false)
      or exists (select 1 from client_numbers n where n.client_id = school and n.e164 in ('+442081941993', '+441737301674'))
$$;

create or replace function trial_record_expired(school uuid, orphaned_from timestamptz, at_time timestamptz)
returns boolean language sql stable as $$
  select not retention_protected(school)
     and retention_expired(coalesce((select c.closed_at from clients c where c.id = school), orphaned_from), at_time)
$$;

-- Backfill from the audit trail, before anything can purge it. Failing that, today.
with found as (
  select c.id,
         coalesce(
           (select min(a.at) from audit_log a
             where a.client_id = c.id and a.action = 'status_transition' and a.meta->>'to' in ('closed', 'rejected')),
           (select min(a.at) from audit_log a where a.client_id = c.id and a.action = 'school_deleted')
         ) as at
  from clients c
  where c.status in ('closed', 'rejected') and c.closed_at is null
)
update clients c set closed_at = coalesce(found.at, now()), closed_at_fallback = found.at is null
from found where found.id = c.id;

-- Records whose school no longer exists.
update audit_log a
set retention_from = coalesce(
  (select min(h.at) from audit_log h
    where h.client_id = a.client_id
      and (h.action = 'school_deleted' or (h.action = 'status_transition' and h.meta->>'to' in ('closed', 'rejected')))),
  now())
where a.client_id is not null and a.retention_from is null
  and not exists (select 1 from clients c where c.id = a.client_id);
update trial_history set retention_from = now() where client_id is null and retention_from is null;

-- The standard old notice in stored scripts. Versions and approvals are untouched.
update script_versions s
set greeting = replace(s.greeting,
      'Just so you know, calls are transcribed and monitored for quality and training.',
      'Calls are transcribed so we can follow up on your enquiry.'),
    instructions = replace(s.instructions,
      'Just so you know, calls are transcribed and monitored for quality and training.',
      'Calls are transcribed so we can follow up on your enquiry.')
where not retention_protected(s.client_id)
  and (s.greeting like '%transcribed and monitored for quality and training%'
    or s.instructions like '%transcribed and monitored for quality and training%');
