-- One password for the one admin account. The emailed link stays as the fallback and the only reset route.
create table admin_auth (
  id                       boolean primary key default true check (id),
  password_hash            text,
  password_changed_at      timestamptz,
  failed_count             integer not null default 0,
  failed_window_started_at timestamptz,
  locked_until             timestamptz,
  updated_at               timestamptz not null default now()
);

alter table admin_auth enable row level security;
revoke all on table admin_auth from public;

-- Null on sessions made before this column, which were all opened with a link.
alter table sessions add column signed_in_with text check (signed_in_with in ('link', 'password'));
