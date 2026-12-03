# Amber client set-up: runbook

## M0: tasks for Grant

Nothing here changes the live Amber number. Do not paste any key, secret or token into this file, into chat or into email.

### Start now (these have waiting time)

- [ ] **Twilio UK mobile bundle** on the DSS business account (not the individual account): submit it as an ISV with "assigning numbers to end customers" set to **Yes**. Approval can take up to 3 business days. Needed at M5.
- [ ] **Twilio address** on the same account, if the bundle or number type asks for one.
- [ ] **Twilio test caller number** on the same account.
- [ ] **Fund** the Twilio business account.
- [ ] **DualControl enquiry key:** DC Pro and Franchise schools have their own (Profile > Website form, owner only). Still open: whether the public enquiry address is a stable contract.

### Stripe (test mode only for now). Needed at M4

- [ ] Three recurring monthly prices in GBP, no tax behaviour set, Stripe Tax off:

  | Plan | Price a month | Minutes | Variable that holds the price id |
  |------|---------------|---------|----------------------------------|
  | Entry | £24.99 | 100 | `STRIPE_PRICE_ENTRY` |
  | 200 Minutes | £44.99 | 200 | `STRIPE_PRICE_PLAN200` |
  | 300 Minutes | £59.99 | 300 | `STRIPE_PRICE_PLAN300` |

- [ ] No set-up fee line and no metered price.
- [ ] Set the terms of service URL in the Stripe dashboard.

### Render. The database is needed before the module is switched on

- [ ] Create an **empty Postgres** in the same region as the service (Frankfurt). Use a paid plan: you need backups and point-in-time recovery.
- [ ] Turn on backups and point-in-time recovery.
- [ ] Make an encryption key on your own computer. Paste it into Render and your password manager only. **If it is lost, the secrets stored in the database cannot be read again.**

  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  ```

- [ ] Environment variables for the database layer (M1):

  | Name | Value |
  |------|-------|
  | `DATABASE_URL` | the Postgres **internal** URL |
  | `APP_ENCRYPTION_KEY` | the key from the step above |
  | `RECEPTIONIST_ENABLED` | leave unset or `false` until agreed |

- [ ] Later milestones add more variables (Stripe, Twilio, sessions and admin email). The list will be given when the code that reads them exists.

Saving environment variables or deploying in Render takes the phone line down while the service restarts: usually about a minute, once about 11 minutes (3 December 2026). The service has a disk, so the old version stops before the new one starts, and a version that fails to start leaves the line down. Choose a quiet time and watch until `/health` answers.

### Decisions. Say "accept the defaults" or change them

| Question | Default if you do nothing |
|----------|---------------------------|
| Top-up prices, 50 minutes (Entry, 200, 300) | £15.00, £12.50, £10.00 (not shown to anyone until you confirm) |
| Top-up prices, 100 minutes (Entry, 200, 300) | £30.00, £25.00, £20.00 (same) |
| Do unused top-up minutes roll over? | No |
| What happens at the cap? | Take a message only (these calls still cost DSS money) |

### Before any real client

- [ ] Email authentication (SPF, DKIM, DMARC) is in place for the sending address.
- [ ] Data processing agreement and updated terms, from you or your adviser.
- [ ] Confirm the list of sub-processors and xAI's data retention and training terms. Not verified: do not state them to customers yet.

## How the database layer behaves (M1)

- With `RECEPTIONIST_ENABLED` unset or `false`, nothing connects to a database and the service behaves as before.
- When `true`, migrations in `migrations/` run before the service accepts traffic. If they fail, a required variable is missing or start-up takes over 60 seconds, the service starts **without** client receptionists (the DSS line keeps working), logs "could not start" and emails `NOTIFY_TO_EMAIL`. Client numbers and sign-up stay off until it is fixed and redeployed.
- Add a new numbered file for every schema change. Never edit one that has been applied.

## How client calls behave (M2)

- Each client number uses its own address: `PUBLIC_BASE_URL/webhooks/xai/incoming/<client id>`. The DSS line's address is unchanged.
- Calls are answered for clients that are active, cancelling or in a failed payment (until paused). While a client is being set up, only the test caller is answered. Everyone else is hung up.
- Live calls use the latest approved script. Test calls use the latest script, approved or not.
- Optional variables: `TWILIO_TEST_CALLER_NUMBER`, `TEST_ALLOWED_NUMBERS`, `MAX_CONCURRENT_CALLS_PER_CLIENT` (2), `MAX_CALL_SECONDS` (900).

## Minutes and the cap (M3)

- A started minute counts as a whole minute. Test calls are free.
- The plan allowance is used first, then top-up packs, oldest first. Packs expire at the end of the period unless `TOPUP_ROLLOVER` is `true`.
- `CAP_BEHAVIOUR`: `message_only` (default), `transfer` or `voicemail_hangup`.
- The client is emailed at 80% and at the cap, once each per period, with a blind copy to `NOTIFY_TO_EMAIL`.
- For 48 hours after a period ends without a new one, calls are answered as normal, to cover the wait for Stripe's renewal. After that they are capped.

## Stripe (M4)

- Switching the module on now also needs `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, the three `STRIPE_PRICE_*` ids, `PUBLIC_BASE_URL` and `APPROVAL_SIGNING_SECRET`. Use **test mode** keys.
- Webhook address: `PUBLIC_BASE_URL/amber/stripe/webhook`. Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`.
- Set the terms of service URL in Stripe first, or checkout fails.
- A failed payment pauses the client after `PAYMENT_FAILED_GRACE_DAYS`. A later payment brings them back.
- Top-ups stay hidden until `TOPUP_PRICES_CONFIRMED` is `true`.

## Set-up pages (M5)

- Switching the module on also needs `SESSION_SECRET` (32 random characters or more).
- A client reaches the form straight after paying, or through the emailed link (single use, 7 days; opening it shows a Continue button, so email scanners do not use it up).
- There is no way to send a new link yet. That arrives with the admin page (M9).
- Submitting emails you and starts number set-up.
- Set `WP_THANK_YOU_URL` once the thank-you page exists (M10).
- The terms tick box has no link to the terms yet. You need to supply the page.

## Number set-up (M6)

- It is a **dry run** until `PROVISIONING_DRY_RUN` is exactly `false`. A dry run calls neither Twilio nor xAI and uses made-up 07700 900 numbers. Only you set it to `false`, and only for the pilot.
- When live it also needs `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` (business account, an API key) and the bundle id.
- Before the pilot: look at the live trunk in the Twilio console and set `TWILIO_TRUNK_SECURE` to match it. Do not change the live trunk.
- Clients set up during a dry run keep their made-up numbers. They are not redone when you go live.
- Stopped steps: waiting ones (bundle, no number, daily limit, review) retry every 15 minutes. A `failed` one needs the admin page (M9).
- Releasing a closed client's number is not built (M9). Until then, release it by hand in Twilio and delete the xAI registration.
- Not confirmed against a real account: how Twilio reports a number still under review, and whether xAI needs `TWILIO_SIP_CIDRS`. Check both in the pilot.

## Test call, approval and welcome (M7)

- When live, `TWILIO_TEST_CALLER_NUMBER` rings the new number. It must be a number on the business account.
- You get an email at `ADMIN_APPROVAL_EMAIL` (or `NOTIFY_TO_EMAIL`). Nothing changes until you press a button on the page.
- Set `PRIVACY_URL`, `TERMS_URL` and `DPA_URL`, or the welcome email goes without them.
- In a dry run there is no test call, and the welcome email comes to you, not the school.
- Request changes emails the school your note and an edit link. Reject leaves the refund and cancellation to you in Stripe.
- A failed test call blocks the client. Running it again needs the admin page (M9), as does re-sending an expired approval link or welcome email.
- Not confirmed against a real account: the wording of the test call and whether xAI transcribes it well enough to pass the greeting checks. Try it in the pilot.

## Enquiries and call summaries (M8)

- Each enquiry is saved at once and emailed when the call ends: one boxed email with Call and WhatsApp buttons, the summary, everything saved on the call and the transcript. If the call end is lost, it goes after the longest call length plus two minutes. A failed email is tried three more times, 1, 5 and 25 minutes apart. After that it stays unsent in the database until the admin page (M9) can show it.
- A call with nothing saved gets the same layout with the summary and transcript. This is tried once; the transcript stays in the database.
- You are not copied on either unless the client's `copy_dss` is set.
- Before real clients go live, set SPF, DKIM and DMARC for the domain in `NOTIFY_FROM_EMAIL` (your DNS task).
- If you send email through `EMAIL_WEBHOOK_URL`, check it accepts several addresses separated by commas in `to`.
- DualControl: enquiries and callbacks (not messages) are posted once, only with the school's own key, a name and the caller's agreement, using the number they rang from if they give none. The key box also takes the whole Webhook address. A wrong, switched-off or Starter-tier key still gets a success reply, so check the first enquiry arrives. At the minutes cap only messages are taken, so nothing is posted.

## Admin, retention and closing down (M9)

- Sign in at `<PUBLIC_BASE_URL>/amber/admin/login`. The link goes only to `ADMIN_EMAIL`, works once and lasts 15 minutes; the session lasts 12 hours.
- A client's page has their set-up steps, script, minutes, calls, enquiries and every action. Facts are edited as JSON. Saving facts for a live school puts the new script straight into use.
- Transfer number and enquiry addresses cannot be edited there.
- Every day: calls and enquiries past their keep-by date are deleted (30 days unless the client's `retention_days` differs), closed schools' numbers are released after `NUMBER_RELEASE_GRACE_DAYS`, and you are told about unusual call volumes.
- Releasing a number cannot be undone. You are emailed before and after.
- Each school's webhook accepts 30 signed calls a minute.

## Data held, backups and breaches

Data inventory: school and contact details; callers' numbers, names and enquiry details; call times and lengths; transcripts and summaries; Stripe customer and subscription ids (card details never reach this service); Twilio and xAI identifiers.

- The school is the controller of its callers' data; Driving School Solutions is the processor.
- To answer a request about a caller, use "A caller's data" on the client's admin page.
- TODO (Grant): turn on Postgres backups and point-in-time recovery in Render. Do not keep client data on the Render disk.
- TODO (Grant): confirm the sub-processor list (Stripe, Twilio, xAI, Render, the email provider, DualControl), international transfer arrangements, and xAI's retention and training terms. Do not state them to customers until confirmed.

If data may have been exposed:

1. Stop it: turn the receptionist off (`RECEPTIONIST_ENABLED`) or rotate the affected key.
2. Find the affected clients from `audit_log`, `calls` and `leads`, and the Render logs.
3. Note what happened, when, which data and how many people.
4. Tell the affected schools without undue delay, and take advice on whether the ICO must be told (the time limit is short).

The pilot with a real number (M11) has not been done, so no other real client may be put on this.

## Pilot (M11): Formula Jon Driving School

Do the steps in order. Enter every key and secret in Render yourself.

### 1. Get ready (nothing changes for callers)

- [ ] Twilio business account: UK mobile ISV bundle **approved**, address if asked for, a test caller number, funds, an API key.
- [ ] Render: a paid Postgres in Frankfurt with backups, empty.
- [ ] Stripe **test mode**: three monthly prices, terms URL, API key. The webhook secret comes when you add the webhook address.
- [ ] Publish the thank-you page (`docs/wordpress-changes.md`, section 2), or sign-up ends on a missing page. The product page is not needed for the pilot.
- [ ] Sending domain has SPF, DKIM and DMARC.
- [ ] Formula Jon knows it is a pilot and has agreed the data processing terms.

### 2. Merge and switch on, in dry run (quiet time; two restarts)

- [ ] Merge `amber-setup` into `main`. Leave `RECEPTIONIST_ENABLED` unset. Wait for `/health`, then ring the DSS line.
- [ ] Set the variables: `DATABASE_URL`, `APP_ENCRYPTION_KEY`, `SESSION_SECRET`, `APPROVAL_SIGNING_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ENTRY`, `STRIPE_PRICE_PLAN200`, `STRIPE_PRICE_PLAN300`, `PUBLIC_BASE_URL`, `ADMIN_EMAIL`, `ADMIN_APPROVAL_EMAIL`, then `RECEPTIONIST_ENABLED=true`. Do not set `PROVISIONING_DRY_RUN`.
- [ ] No "Amber: client receptionists did NOT start" email. The log shows the database ready and "number set-up is a DRY RUN". Ring the DSS line again.
- [ ] To undo: set `RECEPTIONIST_ENABLED` to `false`.

### 3. Dry run with your own email address

- [ ] Open `PUBLIC_BASE_URL/amber/checkout?plan=entry`, pay with a Stripe test card, fill in the form with made-up details, approve it.
- [ ] Each email arrives and each page reads correctly. The admin sign-in works.

### 4. Real number (needs your go-ahead on the day; costs money)

- [ ] Add the `TWILIO_*` variables. Look at the live trunk and set `TWILIO_TRUNK_SECURE` to match; change nothing on it.
- [ ] Set `MAX_NUMBER_PURCHASES_PER_DAY=1` and `PROVISIONING_DRY_RUN=false`.
- [ ] Sign up Formula Jon through the same flow. Watch the admin page and the log.
- [ ] The number is bought, attached and registered, and the test call connects. Approve. The welcome email arrives.
- [ ] Ring the new number: greeting, an enquiry, a transfer, the summary email, the minutes counted. Ring the DSS line again.

### 5. Check while it runs

- [ ] How Twilio reports a number under review, and whether `TWILIO_SIP_CIDRS` is needed.
- [ ] Whether the test call's transcript passes the greeting checks.
- [ ] DualControl: enter Formula Jon's receptionist key on the admin page, then check an enquiry arrives.

A school signed up with Stripe test keys keeps test ids. When you move to live keys it will not be billed: cancel and sign it up again, or ask for a change first.

## Tests

`npm test` skips the database tests unless `TEST_DATABASE_URL` points at a throwaway Postgres (see `docker-compose.test.yml`). Never point it at a real database.

`npm run check-secrets` must pass before every push.
