-- Billing emails are saved with the change that caused them and sent afterwards, so a failed send is retried.
create table email_outbox (
  id          uuid primary key default gen_random_uuid(),
  message     jsonb not null,
  attempts    integer not null default 0,
  next_try_at timestamptz not null default now(),
  created_at  timestamptz not null default now()
);

create index email_outbox_due_idx on email_outbox (next_try_at);
