-- Away until a date. When set, the on-lesson or out-of-hours setting ends at this time
-- and the receptionist goes back to answering by itself. Null means until the school changes it.
alter table clients
  add column if not exists availability_until timestamptz;
