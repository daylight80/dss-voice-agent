-- Pre-wired pool numbers keep their xAI signing secret so the webhook URL
-- can stay the same when a number is recycled to another school.
alter table number_pool
  add column if not exists xai_webhook_secret_enc text;

-- Grant may add a number he already bought without recording Twilio SIDs.
alter table number_pool
  alter column twilio_number_sid drop not null,
  alter column twilio_bundle_sid drop not null;
