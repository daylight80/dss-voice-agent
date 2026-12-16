alter table clients add column onboarding_draft jsonb not null default '{}'::jsonb;
