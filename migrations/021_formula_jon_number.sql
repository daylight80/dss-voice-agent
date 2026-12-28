-- Formula Jon's line is managed outside the app. Recorded so the companion app can show it.
insert into client_numbers (client_id, e164, number_type, twilio_number_sid, twilio_bundle_sid, status)
select id, '+441737301674', 'local', 'managed-outside-app', 'managed-outside-app', 'active'
from clients
where school_name = 'Formula Jon Driving School'
on conflict (e164) do nothing;
