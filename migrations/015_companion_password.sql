-- Optional password for the AI Call Assist app. Stores a salted scrypt hash, never the password.
alter table clients add column if not exists password_hash text;
