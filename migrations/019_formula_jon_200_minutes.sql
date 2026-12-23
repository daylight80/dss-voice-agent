-- Formula Jon Driving School is on the 200 Minutes plan. There is no billing for this account.
update clients set plan = 'plan200', updated_at = now()
where id = '8b5f88fd-d88b-4ab4-8459-8ccdfeeb98dc' and plan = 'entry';
