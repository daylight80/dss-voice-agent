# Website changes for self-service sign-up

For drivingschoolsolutions.co.uk. Only section 2 (the thank-you page) has been applied, on 3 December 2026. Grant applies the rest, on a draft duplicate first.
"Current" wording was read from the live site on 3 December 2026.

## 0. Before you start

- Do not publish the buttons until the receptionist is switched on in Render, Stripe is set up and the pilot has passed. Until then they lead to an error.
- No new plugins. No secrets or personal data in WordPress.
- Do not embed Stripe. The buttons are plain links, so the site's `Permissions-Policy: payment=()` header does not affect them.
- Settle the points in section 6 first: some change the wording below.

## 1. Product page: /services/ai-voice-receptionist-for-driving-schools/

Keep the address, title, meta description, contact form and the phone number 020 8194 1993.

### 1.1 "Getting set up"

Replace the three steps. Keep the line "You keep your own number. Amber answers when you can't."

| Step | New heading | New text |
|---|---|---|
| 1 | Choose your plan | Pick a plan and pay online, then tell us about your driving school: your lessons, prices, areas and what you would like your receptionist to be called. |
| 2 | We set up your receptionist | We set up a new number for your receptionist and test it. We email you when it is ready, usually within two working days after you send your details. |
| 3 | Divert your mobile | Forward calls to your new number when you are busy, decline a call or do not answer. Then ring your own number to check it works. |

### 1.2 "Simple pricing"

Give the section the CSS ID `pricing` (Elementor: Advanced, CSS ID). Stripe's cancel link comes back to `#pricing`.

| Card | Price | Allowance | Delete | Button text | Button link |
|---|---|---|---|---|---|
| Entry | £24.99 a month | 100 minutes included | Then 30p a minute | Start Entry | `https://dss-voice-agent.onrender.com/amber/checkout?plan=entry` |
| 200 Minutes | £44.99 a month | 200 minutes included | Then 25p a minute | Start 200 Minutes | `https://dss-voice-agent.onrender.com/amber/checkout?plan=plan200` |
| 300 Minutes | £59.99 a month | 300 minutes included | Then 20p a minute | Start 300 Minutes | `https://dss-voice-agent.onrender.com/amber/checkout?plan=plan300` |

The links assume `PUBLIC_BASE_URL` is `https://dss-voice-agent.onrender.com`. If it is something else, use that. Open in the same tab; no JavaScript.

Keep "Hear Amber Now" (tel:+442081941993) under the cards, styled as the secondary button.

"Every plan includes": change only the last line.

- Current: Email summary after every call, with the full transcript if you choose
- New: Email summary and full transcript after every call

Small print under the list.

- Current: One-off £49 set-up, done within 48 hours. Then a rolling monthly plan: cancel any time with 30 days' notice, and your plan ends at your next monthly payment date. Prices are the full price; no VAT is added.
- New: No set-up fee. Prices are shown with no VAT added. A rolling monthly plan: cancel with 30 days' notice, and your plan ends at your next monthly payment date. Each call is rounded up to the next whole minute. Your plan has a minute allowance; ask us about extra minutes. We email you when you have used 80%. When your minutes are used up, your receptionist takes a short message until they renew.

The last sentence assumes `CAP_BEHAVIOUR` is left at `message_only`.

Once top-up prices are confirmed (`TOPUP_PRICES_CONFIRMED`), replace "ask us about extra minutes" with: top up with a one-off pack if you need more.

Sample call line.

- Current: The sample call above lasted 55 seconds, so 100 minutes covers about 110 calls that length. Real calls vary.
- New: The sample call above lasted 55 seconds, which counts as one minute, so 100 minutes covers 100 calls that length. Real calls vary.

### 1.3 Other wording on the page

| Where | Current | New |
|---|---|---|
| How it works, Step 3 | Straight after the call, a summary lands in your inbox, with the full transcript if you choose. | Straight after the call, a summary and the full transcript land in your inbox. |
| What lands in your inbox, last line | Transcript: the full call, word for word (included if you choose to receive it) | Transcript: the full call, word for word |
| Sample email subject | Amber call summary: 07*** ***687 at 14:12 | New enquiry for Smith's Driving School: James |
| Sample call, first line | Good afternoon. Thank you for calling Smith's Driving School, Amber speaking. Just so you know, calls are recorded and transcribed for quality and training. How may I assist you today? | Good afternoon. Thank you for calling Smith's Driving School. I'm Amber, the AI receptionist. Just so you know, calls are recorded and transcribed for quality and training. How may I assist you today? |
| Note above the sample call | The audio uses an earlier greeting; the written script shows the current one. | Keep, as the audio still differs. |
| Under "Getting set up" or the intro | (nothing) | Your receptionist can be called Amber or a name you choose. |
| Closing section | When you're ready to set her up for your driving school, ask her to take a message or request a callback, and a member of our team will be in touch. | When you're ready, choose a plan above, or ask Amber to take a message and we will call you back. |

For the closing section, link "choose a plan above" to `#pricing`.

The "Coming Soon" DualControl card says "We're building a direct DualControl enquiries connection." Leave it until you have decided point 6.5.

### 1.4 Questions

Replace these answers.

**Will callers know it's AI?**
Yes. Your receptionist says it is an AI receptionist at the start of every call.

**What do I get after each call?**
An email with the caller's number, the time, how long the call lasted, the outcome, a short summary and the full transcript. You get one for missed calls and hang-ups too.

**Are calls recorded, and where is the data kept?**
Your receptionist tells callers at the start that calls are recorded and transcribed for quality and training. We keep call details and transcripts for 30 days unless you ask otherwise, then delete them automatically. Driving School Solutions handles them for you as your data processor. Every call is also emailed to you.

(See point 6.2 before publishing this one.)

**How much does it cost?**
£24.99 a month for 100 minutes, £44.99 for 200 minutes or £59.99 for 300 minutes. There is no set-up fee and no VAT is added. Each call is rounded up to the next whole minute. If you need more minutes, ask us.

**Is there a contract?**
No fixed term. It is a rolling monthly plan with no set-up fee.

Add these.

**How quickly can I start?**
Usually within two working days after you complete your details. We set up the AI receptionist number for you.

**How do I cancel?**
Give 30 days' notice by emailing hello@drivingschoolsolutions.co.uk. Your plan ends on the next monthly payment date. (See point 6.3.)

Keep the other questions as they are, except in "How do I divert my calls to Amber?" change "when we set you up, and you make a test call" to "when your receptionist is ready, and you make a test call".

If the page or Rank Math holds a separate FAQ schema block, update it to match.

## 2. New page: thank-you

- Address: `/amber-thank-you/`
- Title: Thank you
- Rank Math: noindex, and excluded from the sitemap.
- Not in menus. No other call to action, no tracking, no forms.
- Brand colours and Urbanist, flat, like the rest of the site.

Content:

> **Thank you. We have your details.**
>
> We are setting up your AI receptionist and will email you when it is ready, usually within two working days.
>
> Check your inbox for a confirmation. If anything is missing, email us.
>
> Questions? Email hello@drivingschoolsolutions.co.uk or call 020 8194 1993.

Then set `WP_THANK_YOU_URL` in Render to the full address (the default is `https://drivingschoolsolutions.co.uk/amber-thank-you/`).

If you change "usually within two working days", set `ONBOARDING_ETA_TEXT` to the same words.

## 3. Legal pages: what needs changing

A list only. The wording is for you or your adviser to write, in Complianz.

### Privacy Policy (last updated 7 October 2026)

- Add the AI receptionist service: what is collected from callers (number, name, details given, transcript, summary), and from schools at sign-up and set-up.
- Say that for callers the school is the controller and Driving School Solutions the processor (section 9 only mentions websites and similar services).
- Sharing and transfers (sections 4 and 5): add Stripe, Twilio, xAI, Render and the email provider. Confirm the final list, where each processes data, and xAI's retention and training terms.
- Retention (section 6): call details and transcripts 30 days unless the school asks otherwise; remembered caller names the same; the number is released after the plan ends and the grace period.
- Section 2 says you do not knowingly collect information from children. Some learner drivers are 17 and may ring a school. Review this.
- Check it also still covers the chat assistant on client websites.

### Terms and Conditions (last updated 7 October 2026)

- Add the AI receptionist to the list of services (section 4), with a section of its own: what it does and does not do, that it can mishear or get details wrong, and that it is not for emergencies.
- Minutes: the allowance, rounding up per call, what happens at the cap, top-up packs and when they expire.
- Price and payment: monthly by card through Stripe, no set-up fee, what happens if a payment fails (grace period, then paused).
- VAT: section 7.3 says prices exclude VAT where it applies; the Amber pages say no VAT is added. Make them agree.
- Cancellation (section 17): see point 6.3.
- The number: who holds it, and that it is released after the plan ends.
- The school's duties: tell pupils, keep the recording notice (it cannot be removed), and give accurate prices and details.
- A data processing agreement (processor terms). Section 16 is one sentence and is unlikely to be enough on its own.
- Liability (section 19): check it suits a service that answers calls.

Then set `TERMS_URL`, `PRIVACY_URL` and `DPA_URL` in Render. The sign-up tick box and welcome email use them.

### Cookie Policy

The Amber sign-up, set-up and approval pages are on the Render address, not the website, and set only strictly necessary cookies. Mention that if the policy is meant to cover them. The website itself gains no new cookies from these changes.

## 4. Check on the draft

- [ ] Each of the three buttons opens Stripe showing the matching plan and price, with no set-up fee line (test mode).
- [ ] Cancelling on Stripe returns to the pricing section.
- [ ] "Hear Amber Now" still dials 020 8194 1993.
- [ ] The thank-you page loads, is noindex and is not in the sitemap.
- [ ] No "£49", "30p", "25p", "20p", "48 hours" or "if you choose" left on the page or in its source.
- [ ] Also search the rest of the site (home, services, blog) for the old Amber set-up fee. The ChatGPT Business Hub's £49 is a different product: leave it.
- [ ] Looks right on a phone.

## 5. Order of going live

1. Settle section 6 and update the legal pages.
2. Switch the receptionist on in Render with Stripe in test mode; publish the thank-you page.
3. Preview the draft product page and run section 4.
4. Pilot.
5. Move Stripe to live, apply the draft to the live page, purge the StackCDN cache, and run section 4 again.

## 6. Decisions and mismatches

1. **Top-up prices** are not confirmed, so the copy says "ask us about extra minutes". At the cap the school has no self-service way to buy more until they are.
2. **"Recorded".** The new service stores transcripts and summaries, not audio. The live page says recordings are held for 30 days. Confirm what Twilio and xAI keep before saying anything about audio, and confirm the database region before naming Frankfurt.
3. **Cancellation wording.** "30 days' notice" and "ends on your next monthly payment date" can disagree: with 10 days to the next payment, which applies? The admin cancel button ends the plan at the next payment date. Pick one rule and use it here, in the Terms and at checkout.
4. **Retention on request.** The copy promises 30 days "unless you ask otherwise", but the admin pages cannot change a school's period. It would need a database edit, or an admin control.
5. **DualControl.** The new service can post enquiries and callbacks to a DC Pro or Franchise school that has the website form switched on. Starter schools have no form key.
6. **Existing customers** on the old pricing, if any, need telling separately. Nothing here changes them.
