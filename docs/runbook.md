# Amber automated set-up: runbook

This is the groundwork checklist for the AI voice receptionist sold to UK driving schools. Nothing in this list has been bought, created or changed in a live account. Grant does every task below. The service on Render is unchanged until he merges the pull request, and even then the new module stays off until `RECEPTIONIST_ENABLED` is set.

Say "pupils" in Driving School Solutions copy. Amber's own call script on the existing DSS number still says "driving students". Do not change that number.

## Do not do these

- Do not push or merge to `main`. Render deploys from `main`.
- Do not buy a Twilio number, create a Stripe product, create a Supabase project, or change Render, xAI, DNS or WordPress from this work.
- Do not touch `+442081941993`, its trunk, its xAI registration, or `XAI_WEBHOOK_SECRET`.
- Do not put a secret in git, in this file, or in WordPress. Environment variables are named only.

## Baseline before this branch

On commit `cb8caa7` (main, before any change on this branch): `npm ci`, `npm run typecheck` and `npm test` passed. 83 tests, 0 failed.

## 1. Twilio (Grant)

Use the Driving School Solutions Limited business account. The individual account's approved bundle cannot be moved, and new client numbers do not go on it.

- [ ] Confirm the business account is funded.
- [ ] Create an API key (SID and secret). Prefer the API key to the auth token. Store it only in Render, as `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET`.
- [ ] Submit a UK **local** regulatory bundle, flagged as an independent software vendor, with "assigning numbers to end customers" set to Yes. The code never creates or edits a bundle. Approval can take up to 3 business days. Put the approved bundle SID in `TWILIO_LOCAL_BUNDLE_SID`.
- [ ] Submit a UK **mobile** bundle the same way, for the fallback when local stock runs short. Put it in `TWILIO_MOBILE_BUNDLE_SID`.
- [ ] Add the address the number type needs. Put it in `TWILIO_ADDRESS_SID`.
- [ ] Choose a test caller number on the business account. Put it in `TWILIO_TEST_CALLER_NUMBER` (E.164). Add any extra numbers that may call a client before go-live, comma-separated, in `TEST_ALLOWED_NUMBERS`.
- [ ] Confirm with Twilio which local area codes accept any UK address, and that the business-account bundle can be reused across client numbers. The default area code in code is `01737` (Reigate) until that list is confirmed. Set `LOCAL_AREA_CODES` if the list is different.
- [ ] Leave `PROVISIONING_DRY_RUN` unset or `true` until a pilot is explicitly approved. Real purchases happen only when Grant sets it to `false`.

## 2. Stripe, test mode first (Grant)

Live keys are set only by Grant in Render, and only when he is ready. Development uses test mode.

- [ ] Create three recurring monthly GBP prices, with tax behaviour left unset and Stripe Tax off. There is no set-up fee and no metered price.
  - Entry, £29.99, 100 minutes, price id in `STRIPE_PRICE_ENTRY`
  - 200 Minutes, £44.99, 200 minutes, price id in `STRIPE_PRICE_PLAN200`
  - 300 Minutes, £59.99, 300 minutes, price id in `STRIPE_PRICE_PLAN300`
- [ ] Set the terms of service URL in the Stripe dashboard (Checkout asks the customer to accept it).
- [ ] For a trial Checkout Session, the code sets `payment_method_collection` to `if_required` and `subscription_data.trial_settings.end_behavior.missing_payment_method` to `pause`. That matches Stripe's current Checkout guide (checked 15 December 2026): a trial with no card pauses the subscription instead of cancelling it. No extra dashboard product is required for that behaviour. Stripe's own trial-ending reminder emails are optional; Amber sends its own.
- [ ] Turn on Stripe smart retries and Stripe's dunning emails for a 7-day retry window. Amber keeps answering for those 7 days, then pauses on day 8. The number is held 30 days.
- [ ] In Settings → Billing → Customer portal, allow customers to cancel at the end of the billing period. Add one optional cancellation-reason question. Copy the configuration id into `STRIPE_PORTAL_CONFIGURATION_ID`. If you leave it unset, Amber uses the account's default portal configuration.
- [ ] Add a webhook endpoint pointing at `https://<the Render host>/amber/stripe/webhook`, listening for `checkout.session.completed`, `invoice.created`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted` and, for the card-backed trial, `customer.subscription.trial_will_end`. Put the signing secret in `STRIPE_WEBHOOK_SECRET`.
- [ ] Card-backed free trial (off by default, see section 15): in the sandbox, add `customer.subscription.trial_will_end` to the webhook; confirm in the Customer Portal that a school that cancels during a trial ends with no charge; set `TRIAL_REQUIRES_CARD=true` only on the sandbox service. With it on, a trial Checkout asks for a card (`payment_method_collection=always`) and cancels at the end of the trial if no card is on file (`missing_payment_method=cancel`) instead of pausing. Leave `TRIAL_CLOCK_START` at `go_live` so the trial starts when Grant approves the school. Do not set any of this in live until the sandbox scenarios in section 15.4 pass and Grant says so.
- [ ] Put the secret key in `STRIPE_SECRET_KEY` (test mode until you are ready for live). The price ids go in `STRIPE_PRICE_ENTRY`, `STRIPE_PRICE_PLAN200` and `STRIPE_PRICE_PLAN300`.
- [ ] Set `PUBLIC_BASE_URL` to the service address and `WP_PRODUCT_URL` to the product page, so Checkout can send people back to the pricing section.
- [ ] Leave `STRIPE_ALLOW_PROMO_CODES` unset (default false) unless Formula Jon's pilot needs a discount code.
- [ ] Top-up packs do not need Stripe Prices. The code sends an inline price. Decided prices, in pounds: 50 minutes £15.00 / £12.50 / £10.00 and 100 minutes £30.00 / £25.00 / £20.00 for Entry / 200 Minutes / 300 Minutes.

Overage (30p, 25p and 20p a minute) is recorded in the database. It is charged only once `OVERAGE_CHARGING_FROM` is set (see section 14). A spending limit, when a school sets one, is a whole number of pounds from £0 to £100, stored as pence. £0 means Amber takes no overage. No limit (the column left null) means Amber keeps answering and recording overage.

## 3. Supabase (Grant)

Create a **new** project in the existing Driving School Solutions organisation (the same organisation as DualControl's ADI-PRO). Do not use the ADI-PRO project. Do not upgrade the plan. Free is £0 while building. An upgrade to Pro, which is what adds backups, needs a separate yes before go-live.

- [ ] Region: London, or another EU region if London is not offered.
- [ ] Free projects pause after a week without use. Open the project occasionally while it is on the free plan, or plan the Pro upgrade before go-live.
- [ ] The free plan does not include daily backups. Pro includes 7 days of daily backups. Point-in-time recovery is a paid add-on and is not assumed.
- [ ] **Before Amber first connects**, create its own login role (not the `postgres` superuser) in the SQL Editor. The service runs the migrations itself, so it then owns the tables and later migrations can change them. Keep the password in a password manager, never in git or chat.

```sql
create role amber_service login password 'CHOOSE-ONE';
grant connect on database postgres to amber_service;
grant usage, create on schema public to amber_service;
```

- [ ] Copy the **session-mode pooler** connection string (port 5432 on the pooler host), not the direct host, which may be IPv6-only. Change the user from `postgres.<project-ref>` to `amber_service.<project-ref>` and use that role's password. It goes in `DATABASE_URL`; `sslmode=require` is fine.
- [ ] Download the SSL certificate from the project's Database settings. Supabase signs with its own certificate authority, which Node does not trust by default, and the service always verifies the certificate. On Render, add the file as a secret file (for example `supabase-ca.crt`) and set `NODE_EXTRA_CA_CERTS=/etc/secrets/supabase-ca.crt`. Do not turn verification off. Not yet tried against a real Supabase project.
- [ ] Do not put the Supabase service role key on the Amber service.

Row level security is enabled on every table, with no policies for `anon` or `authenticated`, so the Data API cannot read client data. `amber_service` can still read the tables because it owns them. If the migrations were ever run as `postgres` instead, ownership has to be moved to `amber_service` before the service can apply later ones. The companion app's access rules are designed with that app, not here.

`DATABASE_POOLER_MODE` defaults to `session`. Do not set `transaction`. The `pg` driver sends parameters with prepared statements, which Supabase's transaction-mode pooler rejects.

## 4. Render (Grant)

The blueprint lists the new variable names with `sync: false`. Merging to `main` is a production deploy. Do that only when you mean to. Leave `RECEPTIONIST_ENABLED` unset or `false` until you want the module. While it is off, the service does not need `DATABASE_URL` and does not run migrations.

Set values in the Render dashboard for the Frankfurt service. Do not commit them.

Before any real client email, set SPF, DKIM and DMARC for `NOTIFY_FROM_EMAIL`. That is a DNS change for Grant. This work does not change DNS.

`PUBLIC_BASE_URL` stays the Render address until a hostname such as `app.drivingschoolsolutions.co.uk` is decided. Do not change DNS for that here.

## 5. xAI (Grant)

No change in this pull request. Do not call the live xAI or Twilio APIs for the existing DSS number.

When a later milestone registers a client number, the webhook URL is:

`${PUBLIC_BASE_URL}/webhooks/xai/incoming/<client id>`

A pre-wired pool number uses a stable URL that does not change when the number is recycled:

`${PUBLIC_BASE_URL}/webhooks/xai/pool/<pool id>`

Grant signs in to `/amber/admin` with the emailed link or with the admin password. The password is set or changed under **Account**, only from a session opened with an emailed link, so the link is also how a forgotten password is reset. Five wrong passwords in 15 minutes lock password sign-in for 15 minutes and email one alert; the link still works and ends the lockout.

Grant adds those numbers on `/amber/admin`. Live provisioning (`PROVISIONING_DRY_RUN=false`) takes a pre-wired pool number and never buys one. If the pool is empty, provisioning stops and Grant is emailed.

Adding a new number:

1. In Twilio, create a separate trunk for the number. Do not attach the number to it yet.
2. In `/amber/admin`, under Number pool, use **Add number and register with xAI**. This creates a real xAI registration, even in dry run, and makes the number available to live provisioning. It needs `XAI_API_KEY` and an https `PUBLIC_BASE_URL`.
3. When the row shows as available, attach the number to its trunk.

A number already registered with xAI is refused and left alone. For one Grant registered by hand, use **Add pre-wired number**.

If registration does not finish, the row says **Waiting for xAI registration** and cannot be used, marked available or retired:

- **Retry xAI registration** checks xAI's list again before creating anything. If an earlier attempt did create a registration, it is refused, because its secret cannot be read back: delete only that registration in xAI, then retry.
- **Complete manually** takes the xAI phone ID and webhook secret, once the registration in xAI points to the webhook URL shown on the row.
- **Discard** removes the row from our database only, so the number can be added again. It is not offered while an xAI registration still has to be removed; Retry removes it first.

Dry-run provisioning uses only dry-run numbers. A school whose provisioning started in dry run is skipped once the service is live: it gets no real number and no test call, and admin's "Retry provisioning" says so. A school from before this was recorded, with no sign of either mode, is treated the same way.

The existing route `POST /webhooks/xai/incoming` stays as it is. A lapsed free trial holds the number for 24 hours (`TRIAL_NUMBER_HOLD_DAYS`, default 1).

## 6. What is already decided

Prices £29.99 / £44.99 / £59.99, allowances 100 / 200 / 300 minutes, no VAT, no set-up fee. Paid plans keep answering past the allowance and bill overage at 30p / 25p / 20p, with an optional monthly spending limit. Top-up minutes last 90 days. Trial is 7 days, Entry features, 30 minutes, one per school and email. Today it takes no card. The card-backed trial (section 15) is built but off: it takes a card at sign-up, starts when Grant approves the school, charges £29.99 a month when it ends unless cancelled, and holds a cancelled trial's number for 1 day. Grant confirmed these on 22 December 2026, and that existing no-card trials finish under the old rules. Numbers are local first (areas that accept any UK address), mobile as fallback, and return to a pool rather than to Twilio. Cancellation is self-serve in the Stripe Customer Portal; the plan runs to the end of the paid month. DualControl posts are for Pro and Franchise schools only. The website scan is in version one. Google Business Profile is stored as a link only.

## 7. Still open (defaults are in code)

| Item | Where it stands |
| --- | --- |
| Transfer-number ownership check | Confirmed 14 December 2026. Off. Format rules only. `VERIFY_TRANSFER_NUMBER` |
| Bank holidays for a school's transfers | Confirmed. Off. `BANK_HOLIDAYS_ENABLED` |
| Promotion codes | Confirmed. Off. `STRIPE_ALLOW_PROMO_CODES` |
| Copy of a school's call data to Grant | Confirmed. Off. `CLIENTS_COPY_DSS` |
| How overage is charged in Stripe | Confirmed. Ledger only. No Stripe charge. |
| Bounds a school may set on the spending limit | Confirmed. Whole pounds from £0 to £100, stored as pence. £0 means no overage. |
| Reading 0118 numbers | Confirmed. Allowed. Directory enquiries are 118 plus 3 digits only (`+44118XXX`). |
| Reserved receptionist names | Mirra, Alexa, Siri, Cortana, Google Assistant. Amber is allowed. `RESERVED_ASSISTANT_NAMES` |
| Per-client webhook rate | 60 a minute. `CLIENT_WEBHOOK_RATE_PER_MINUTE` |
| Pool size | 5 connections. `DATABASE_POOL_MAX` |
| Hostname for the hosted pages | The Render address |
| xAI retention and training | Published default: inputs and outputs kept for up to 30 days for abuse and security auditing, longer only in limited cases such as a legal requirement or suspected abuse; not used to train its models without permission. Sources: https://x.ai/legal/faq-enterprise/ and https://x.ai/docs/developers/faq/security |
| Sub-processors' international transfer terms | Not verified. Do not state them as facts in customer copy |
| REFER transfer cost, bundle approval time, Business Profile API pricing | Not verified |

## 8. Data we will hold (once the module is on)

For each school: contact and school details, the receptionist settings, plan and status. For callers: numbers, names, enquiry details, call metadata, transcripts and summaries, for `retention_days` (default 30). Stripe customer ids only; card data never touches this service. Twilio and xAI identifiers. Webhook secrets and DualControl form keys are encrypted at rest.

Calendar connections (only when `CALENDAR_CONNECTIONS_ENABLED` is on). While connected we keep the encrypted Google tokens, the account address, the calendar id and the school's options. Between consent and the app's confirmation, encrypted tokens are held for up to five minutes. After a school disconnects we delete the tokens and keep only the ids of its "AI Call Assist" calendars (up to five, with the account address), so reconnecting reuses them; closing or deleting the school removes those too. Provisional entry records follow enquiry retention.

Audit records and free-trial records (email, school key, website domain, mobile) are deleted two calendar years (UTC) after a school closes or is rejected (`clients.closed_at`). The daily retention job does it. Billing and usage records, Stripe events and the client rows they point at are kept for six years after the relationship ends; the job does not delete them. The Formula Jon account and schools on the live numbers are left out.

Closed schools whose date was not in the audit trail were given the date of migration 025; `select id from clients where closed_at_fallback` lists them. A stored script that still has old notice wording in another form shows up with `select id, client_id, version from script_versions where greeting ilike '%monitored%' or instructions ilike '%transcribed and monitored%'`. Do not edit an approved script without the school's approval.

DSS remains the controller for its own Amber and Mirra enquiries. For a client school, the school is the controller and DSS is the processor. Do not use call content to train or market.

## 9. If client data is at risk

1. Stop the bleeding: pause the affected school in the admin area (once that exists), or set `RECEPTIONIST_ENABLED` false if the whole service is affected. Do not delete the database.
2. List affected `client_id` values from `audit_log` and `calls` for the window. Record counts, not transcripts, in the notes you keep.
3. Tell the affected schools without undue delay, as their processor. Tell the ICO if the incident meets the threshold. Grant decides; this file is not legal advice.
4. Rotate `APP_ENCRYPTION_KEY` only with a plan to re-encrypt stored secrets. Rotating it without a migration makes stored secrets unreadable.
5. Write an `audit_log` note of what was done, with counts only.

## 10. How to test this branch

Database tests skip, with a clear message, when `TEST_DATABASE_URL` is unset. `npm test` still runs the existing suite.

With Docker:

```bash
docker compose -f docker-compose.test.yml up -d
TEST_DATABASE_URL=postgresql://amber@127.0.0.1:54329/amber_test npm test
```

That URL has no password. The database is only on your machine.

Also run `npm run typecheck` and `npm run check-secrets`.

## 11. Milestone M4 (Stripe)

M4 is on this branch. Checkout, webhooks, the welcome page, top-ups, the 7-day trial, Customer Portal cancellation and the failed-payment timeline are in the code. Nothing has been created in a Stripe account.

To try it end to end in Stripe test mode, after the checklist in section 2:

1. Set `RECEPTIONIST_ENABLED=true` only on a non-production service, with `DATABASE_URL` pointing at the Supabase project and `APP_ENCRYPTION_KEY` set. Do not do this by merging to `main`.
2. Open `/amber/checkout?plan=entry` for a paid plan, `/amber/checkout?plan=entry&trial=1` for the free trial, and `/amber/topup?t=<token>&pack=50` for a top-up. The trial card link in Amber's emails is `/amber/checkout?plan=entry`. The top-up link is `/amber/topup`.
3. Use Stripe's CLI to forward test webhooks to `/amber/stripe/webhook`, or the dashboard endpoint from section 2. A successful payment lands on `/amber/welcome`. A trial with no card completes with Stripe's `payment_status` of `no_payment_required` (not `paid`); the welcome page accepts that.
4. Cancel from the Customer Portal link (`/amber/billing/portal?t=...`). The plan runs to the end of the paid month. The optional exit reason is stored when Stripe sends it.
5. A failed payment keeps Amber answering for 7 days. On day 8 Amber pauses and the number is held 30 days. Paying within those 30 days resumes the same number.

Overage is still not sent to Stripe.

The card-backed trial is also on this branch behind `TRIAL_REQUIRES_CARD` (default off). With it off, nothing above changes. With it on, step 2's `trial=1` link asks for a card, and step 3's welcome page accepts the card-backed trial in the same way (Stripe reports `no_payment_required` while the trial is running). See section 15 for what each webhook does and section 15.4 for the sandbox scenarios.

The Twilio bundles and the Supabase project are still required before `RECEPTIONIST_ENABLED` is turned on for a real school. They are not required to run the automated tests.

## 12. Email and the website draft

Enquiry email uses `NOTIFY_FROM_EMAIL`, or `RESEND_FROM_EMAIL` when Resend is configured. Before a real school is live, Grant sets SPF, DKIM and DMARC for that sender domain. Do not change DNS from this repository.

`docs/wordpress-changes.md` is a draft for page 3028 and the thank-you page. Do not change the live WordPress site from this branch. The proposed first-month money-back wording is not approved.


## 13. Live number connection

Built and tested against fakes only. It has never called Twilio or xAI.

With `PROVISIONING_DRY_RUN=false` the service takes a pre-wired pool number (section 5) and rings it once. It does not buy a number, make a trunk or register with xAI. It needs `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_LOCAL_BUNDLE_SID` (and the mobile one for the fallback), `TWILIO_ADDRESS_SID`, `TWILIO_TEST_CALLER_NUMBER`, `XAI_API_KEY` and `PUBLIC_BASE_URL`.

- The test caller number must be a Twilio number on the same account. Each test call costs money.
- A job runs every minute to finish interrupted runs and read test calls. After five failed runs the client is blocked and Grant is emailed.
- A failed test call blocks the client. "Retry provisioning" in admin places a new call without buying another number.

The admin client page now shows the latest test-call transcript, with the `test_call` step status and any error beside it.

Releasing a number back to Twilio is a guarded manual retire action on `/amber/admin`. It refuses reserved live numbers, pre-wired pool numbers, numbers taken from the pool, and numbers that are assigned or held. With `PROVISIONING_DRY_RUN` unset or `true`, retire updates the database only and makes no Twilio or xAI call. Pool recycling after a trial, cancellation or failed payment is unchanged. No scheduled job releases a number to Twilio.

The 15-minute poll for a number whose regulatory review is pending remains out of scope until a real purchase confirms Twilio's actual API state. We found no such state in Twilio's API reference.

On the first real run, check the number search returns Reigate (01737) numbers and that the test call passes. These rest on the published API descriptions, not on a live reply.

To try a school before approving it, ring its number from a number in `TEST_ALLOWED_NUMBERS`, with caller ID shown, while it is awaiting approval. You hear its draft script; the call is free, is not emailed and cannot transfer.

## 14. Charging extra minutes

Off until `OVERAGE_CHARGING_FROM` is set to a date, for example `2027-01-01`. Periods ending before that date are never charged. It has run only against a fake Stripe.

- At renewal, the `invoice.created` webhook adds one line for the extra minutes to that month's draft invoice.
- A renewal that is missed is picked up at the next one. Nothing is left waiting loose on the account.
- A cancelled school has no next invoice, so it is emailed its own invoice, due in 14 days. An hourly sweep sends it, a day after the period ends.
- Admin shows each school's minutes not yet charged.

Before setting the date: add `invoice.created` to the Stripe webhook, try a renewal in Stripe test mode with a test clock, and check that the terms tell schools how extra minutes are billed.

## 15. Card-backed free trial (built, off by default)

This is a card-backed 7-day trial with automatic billing. Nothing below is on until Grant sets `TRIAL_REQUIRES_CARD=true`, and it is to be tried in the Stripe sandbox first (section 15.4). Sections 15.1 to 15.3 say what each part does.

- With `TRIAL_REQUIRES_CARD` unset or `false`, `trial=1` is the no-card Entry trial described in section 2. Nothing changes.
- With `TRIAL_REQUIRES_CARD=true`, `trial=1` creates an Entry subscription Checkout with `payment_method_collection` set to `always` and `trial_settings.end_behavior.missing_payment_method` set to `cancel`, so a trial can never turn into a charge without a card. The Checkout page states the price after the trial and how to cancel. Trials stay Entry only, whatever plan is in the link.
- Paid Checkout without `trial=1`, top-ups and the Customer Portal are unchanged.
- Migration `013_card_trial.sql` adds the columns the later steps use. It stores no card number, brand, last four digits or fingerprint.
- Stripe sandbox only for now. Nothing is created in live.

### 15.1 Webhook behaviour for card-backed trials (step 2)

Applies only to Checkout sessions created with `TRIAL_REQUIRES_CARD=true` (metadata `card_trial=true`). No-card trials keep the old handling.

- `checkout.session.completed`: creates one client with `trial_card_required`, `trial_started_at`, status `trialing`, `trial_ends_at` from Stripe, and a trial usage period. A second trial for the same email or school (or any existing client with that email) cancels the new subscription before any charge, audits `card_trial_blocked` (reason only) and emails a link to the paid plan.
- `invoice.paid` for £0 is the trial start and is not a conversion. The first invoice above £0 sets `trial_converted_at`, opens the paid period with the full allowance and sends "Your AI Call Assist plan has started" once.
- If `invoice.paid` or a subscription event arrives before `checkout.session.completed` has created the client, the webhook stores it and returns 200. Checkout then applies the stored event, so the trial period, paid conversion and later renewals are not dropped.
- `customer.subscription.trial_will_end`: one reminder with the end date, price and portal link (audit action `trial_reminder`). The daily trial reminder and the old no-card lapse skip card-backed trials.
- `customer.subscription.updated`: records `trial_cancelled_at` when a school cancels during the trial (and clears it if withdrawn); records conversion on trialing to active. Client status is never moved illegally.
- `customer.subscription.deleted` during a trial with no payment: audit `trial_cancelled`, client closed, number held for `TRIAL_NUMBER_HOLD_DAYS` (1 day), then returned by the existing cancellation job.
- A failed first charge follows the existing 7-day grace, day 8 pause and 30-day hold.
- Still off by default. Do not turn `TRIAL_REQUIRES_CARD` on until the go-live clock step is merged.

### 15.2 Set-up checks, emails, admin and companion (step 3)

- At `POST /amber/onboarding/submit`, a card-backed trial is checked against other schools' trials by website domain and normalised mobile (`+44`, `0044` and `0` forms match). A match cancels the subscription before it converts, closes the client, stops provisioning, records `trial_blocked_reason`, audits `card_trial_blocked` and emails the school (with the paid-plan link) and Grant. No match records the website domain and mobile on the client's `trial_history` row. No-card trials and paid clients are not checked here.
- The school name plus postcode area check is not repeated at set-up because the set-up facts hold no postcode. It still runs at Checkout, using the billing postcode.
- The "trial minutes used" email for a card-backed trial no longer says to add a card; it says full answering returns when the plan starts. No-card trials keep the old wording.
- Admin list and client page show the trial type, status, end date (UK date), converted or cancelled-in-trial dates and any blocked reason. No card details.
- `GET /api/amber/me` gains `plan.trial_ends_at` (ISO string while on a trial, otherwise null). Nothing removed or renamed.

### 15.3 Go-live trial clock (step 4)

`TRIAL_CLOCK_START` is `go_live` (default) or `checkout`. It only affects card-backed trials.

- `go_live`: the 7-day trial starts when Grant approves the school. Checkout still creates the subscription with a 7-day trial; on approval the code sets the Stripe `trial_end` to approval plus `TRIAL_DAYS` (no proration), then stores it in `trial_ends_at` and `trial_started_at` and moves the trial usage period end to match. If Stripe fails, the approval stands, `trial_clock_failed` is audited and Grant is emailed to fix the trial end in Stripe by hand.
- Not approved yet: the daily job extends the trial end by `TRIAL_DAYS` once it is within two days of ending, so no charge is attempted before the school is live. Each extension is audited (`trial_extended`) and Grant is emailed. A failure is audited and alerted (`trial_extend_failed`). The Stripe reminder email is held back until approval.
- Rejected: the subscription is cancelled, `trial_cancelled_at` is set, the school is told nothing was charged, and Grant is alerted if the cancel fails. The later Stripe deletion sends no second email.
- `checkout`: nothing is moved on approval and nothing is extended.
- The date on the admin page before approval is the placeholder from Checkout, not the real end.
- With this step merged, `TRIAL_REQUIRES_CARD` can be tried in the Stripe sandbox. Do not enable it in live until the sandbox scenarios pass and Grant says so.

### 15.4 Sandbox checks before any live use (Grant, with Stripe CLI and test clocks)

Test mode only, on a non-production service, with `TRIAL_REQUIRES_CARD=true`, `PROVISIONING_DRY_RUN=true` and the sandbox webhook secret.

1. Happy path: `/amber/checkout?plan=entry&trial=1` with test card 4242, onboarding, approve the school, trial start email, reminder, charge at trial end, conversion, full allowance, "plan has started" email.
2. Cancel from the portal before the trial ends: no charge, trial recorded as cancelled, number held for 1 day.
3. Repeat email blocked at Checkout; repeat school website or mobile blocked at set-up; a returning customer is offered a paid plan with no trial.
4. Declined card at trial end: 7-day grace, day 8 pause, 30-day hold, paying during the hold resumes.
5. Same webhook delivered twice: one client, one email, one usage period.
6. Subscription update before checkout completion: retried by Stripe, then succeeds.
7. Approve late and reject: trial end moves on approval; an unapproved trial is extended before any charge; rejection cancels with no charge.
8. `TRIAL_REQUIRES_CARD=false`: the no-card trial behaves as before.
9. Row level security: `anon` and `authenticated` cannot read any table.

Live cutover (new live prices, a live webhook with `customer.subscription.trial_will_end`, switching Render's Stripe variables) is Grant's call after these pass. The code never creates live Stripe objects.
