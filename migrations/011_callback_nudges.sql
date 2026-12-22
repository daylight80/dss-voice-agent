-- Callback nudges from the companion app. Off by default, switched on per school.
-- The time a school switched nudges on is kept so that calls from before then are never nudged.
alter table clients
  add column if not exists callback_nudges_enabled_at timestamptz;

-- Set once when a nudge is claimed, so a call is nudged at most once.
alter table call_transcripts
  add column if not exists nudged_at timestamptz;
