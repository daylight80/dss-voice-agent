alter table trial_history add column website_domain text;
create unique index trial_history_website_idx on trial_history (website_domain) where website_domain is not null;
