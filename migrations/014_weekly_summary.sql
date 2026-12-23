-- Weekly summary email from the companion app settings. Off by default, switched on per school.
-- The time it was switched on is kept so the first email is the following Monday.
alter table clients
  add column if not exists weekly_summary_enabled_at timestamptz;

-- The Monday a summary was last claimed for, so each school gets at most one per week.
alter table clients
  add column if not exists weekly_summary_sent_for date;
