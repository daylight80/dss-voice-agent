-- Allows Aurora as a receptionist voice, and keeps voice and voice_id in step for it.
alter table clients drop constraint if exists clients_voice_id_check;
alter table clients
  add constraint clients_voice_id_check
    check (voice_id in ('eve', 'sal', 'rex', 'leo', 'ara', 'aurora'));

create or replace function clients_sync_voice()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.voice_id is null or new.voice_id = '' then
      new.voice_id := case
        when new.voice in ('eve', 'sal', 'rex', 'leo', 'ara', 'aurora') then new.voice
        else 'eve'
      end;
    elsif new.voice_id = 'eve' and new.voice in ('sal', 'rex', 'leo', 'ara', 'aurora') then
      new.voice_id := new.voice;
    end if;
    if new.voice_id not in ('eve', 'sal', 'rex', 'leo', 'ara', 'aurora') then
      new.voice_id := 'eve';
    end if;
    new.voice := new.voice_id;
    return new;
  end if;
  if new.voice_id is distinct from old.voice_id then
    new.voice := new.voice_id;
  elsif new.voice is distinct from old.voice then
    if new.voice in ('eve', 'sal', 'rex', 'leo', 'ara', 'aurora') then
      new.voice_id := new.voice;
    end if;
  end if;
  return new;
end;
$$;

