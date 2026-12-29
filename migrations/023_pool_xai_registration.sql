-- Pool numbers that admin is registering with xAI, and the mode each client's provisioning started in.
alter table number_pool drop constraint number_pool_state_check;
alter table number_pool add constraint number_pool_state_check
  check (state in ('available', 'assigned', 'held', 'quarantine', 'retired', 'pending_registration'));
alter table number_pool add column registration_error text;
alter table number_pool add column registration_cleanup_xai_id text;
alter table clients add column provisioning_mode text check (provisioning_mode in ('dry_run', 'live'));
