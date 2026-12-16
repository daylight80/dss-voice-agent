# WordPress changes for Amber

Draft only. Do not change the live site. Apply this first on a draft duplicate of page 3028, preview it, and publish only after Grant approves that draft. Then purge the StackCDN cache for the page.

No new plugins. No secrets in WordPress. No personal data in WordPress. Plan buttons are ordinary links in the same tab, with no JavaScript. Do not embed Stripe. The `payment=()` permissions policy does not affect a redirect to Stripe's hosted page.

Replace `${PUBLIC_BASE_URL}` with the Amber service origin Grant has set. Do not put a key, a webhook secret, or a client id in any of these links.

British English. Say "pupils". No emoji. Use the existing brand colours and the site's Urbanist, in flat colour, with no gradients and no shadows.

## What to remove from page 3028

The live page currently says "Set-up is a one-off £49, done within 48 hours", "Then 30p a minute" style overage without the spending limit, and "One-off £49 set-up ... cancel any time with 30 days' notice". The free trial is not mentioned.

Remove every mention of a £49 set-up fee, and remove the 30 days' notice. This launch copy applies only when automated set-up launches. Until then, the live page keeps the £49 set-up fee.

## Pricing section

Add `id="pricing"` on the pricing section. Stripe sends a school back here if they cancel checkout.

Three plan cards:

| Plan | Price | Included minutes | Extra minutes |
| --- | --- | --- | --- |
| Entry | £24.99 a month | 100 | 30p a minute |
| 200 Minutes | £44.99 a month | 200 | 25p a minute |
| 300 Minutes | £59.99 a month | 300 | 20p a minute |

Shared wording under the cards:

> No set-up fee. 7-day free trial, no card needed. Prices are shown with no VAT added. Usage is rounded up to the next minute. Your plan has a minute allowance; top up with a one-off pack if you need more. Extra minutes are billed at the rate for your plan. You can set a monthly spending limit.

Top-up packs, one price for each plan. Minutes last until they are used, or for 90 days from purchase, whichever comes first.

| Pack | Entry | 200 Minutes | 300 Minutes |
| --- | --- | --- | --- |
| 50 minutes | £15.00 | £12.50 | £10.00 |
| 100 minutes | £30.00 | £25.00 | £20.00 |

## Buttons

Same tab. No JavaScript.

| Button | URL |
| --- | --- |
| Start Entry | `${PUBLIC_BASE_URL}/amber/checkout?plan=entry` |
| Start 200 Minutes | `${PUBLIC_BASE_URL}/amber/checkout?plan=plan200` |
| Start 300 Minutes | `${PUBLIC_BASE_URL}/amber/checkout?plan=plan300` |
| Start your free trial | `${PUBLIC_BASE_URL}/amber/checkout?plan=entry&trial=1` |

Keep "Hear Amber Now" as a secondary button: `tel:+442081941993`. That is the Driving School Solutions demo line. Do not change the number.

## FAQ and small print

How quickly can I start?

> Enter your website address and we fill in your details for you to check. It is usually ready within two working days after you complete your details. The AI receptionist number is set up for you.

Is it a robot?

> Yes. It is an AI receptionist, and it says so at the start of every call.

How do I cancel?

> Cancel any time. Your plan runs to the end of the paid month. There are no refunds for part months.

What data do you keep?

> Call transcripts are kept for 30 days unless you ask otherwise. Calls are not recorded as audio. Driving School Solutions acts as your processor.

Check before publishing: confirm that neither Twilio nor xAI keeps call audio. The receptionist's greeting and the approval email still say calls are recorded, which conflicts with the second sentence above.

Getting set up: remove the steps that mention the £49 fee. Do not promise anything outside this version.

## Thank-you page

New Elementor page. Slug `/amber-thank-you/`. Title "Thank you". In Rank Math, set `noindex` and remove the page from the sitemap. No navigation call to action that competes with the message. No tracking pixels or events.

> Thank you. We have your details. We are setting up your AI receptionist and will email you when it is ready, usually within two working days. Check your inbox for a confirmation. If anything is missing, reply to that email.

Then Grant's contact line, as he wants it written.

Put the full URL in the Amber environment variable `WP_THANK_YOU_URL`.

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
