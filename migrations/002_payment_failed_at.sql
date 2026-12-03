-- When a payment first failed. Marks which paused clients a later payment may bring back.
alter table clients add column payment_failed_at timestamptz;
