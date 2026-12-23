-- The mail host has no plus-addresses, so the test school's sign-in emails bounced.
update clients
set contact_email = 'hello@drivingschoolsolutions.co.uk'
where school_name = 'Test Driving School Sutton'
  and contact_email = 'hello+ambertest@drivingschoolsolutions.co.uk';
