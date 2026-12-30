# WordPress changes for Amber

Draft only. Do not change the live site. Apply this first on a draft duplicate of page 3028 (draft 3279), preview it, and publish only after Grant approves that draft. Then purge the StackCDN cache for the page.

No new plugins. No secrets in WordPress. No personal data in WordPress. Plan buttons are ordinary links in the same tab, with no JavaScript. Do not embed Stripe. The `payment=()` permissions policy does not affect a redirect to Stripe's hosted page.

Replace `${PUBLIC_BASE_URL}` with the Amber service origin Grant has set. Do not put a key, a webhook secret, or a client id in any of these links.

British English. Say "pupils". No emoji. Use the existing brand colours and the site's Urbanist, in flat colour, with no gradients and no shadows.

## What to remove from page 3028

The live page currently says "Set-up is a one-off £49, done within 48 hours", "Then 30p a minute" style overage without the spending limit, and "One-off £49 set-up ... cancel any time with 30 days' notice". The free trial is not mentioned.

Also remove "no card needed" from draft 3279 and from any other trial wording. The trial asks for a card (see the disclosure below), and the old wording would be wrong once `TRIAL_REQUIRES_CARD` is on. Draft 3279 also still shows "30 days' notice" in the contract FAQ: remove it.

Remove every mention of a £49 set-up fee, and remove the 30 days' notice. This launch copy applies only when automated set-up launches. Until then, the live page keeps the £49 set-up fee.

## Pricing section

Add `id="pricing"` on the pricing section. Stripe sends a school back here if they cancel checkout.

Disclosure under the pricing cards, clear before sign-up. Use this once the card-backed trial is switched on:

> 7 days free on the Entry plan (up to 30 minutes), starting when your number goes live, then £29.99 a month. Card required upfront. Cancel any time before day 7 to pay nothing. No VAT. No set-up fee.

Three plan cards:

| Plan | Price | Included minutes | Extra minutes |
| --- | --- | --- | --- |
| Entry | £29.99 a month | 100 | 30p a minute |
| 200 Minutes | £44.99 a month | 200 | 25p a minute |
| 300 Minutes | £59.99 a month | 300 | 20p a minute |

Shared wording under the cards:

> No set-up fee. Prices are shown with no VAT added. Usage is rounded up to the next minute. Your plan has a minute allowance; top up with a one-off pack if you need more. Extra minutes are billed at the rate for your plan. You can set a monthly spending limit.

Top-up packs, one price for each plan. Minutes last until they are used, or for 90 days from purchase, whichever comes first.

| Pack | Entry | 200 Minutes | 300 Minutes |
| --- | --- | --- | --- |
| 50 minutes | £15.00 | £12.50 | £10.00 |
| 100 minutes | £30.00 | £25.00 | £20.00 |

## Buttons

Same tab. No JavaScript.

| Button | URL |
| --- | --- |
| Start 7-day free trial (main call to action) | `${PUBLIC_BASE_URL}/amber/checkout?plan=entry&trial=1` |
| Entry trial (on the Entry card) | `${PUBLIC_BASE_URL}/amber/checkout?plan=entry&trial=1` |
| Start Entry (paid, no trial) | `${PUBLIC_BASE_URL}/amber/checkout?plan=entry` |
| 200 Minutes (paid, no trial) | `${PUBLIC_BASE_URL}/amber/checkout?plan=plan200` |
| 300 Minutes (paid, no trial) | `${PUBLIC_BASE_URL}/amber/checkout?plan=plan300` |

Trials are Entry only, so the 200 and 300 buttons are paid plans with no trial.

Keep "Hear Amber Now" as a secondary button: `tel:+442081941993`. That is the Driving School Solutions demo line. Do not change the number.

## FAQ and small print

How quickly can I start?

> Enter your website address and we fill in your details for you to check. It is usually ready within two working days after you complete your details. The AI receptionist number is set up for you.

Is it a robot?

> Yes. It is an AI receptionist, and it says so at the start of every call.

How do I cancel?

> Cancel any time from the billing link in your AI Call Assist emails. If you cancel during your free trial, you pay nothing. After that, your plan runs to the end of the paid month. There are no refunds for part months.

What data do you keep?

> Call transcripts are kept for 30 days unless you ask otherwise. Calls are transcribed so we can follow up on the caller's enquiry. AI Call Assist itself does not keep call audio. Driving School Solutions acts as your processor.

Getting set up: remove the steps that mention the £49 fee. Do not promise anything outside this version.

## Thank-you page

New Elementor page. Slug `/amber-thank-you/`. Title "Thank you". In Rank Math, set `noindex` and remove the page from the sitemap. No navigation call to action that competes with the message. No tracking pixels or events.

> Thank you. We have your details. We are setting up your AI receptionist and will email you when it is ready, usually within two working days. Check your inbox for a confirmation. If anything is missing, reply to that email.

Then Grant's contact line, as he wants it written.

Put the full URL in the Amber environment variable `WP_THANK_YOU_URL`. This page stays as it is: schools reach it after submitting their set-up details, not directly from Stripe.

## Before launch

Check the subscription rules under the Digital Markets, Competition and Consumers Act 2024: clear pre-contract information, reminder notices before a trial converts, and easy cancellation. The code sends a reminder before the charge and a portal link in every trial email. This is a check for Grant or his adviser, not legal advice.

## Legal change list

This is a list of topics for Grant, or his adviser, to write. It is not wording to publish.

Update the Privacy Policy and the Terms, which are managed through Complianz, so they cover:

- the Amber service
- Driving School Solutions as processor for a school's call data
- the sub-processors: Stripe, Twilio and xAI (the final list is still to be confirmed)
- retention of calls, transcripts and enquiries
- what happens to the phone number when a school closes
- the minute allowance, extra minutes, the spending limit and top-up packs
- Amber's own pages set only strictly necessary cookies (the session and the form token), so those pages do not add a consent banner; do not add analytics or any other third-party script to them without a separate decision

## Not approved

A first-month money-back guarantee has been proposed for the interim site, while the £49 set-up fee is still on the live page. Grant has not approved it. Do not add it to the launch copy above, and do not publish it.
