-- Counts the tries at emailing an enquiry, and says when the next one is due.
alter table leads add column email_attempts integer not null default 0;
alter table leads add column email_due_at timestamptz;
