-- One lead label per saved call, set by the school from the app.
-- Existing calls become 'new'. The label goes when the call is deleted at 30 days.
alter table call_transcripts
  add column if not exists lead_label text not null default 'new'
  check (lead_label in ('new', 'contacted', 'booked', 'not_interested'));
