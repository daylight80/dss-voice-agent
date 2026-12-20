# Hand-over for Claude: Amber automated set-up

Written 16 December 2026 for Claude Code, to continue work in `github.com/daylight80/dss-voice-agent`.

Read this first, then read `SPEC.md`. `SPEC.md` is the build spec and still governs the work. Where this hand-over and `SPEC.md` disagree about what has already been built, check the branch.

## Where the work is

- Repository: `https://github.com/daylight80/dss-voice-agent`
- Branch: `amber-setup`
- Latest commit on that branch when this hand-over was written: `26abbee` ("Join the onboarding timing sentence properly.")
- Pull request: https://github.com/daylight80/dss-voice-agent/pull/19
- The pull request is open and has not been merged. It is mergeable.
- `main` is still `cb8caa7`. Do not merge, and do not push to `main`. Render deploys from `main`, so a merge is a production deploy. Grant merges.
- The earlier 3 December draft is kept on `amber-setup-3-december`. Do not continue from that branch.

The built work for milestones M0 to M12 is already pushed to `amber-setup`. There is no local unpushed work.

## What is built

M0 to M12 are on `amber-setup`. The pull request reports 146 tests, 0 failed, and `npm run check-secrets` passed. Those figures are from the build run. Re-run the tests yourself before you change anything.

The new module stays off unless `RECEPTIONIST_ENABLED` is true.

| Milestone | What is on the branch |
|---|---|
| M0 | Groundwork checklist in `docs/runbook.md`. |
| M1 | Database layer, migrations, encryption, config, `RECEPTIONIST_ENABLED`. |
| M2 | Multi-tenant core. The existing DSS number path is left alone. |
| M3 | Usage, overage and limits. |
| M4 | Stripe Checkout, webhooks, the 7-day free trial with no card, Customer Portal cancellation, failed-payment timeline. |
| M5 | Website scan: fetch and crawl. |
| M6 | Scan extraction and pre-fill. |
| M7 | Onboarding with the pre-filled form. |
| M8 | Dry-run provisioning and the number pool. |
| M9 | Dry-run test call, approval page, welcome email. |
| M10 | Lead hand-off by email, and DualControl only for linked schools. |
| M11 | Admin pages, purge and caller erasure. |
| M12 | `docs/wordpress-changes.md`, a draft only. The live WordPress site was not changed. |

On 16 December 2026 Grant chose to keep the check-flag threshold and to add self-hosted Urbanist.

- Check flags, unchanged: low-confidence fields and flagged fields are marked "Please check" and must be confirmed or edited before submit. Medium-confidence fields are marked "Please check" but do not block submit.
- Urbanist is self-hosted at `src/receptionist/web/static/urbanist-latin-400-normal.woff2` and `src/receptionist/web/static/urbanist-latin-700-normal.woff2`, loaded by `amber.css` from `/amber/static/`. The pages must not load Google Fonts.

## What is not built

M13, the pilot, has not been started. Do not start it unless Grant gives an explicit go-ahead.

The pilot, when he allows it, is: dry-run off for Formula Jon only, one real purchase, a real scan of the pilot's site, a real test call, approval and welcome, then monitor, fix and finish the runbook. See `SPEC.md` section 20.

## Known wording issues, not approved and not changed

Do not change these unless Grant approves the change.

1. The details form, `src/receptionist/onboarding/pages.ts` line 308, reads: "The receptionist answers your pupils, usually within two working days." That joins two unrelated sentences. The suggested replacement is: "Your receptionist is usually ready within two working days."
2. The WordPress draft, `docs/wordpress-changes.md`, says: "Calls and transcripts are kept for 30 days unless you ask otherwise." Amber stores transcripts, not audio recordings. The wording needs Grant to settle it before the draft goes on the site.

The money-back sentence in `docs/wordpress-changes.md` is in a section marked not approved. Do not treat it as launch copy.

## How the later stages behave

- Numbers: a local number already in the pool is taken first. A mobile number is the fallback. Search and purchase are a dry run, under a daily cap. The live Amber number `+442081941993` is never selected. Turning `PROVISIONING_DRY_RUN` off still buys nothing, because live purchasing is not connected.
- Test call: a stored transcript, marked as a test and billed at 0 minutes. It sends no email and makes no DualControl post. A real call waits for the pilot.
- Approval: opening the approval link changes nothing. The school goes live only when Grant approves. The welcome email is sent once, through a fake sender in tests.
- Enquiries: every enquiry is stored and emailed to each nominated address, with retries. DualControl is posted only for a linked school when the caller agreed and a name and phone number are present. The email still goes either way.
- Admin: `/amber/admin` opens only from an `ADMIN_EMAIL` magic link. Actions are pause, resume, cancel at period end, retry provisioning, re-render the script, purge expired rows, and erase one caller. Secrets are not shown. Every action is audited.

## Decisions still open for Grant

- A real test call waits for the pilot, and for a live Twilio client, which is deliberately not connected.
- A DualControl key is accepted when it is 8 to 128 letters, numbers, underscores or hyphens, or the last part of a link.
- Before a real school is live, SPF, DKIM and DMARC need setting for `NOTIFY_FROM_EMAIL`, or `RESEND_FROM_EMAIL` when Resend is configured. DNS is not changed from this repository.
- Preview `docs/wordpress-changes.md` on a draft duplicate of page 3028. Do not change the live site.
- The privacy notice, the terms, and the sub-processor list still need Grant's wording. The legal change list in the WordPress draft is topics only.
- The money-back wording is proposed and not approved.
- How overage is invoiced is still open. The recommendation on record is the next monthly invoice.

## How to test

```bash
docker compose -f docker-compose.test.yml up -d
TEST_DATABASE_URL=postgresql://amber@127.0.0.1:54329/amber_test npm test
npm run check-secrets
```

Also run `npm run typecheck`.

## Rules that still apply

Use British English. Say "pupils" in Driving School Solutions copy. Amber's own call script on the existing DSS number still says "driving students". Do not change that number.

No emoji. Do not put secrets in the repository. Environment variables are named only.

Do not:

- push to `main`, merge the pull request, or deploy
- buy a Twilio number, create Stripe products, create or upgrade a Supabase project, or change Render
- change the live WordPress site, DNS, or email authentication records
- touch `+442081941993`, its trunk, its xAI registration, or `XAI_WEBHOOK_SECRET`
- send real emails
- start M13 without Grant's explicit go-ahead
- add dependencies beyond `pg`, `stripe`, `twilio`, `zod` and `cheerio`

Work on `amber-setup` and update pull request 19. Grant merges.
