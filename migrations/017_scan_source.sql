-- Tells scans started in the app apart from sign-up scans, so each has its own limit.
alter table scan_runs add column if not exists source text not null default 'signup';
