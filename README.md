# Amber — Driving School Solutions voice receptionist

TypeScript service for Driving School Solutions. **Amber** answers **+442081941993** via xAI Speech-to-Speech over SIP: she greets callers, answers FAQs, qualifies leads, books callbacks, takes messages, and can transfer to a member of the team. The same service answers Formula Jon Driving School when `FORMULA_JON_TWILIO_NUMBER` is set, with that school's own persona, hours and lead files. **Mirra** is the website chat assistant on the same service. She quotes the same facts, and writes to the same lead list.

Tagline: **Turn local searches into driving students.**

This is also the foundation for the **AI Voice Receptionist** product sold to ADIs.

## Architecture

1. Caller dials the Twilio UK number.
2. Twilio Elastic SIP Trunk originates to `sip:+442081941993@sip.voice.x.ai;transport=tls`.
3. xAI POSTs a signed `realtime.call.incoming` event to `POST /webhooks/xai/incoming`.
4. This service verifies the signature, opens `wss://api.x.ai/v1/realtime?call_id=…`, sends `session.update` (Amber prompt + tools) and `response.create` so she greets first.
5. Tool calls (`save_lead`, `book_callback`, `leave_message`, `transfer_to_grant`) append JSONL under `DATA_DIR` and email Grant when Resend, SMTP or `EMAIL_WEBHOOK_URL` is set. Those immediate emails stay, because they are the thing to act on (a new lead, a callback, a message).
6. When the realtime socket closes — caller hung up, transfer completed, or the leg dropped — Amber emails **one** summary of that call to `NOTIFY_TO_EMAIL`, including silent hangups. The record is appended to `$DATA_DIR/dss/calls.jsonl`. A short summary is written with the xAI API; if that fails, the transcript is still emailed. On startup, and once a day after that, lines older than the retention period (default 30 days) are deleted. A caller's name is kept until that many days after the last call from their number, in `$DATA_DIR/dss/caller-names.json`, without the transcript.
7. If the SIP From header has a real number, Amber is told to confirm it (last three digits) instead of asking. A withheld or unknown number changes nothing. When a previous lead or call summary stored a name for that number, she is told to greet them by name and check it is them. The lookup does not hold up the greeting.

## Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/health` | Render health check |
| `POST` | `/webhooks/xai/incoming` | xAI `realtime.call.incoming` webhook |
| `POST` | `/webhooks/xai/pool/:poolId` | Per-pool-number xAI incoming-call webhook |
| `GET` | `/mirra/widget.js` | Chat bubble script for the WordPress site |
| `POST` | `/mirra/chat` | One Mirra turn. Requires an allowed `Origin` |
| `GET` | `/mirra/leads` | DSS lead read. `DSS_LEADS_READ_TOKEN`, or `LEADS_READ_TOKEN` |
| `GET` | `/adi/widget.js` | ADI chat bubble for Formula Jon Driving School |
| `POST` | `/adi/chat` | One ADI turn. Requires an allowed Formula Jon `Origin` |
| `GET` | `/adi/leads` | ADI enquiries only. `FORMULA_JON_LEADS_READ_TOKEN`, or `LEADS_READ_TOKEN` |
| `GET` | `/adi/preview` | Local-style preview page. Not part of Jon's site |

## Mirra — website chat

Mirra is a text assistant for [drivingschoolsolutions.co.uk](https://drivingschoolsolutions.co.uk). British English, no emoji. She answers from the same fact list as Amber (`src/agency-facts.ts`), captures an enquiry, books a callback, takes a message, and offers the free Google Business Profile audit (the free Local SEO Audit Amber already describes). She does not take card details, and she does not claim to be human.

Each saved enquiry is one JSON line in `$DATA_DIR/dss/leads.jsonl`, the file Amber uses, with `source` set to `website_chat` and `type` one of `lead`, `callback`, `message`, or `gbp_audit` (a GBP audit request). The same email path runs: Resend when `RESEND_API_KEY` is set, otherwise `EMAIL_WEBHOOK_URL`, or SMTP when `SMTP_HOST` and `NOTIFY_TO_EMAIL` are set. If none is set, the lead is still saved and the server logs that email is not configured. No extra email variables are required for Mirra.

Visitor-facing wording follows Amber and says "a member of the team". The email subject starts with `Mirra:` so it is distinct from an `Amber:` phone lead.

### WordPress

The bubble is one script tag. It loads on every page, uses a shadow root so it does not pick up Elementor styles, and posts back to this service.

1. In WordPress admin, open **WPCode → Header & Footer** and choose the site-wide footer. If you use Elementor instead: **Site Settings → Custom Code → Add new**, location **`</body>` end**, display **entire site**.
2. Paste this snippet and save:

```html
<script src="https://dss-voice-agent.onrender.com/mirra/widget.js" defer></script>
```

3. Clear any page cache (Elementor, the caching plugin, or Cloudflare).
4. Open the site in a private window. Mirra's round face sits at the bottom left, clear of the reCAPTCHA badge. The opening line is: "Hi, I'm Mirra. How can I help you?"

The chat API only accepts pages whose `Origin` is `https://drivingschoolsolutions.co.uk` or `https://www.drivingschoolsolutions.co.uk`, plus localhost for testing. Set `MIRRA_ALLOWED_ORIGINS` to replace that site list (include every origin you still want, comma-separated). Set `MIRRA_ALLOW_LOCALHOST=false` to refuse localhost. A request with no `Origin`, or from another site, is rejected.

### Follow-up

Another assistant can read the same list. Amber's older lines have no `source` field; those count as `phone`.

```bash
curl -s \
  -H "Authorization: Bearer $LEADS_READ_TOKEN" \
  "https://dss-voice-agent.onrender.com/mirra/leads?source=website_chat"
```

Query parameters: `source` (`phone` or `website_chat`), `type` (`lead`, `callback`, `message`, `gbp_audit`), `since` (ISO time, inclusive), and `limit` (default 50, maximum 200). Newest first. The token is only the `Authorization: Bearer` header. If `LEADS_READ_TOKEN` is unset, the endpoint stays closed and returns 503.

The on-disk copy is `$DATA_DIR/dss/leads.jsonl` (`/data/dss/leads.jsonl` on Render). A website line looks like:

```json
{"type":"callback","source":"website_chat","callId":"chat:<conversation>","conversationId":"<conversation>","name":"Sam Taylor","phone":"07900 111222","preferred_time":"Tomorrow morning","receivedAt":"2026-11-09T10:15:00.000Z"}
```

`DATA_RETENTION_DAYS` (default 30) applies to these lines as well.

### Try Mirra after deploy

`XAI_API_KEY` is the key Mirra uses. The text model defaults to `grok-4.7` with reasoning effort `low` (`XAI_CHAT_MODEL`, `MIRRA_REASONING_EFFORT`).

```bash
curl -s https://dss-voice-agent.onrender.com/health
curl -s -D- \
  -H "Origin: https://drivingschoolsolutions.co.uk" \
  -H "Content-Type: application/json" \
  -d '{"message":"How much is the five-page website?"}' \
  https://dss-voice-agent.onrender.com/mirra/chat
```

The reply should quote £299.99 and no other price. Then add the WordPress snippet and send a test callback from the bubble. If email is configured, Grant receives `Mirra: callback request from <name>`. Either way the lead is in:

```bash
curl -s \
  -H "Authorization: Bearer $LEADS_READ_TOKEN" \
  "https://dss-voice-agent.onrender.com/mirra/leads?source=website_chat&type=callback"
```

Locally, the same calls work against `http://127.0.0.1:10000` with `Origin: http://localhost:10000`.

## Formula Jon voice

The same deployment answers Formula Jon Driving School when the inbound number is `FORMULA_JON_TWILIO_NUMBER`. Amber on `+442081941993` is unchanged: same greeting, same hours, same tools, same lead file. A call with no To number, or a number that matches neither client, is Amber.

She is called Amber Light unless `FORMULA_JON_AGENT_NAME` is set. She introduces herself as Amber Light, the school's AI assistant, and says calls are transcribed. British English. She says "we".

Hours are seven days a week, 08:00 to 20:00 Europe/London, including bank holidays. In those hours she answers from the Formula Jon facts, takes an enquiry, and can transfer to Jon's mobile (`FORMULA_JON_TRANSFER_NUMBER`, default `+447790779687`) when the caller asks for Jon or it is urgent. The transfer is the same xAI refer Amber uses. There is no call-whisper and no voicemail screen: HTTP 200 means Jon answered, and a timeout or rejection comes back as `no_answer`, after which she takes a message and does not try again. If Jon's voicemail answers the handset, xAI treats that as answered and the caller is connected to the voicemail. Outside 08:00–20:00 she does not transfer. She takes a message for a callback after 08:00 (this morning, if the call is before 08:00, otherwise the next morning).

An enquiry asks, when the caller gives them, for name, callback number, pickup postcode, manual or automatic, lesson days and times, and whether they have passed the theory test. Under-18s are asked for a parent or guardian. Nothing is stored unless they agree. Records go to `$DATA_DIR/formula-jon/leads.jsonl` and call summaries to `$DATA_DIR/formula-jon/calls.jsonl`, not the DSS files. Caller-name memory is `$DATA_DIR/formula-jon/caller-names.json`. Retention uses `FORMULA_JON_DATA_RETENTION_DAYS`, or `DATA_RETENTION_DAYS` when that is unset (default 30).

Email uses the same webhook or SMTP as Amber. Each call sends one email, when it ends, headed "New call received", with the enquiry details in it. Nothing is emailed while the call is in progress, and a caller who is saved twice to correct a detail is merged into one enquiry. To is `FORMULA_JON_NOTIFY_TO_EMAIL` (default `info@formulajondrivingschool.co.uk`). BCC is `FORMULA_JON_NOTIFY_BCC_EMAIL` if that variable is set, including empty, which sends no copy. If the variable is unset, BCC is `NOTIFY_TO_EMAIL`.

A saved lesson enquiry is also posted to DualControl, once, when the call ends, using the same client as the website chat. That covers a new enquiry, a price question, a test-day question, and an enquiry whose type was not set. The message starts with `Phone (AI receptionist)` and carries the name, callback number, pickup postcode, manual or automatic, lesson days and times, theory test status, and any parent or guardian details. Reschedules, cancellations, complaints, urgent lesson-day calls, and other messages are emailed only. Amber's calls are not posted. The API base is `ADI_DUALCONTROL_API_BASE`. The form key is `FORMULA_JON_DUALCONTROL_FORM_KEY`, or `ADI_DUALCONTROL_FORM_KEY` when that voice key is unset. The ADI key is Formula Jon's public enquiry form: the website chat is Formula Jon's, and the key is the only school selector on `POST /public/enquiries/{form_key}`. No second secret is required while that key is already set. Set `FORMULA_JON_DUALCONTROL_FORM_KEY` empty to stop the voice copy and leave the website chat unchanged. A DualControl failure is logged and does not undo the saved enquiry or stop the email. The email says whether the copy was made.

Facts she may state include the £39 an hour rate for SM, CR, KT and West Wickham (BR4), the £40 RH rate, Reigate as head office, the instructor list on the website (Tina Rehal and Zahid Bhaya included; Nadeem Faheem is listed with no manual or automatic label, so she does not guess), and WhatsApp `07342 542 125`. She never gives out `0330 043 6002`. She does not invent a price, a diary slot or a test date. The website chat still quotes `0330 043 6002`; this voice change does not alter that chat.

### Point the 01737 number here

Do this after the number is bought. This service does not buy numbers and does not change the live Render service.

1. Twilio Elastic SIP trunk origination URI, with the number in E.164:

   `sip:+441737XXXXXXX@sip.voice.x.ai;transport=tls`

   Assign the 01737 number to that trunk, and enable call transfer on the trunk.

2. Register it with xAI against the **same** webhook Amber already uses:

   `https://dss-voice-agent.onrender.com/webhooks/xai/incoming`

```bash
curl -X POST "https://api.x.ai/v2/phone-numbers" \
  -H "Authorization: Bearer $XAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "origin": "byo_trunk",
    "name": "Formula Jon Driving School — Amber Light",
    "phone_number": "+441737XXXXXXX",
    "webhook": {
      "name": "Formula Jon incoming",
      "url": "https://dss-voice-agent.onrender.com/webhooks/xai/incoming"
    }
  }'
```

3. If the response includes a new `webhook.dispatch_signing_secret`, set it as `FORMULA_JON_WEBHOOK_SECRET`. Leave `XAI_WEBHOOK_SECRET` as Amber's. If no new secret is issued, leave `FORMULA_JON_WEBHOOK_SECRET` unset.
4. Set `FORMULA_JON_TWILIO_NUMBER` to that E.164 number. Until it is set, no call is routed to Formula Jon.

### What it costs on top of Amber

The Render web service and the `/data` disk are shared. Formula Jon does not add a second service. xAI Speech-to-Speech (server VAD, which these calls use) is **$0.08 per minute** of session time, plus **$0.004** per text `conversation.item.create`. Tool results and `response.create` are not charged as text. Source: [Speech to Speech pricing](https://docs.x.ai/developers/models/speech-to-speech), updated 23 November 2026.

Twilio's UK pages do not agree on the monthly fee. The [UK voice pricing page](https://www.twilio.com/en-us/voice/pricing/gb) lists a local number at **$3.50 per month** and **$0.0100 per minute** to receive a call. Twilio's number price CSV lists a GB local number at **$1.15 per month** and inbound trunking at **$0.0060 per minute**. Confirm the price in the Console when the 01737 number is bought. A connected transfer to Jon's mobile is an extra outbound leg; the same voice page lists UK mobile at **$0.0305 per minute**.

A quiet month of 20 calls averaging 4 minutes is about **$6.40** of xAI voice, plus the number fee and a few dollars of Twilio minutes. Eighty such calls is about **$25.60** of xAI voice. The call-summary chat completion is small beside the per-minute voice charge. Both clients share the 10 concurrent xAI sessions.

## ADI — Formula Jon Driving School

ADI is the same chat as Mirra, with his own persona, facts, colours and embed. Mirra on drivingschoolsolutions.co.uk is unchanged: same opening line, same colours, same `/mirra/widget.js`.

He answers only from formulajondrivingschool.co.uk (lessons, manual or automatic, areas, prices by postcode, the free controls lesson, Theory Test Pro, booking, test centres). He does not invent a price, a pass rate or a policy. If two pages disagree, he says so and offers a callback. British English. He says "pupils".

An enquiry is one line in `$DATA_DIR/formula-jon/chat-leads.jsonl`, with `source` `website_chat` and `client` `adi`. It is not written to the DSS lead file. `/mirra/leads` returns only DSS rows. `/adi/leads` returns ADI rows from the chat file, plus any ADI rows still in the legacy `$DATA_DIR/leads.jsonl`, without listing the same enquiry twice.

When someone shows interest in lessons, ADI asks if they are ready to check lesson availability. If they are, he collects the client's field list, one or two questions at a time: name, automatic or manual, phone number, pickup postcode, lesson availability, and whether they have passed the theory test. Each answer is stored and labelled in the email. If they skip one, he saves what they gave. Mirra has no availability field list, so her enquiry is unchanged. He can still book a callback or take a message.

Email uses the same webhook or SMTP as Amber and Mirra. The subject starts with `ADI (Formula Jon):`. By default the message is **To** `info@formulajondrivingschool.co.uk` and **BCC** `NOTIFY_TO_EMAIL` (the address Mirra uses, Grant). Each chat client has its own pair:

| Client | To | BCC |
|--------|----|-----|
| Amber | `NOTIFY_TO_EMAIL` | none |
| Mirra | `MIRRA_NOTIFY_TO_EMAIL`, or `NOTIFY_TO_EMAIL` if that is unset | `MIRRA_NOTIFY_BCC_EMAIL`, or none |
| ADI | `ADI_NOTIFY_TO_EMAIL`, or `info@formulajondrivingschool.co.uk` | `ADI_NOTIFY_BCC_EMAIL` if that variable is set (including empty, which sends no copy). If the variable is unset, BCC is `NOTIFY_TO_EMAIL` |
| Formula Jon voice | `FORMULA_JON_NOTIFY_TO_EMAIL`, or `info@formulajondrivingschool.co.uk` | `FORMULA_JON_NOTIFY_BCC_EMAIL` if that variable is set (including empty, which sends no copy). If the variable is unset, BCC is `NOTIFY_TO_EMAIL`. Subjects start with `Formula Jon call:` |

A BCC that is the same address as To is left off. Webhook deliveries include `bcc` in the JSON only when there is a copy. SMTP uses the `bcc` field.

After that email, a saved enquiry that has a phone number is also posted to DualControl at `{ADI_DUALCONTROL_API_BASE}/public/enquiries/{ADI_DUALCONTROL_FORM_KEY}`. The base defaults to `https://adiapp-backend.onrender.com/api`. The form key is a secret: set `ADI_DUALCONTROL_FORM_KEY` in the host environment and do not commit it. If the key is unset, the copy is skipped. A DualControl failure does not undo the saved enquiry or the email. Enquiries with no phone number are not posted. The key selects one school's public form. ADI is Formula Jon's chat, so this key is Formula Jon's form, not a Driving School Solutions form. Formula Jon phone enquiries reuse it unless `FORMULA_JON_DUALCONTROL_FORM_KEY` is set.

The chat API accepts `https://formulajondrivingschool.co.uk` and `https://www.formulajondrivingschool.co.uk`, plus localhost unless `ADI_ALLOW_LOCALHOST=false`. Set `ADI_ALLOWED_ORIGINS` to replace that site list. A request from the Driving School Solutions site is rejected.

### WordPress (not installed yet)

Do not add this to the live Formula Jon site until Grant asks. When that happens, the bubble is one script tag:

```html
<script src="https://dss-voice-agent.onrender.com/adi/widget.js" defer></script>
```

Paste it in the site-wide footer (WPCode, or Elementor custom code at `</body>`), then clear the page cache. The opening line is: "Hi, I'm ADI from Formula Jon Driving School. How can I help?"

### Preview

`GET /adi/preview` is a stand-in page in Formula Jon's colours, with the real widget. It is not on Jon's domain.

```bash
npm start
# open http://127.0.0.1:10000/adi/preview
```

## Local development

```bash
cd /workspace/voice-agent
cp .env.example .env
# Fill XAI_API_KEY at minimum for type-checks; webhook secret needed for real calls
npm install
npm run build
npm start
# or: npm run dev
```

Health check: `curl http://127.0.0.1:10000/health`

Do **not** point a live Twilio trunk at localhost. Deploy to Render (or use a tunnel) first.

## Render deploy

`render.yaml` defines a Docker web service with a 1 GB disk mounted at `/data` for lead JSONL files.

1. Push this folder to a Git repo (or connect the existing workspace repo).
2. Create a Blueprint / Web Service from `render.yaml`, region Frankfurt preferred for UK callers.
3. Set secret env vars in the Render dashboard (see `.env.example`):
   - `XAI_API_KEY`
   - `XAI_WEBHOOK_SECRET` (after phone registration — see below)
   - `GRANT_TRANSFER_NUMBER` (Grant's personal E.164 number)
   - `NOTIFY_TO_EMAIL`
   - `RESEND_API_KEY` (preferred), **or** `EMAIL_WEBHOOK_URL`, **or** `SMTP_*` (covers Amber, Mirra and the AI Receptionist). Optional `RESEND_FROM_EMAIL` overrides `NOTIFY_FROM_EMAIL` for Resend.
   - `PUBLIC_BASE_URL` = `https://<service>.onrender.com`
   - `LEADS_READ_TOKEN` if a follow-up assistant should call `GET /mirra/leads` and `GET /adi/leads`. Optional `DSS_LEADS_READ_TOKEN` and `FORMULA_JON_LEADS_READ_TOKEN` split those endpoints. Optional `DSS_XAI_WEBHOOK_SECRET` overrides `XAI_WEBHOOK_SECRET` for DSS calls. Optional `DSS_*`, `FORMULA_JON_*` and `RECEPTIONIST_*` copies of `NOTIFY_FROM_EMAIL`, `EMAIL_WEBHOOK_URL` and `SMTP_*`. Optional `RECEPTIONIST_ADMIN_COPY_EMAIL`. See `.env.example`.
   - Optional: `XAI_CHAT_MODEL`, `MIRRA_REASONING_EFFORT`, `MIRRA_ALLOWED_ORIGINS`
   - Optional, for ADI: `ADI_NOTIFY_TO_EMAIL` (default `info@formulajondrivingschool.co.uk`), `ADI_NOTIFY_BCC_EMAIL` (default `NOTIFY_TO_EMAIL`), `ADI_ALLOWED_ORIGINS`, `ADI_ALLOW_LOCALHOST`, `ADI_DUALCONTROL_FORM_KEY` (secret; unset skips the DualControl copy), `ADI_DUALCONTROL_API_BASE` (default `https://adiapp-backend.onrender.com/api`)
   - Formula Jon voice, when the 01737 number exists: `FORMULA_JON_TWILIO_NUMBER`. Optional: `FORMULA_JON_AGENT_NAME` (default Amber Light), `FORMULA_JON_TRANSFER_NUMBER` (default `+447790779687`), `FORMULA_JON_NOTIFY_TO_EMAIL`, `FORMULA_JON_NOTIFY_BCC_EMAIL`, `FORMULA_JON_WEBHOOK_SECRET` (only if registration returns a second signing secret), `FORMULA_JON_DUALCONTROL_FORM_KEY` (unset reuses `ADI_DUALCONTROL_FORM_KEY`; empty turns the voice copy off)
   - Optional, for Mirra only: `MIRRA_NOTIFY_TO_EMAIL`, `MIRRA_NOTIFY_BCC_EMAIL`
4. Confirm `GET https://<service>.onrender.com/health` returns `ok: true`.

## Twilio Elastic SIP Trunk

1. Twilio Console → **Voice → Elastic SIP Trunking → create a trunk**.
2. **Origination** → add URI:  
   `sip:+442081941993@sip.voice.x.ai;transport=tls`
3. Assign phone number **+442081941993** to the trunk.
4. If Amber will transfer mid-call, enable **call transfer** on the trunk.
5. Note Twilio's SIP signalling IP ranges if you use `allowed_addresses` when registering with xAI ([Twilio SIP IP addresses](https://www.twilio.com/docs/sip-trunking/ip-addresses)).

## Register the number with xAI

After the Render URL is live:

```bash
export XAI_API_KEY=xai-...
export PUBLIC_BASE_URL=https://dss-voice-agent.onrender.com
# Optional IP allowlist for Twilio signalling:
# export TWILIO_SIP_CIDRS="54.172.60.0/23,34.203.250.0/23"
./scripts/register-phone.sh
```

Equivalent curl:

```bash
curl -X POST "https://api.x.ai/v2/phone-numbers" \
  -H "Authorization: Bearer $XAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "origin": "byo_trunk",
    "name": "Driving School Solutions — Amber",
    "phone_number": "+442081941993",
    "webhook": {
      "name": "Amber incoming",
      "url": "https://dss-voice-agent.onrender.com/webhooks/xai/incoming"
    }
  }'
```

The create response includes `webhook.dispatch_signing_secret` (**once only**). Put it in Render as `XAI_WEBHOOK_SECRET`.

List / delete later:

```bash
curl "https://api.x.ai/v2/phone-numbers" -H "Authorization: Bearer $XAI_API_KEY"
curl -X DELETE "https://api.x.ai/v2/phone-numbers/phone_abc123" \
  -H "Authorization: Bearer $XAI_API_KEY"
```

Docs: [SIP Phone Calls](https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech/sip)

## Amber behaviour

- British English, no emoji.
- Prices she may quote (and no others):
  - 5-page website £299.99 (normally £599.99; offer ends 28 February 2027)
  - SEO Starter £129.99 / Growth £179.99
  - DualControl Starter free / DC Pro £11.99 / Franchise £13.99 + £9.99 per extra instructor
  - Plus local SEO, GBP, social, reviews, hosting, AI Voice Receptionist
- Tools: `save_lead`, `book_callback`, `leave_message`, `transfer_to_grant` → `POST /v1/realtime/calls/{call_id}/refer` with `tel:{GRANT_TRANSFER_NUMBER}`.
- Opening hours: Monday to Friday, 9am to 5pm, Europe/London. Closed at weekends and on England and Wales bank holidays. `transfer_to_grant` is refused outside those hours. Holiday dates come from [https://www.gov.uk/bank-holidays.json](https://www.gov.uk/bank-holidays.json), cached at `$DATA_DIR/bank-holidays.json`. If the feed and that cache are both unavailable, a list bundled in the image (2026–2028) is used, so a feed outage does not open the office on a bank holiday. Another school can pass its own hours and GOV.UK division later.
- One-off closures (Christmas and anything added later) live in `src/office-closures.json`. Each entry has a reason, an inclusive local start, an exclusive reopening time, when to start mentioning it, and the sentence Amber should say. During a closure she will not transfer; she offers a message or a callback. The first entry closes the office from 00:00 on 24 December 2026 until 09:00 on 4 January 2027, and she mentions it from 10 December.

Default voice: `eve` (`XAI_VOICE`). Other built-ins include `ara`, `luna`, `iris`, `celeste` (`GET /v1/tts/voices`).

## Reply timing and reasoning

Every call logs `reply timing` lines per caller turn and one `reply timing summary`: counts and durations only. A turn starts when the server receives xAI's detection that the caller stopped speaking, so it excludes the time xAI takes to detect silence and the telephone network's delay to the caller's handset. It ends when audio starts playing to the caller (`signal=sip_playback`). Where that event is missing, a signal ending `_proxy` is used and reported separately.

Three optional variables set `reasoning.effort` for one line each: `DSS_VOICE_REASONING_EFFORT`, `FORMULA_JON_VOICE_REASONING_EFFORT` and `MULTI_SCHOOL_VOICE_REASONING_EFFORT`. Use `high` or `none`; unset keeps xAI's default. The logs show what this server asked for, which is not confirmation that xAI applied it.

## Email / lead storage

Amber and Mirra append JSON lines to `$DATA_DIR/dss/leads.jsonl`. Mirra lines use `source: "website_chat"`. Call summaries, including a hangup with no speech, go to `$DATA_DIR/dss/calls.jsonl` and a summary email (`Amber call summary: <number> at <time>`, London time). The summary carries the caller number, start time, duration, outcome, tool details, a short plain-English summary, and the full transcript. If a tool captured the caller's name, that name is stored on the call record so the next call from that number can greet them. Amber's greeting reads only DSS rows. On Render, `DATA_DIR=/data` is the `amber-leads` disk (see `render.yaml`), so these files survive restarts. `bank-holidays.json` stays at the root of that disk. The receptionist product does not write there.

On startup, legacy root files are copied into `dss/` and `formula-jon/` and left in place. A later restart does not duplicate lines or replace anything written into the new folders since the copy.

Those files are personal data. `DATA_RETENTION_DAYS` (default 30) is how long a legacy root line stays. `DSS_DATA_RETENTION_DAYS` and `FORMULA_JON_DATA_RETENTION_DAYS` override that for the business folders and fall back to `DATA_RETENTION_DAYS`. A line with no usable timestamp is dated the first time the purge sees it, then kept for one period. Caller-name memory uses the last call from that number: when the named line is deleted, the name and number alone are kept in that business's `caller-names.json` until the period after the most recent call, then deleted too. Each folder has its own `retention-meta.json`. The purge logs counts only.

Notification priority:

1. `RESEND_API_KEY` — POST to `https://api.resend.com/emails`. Sender is `RESEND_FROM_EMAIL` when set, otherwise `NOTIFY_FROM_EMAIL`.
2. Else `EMAIL_WEBHOOK_URL` — POST JSON `{ to, from, subject, text, record }`
3. Else SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `NOTIFY_TO_EMAIL`)
4. Else log a clear warning and keep the JSONL only

## Open questions before go-live

- Grant's personal transfer number (`GRANT_TRANSFER_NUMBER`)
- Preferred xAI voice (default `eve`; try `ara` / `luna` for a warmer female tone)
- Email delivery method (Resend, SMTP or webhook) and `NOTIFY_TO_EMAIL`
- Whether Twilio SIP CIDRs should be locked down via `sip_auth.allowed_addresses`
- Product packaging of this same stack as **AI Voice Receptionist** for ADI clients (separate numbers / prompts later)

## File tree

```
voice-agent/
├── Dockerfile
├── README.md
├── render.yaml
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── data/                 # local JSONL (gitignored contents)
├── scripts/
│   └── register-phone.sh
└── src/
    ├── index.ts          # Express: /health + webhook
    ├── config.ts
    ├── agency-facts.ts   # Prices and services shared by Amber and Mirra
    ├── amber-prompt.ts   # British English system instructions
    ├── tools.ts          # Function tool schemas
    ├── mirra-routes.ts   # /mirra/widget.js, /mirra/chat, /mirra/leads
    ├── mirra-chat.ts     # Turn limits, tool loop, price check
    ├── mirra-prompt.ts   # Mirra's instructions (embeds the shared facts)
    ├── mirra-enquiry.ts  # Tool calls into the shared lead record
    ├── mirra-guard.ts    # Origin lock, rate limit, card refusal
    ├── mirra-tools.ts    # Chat tool schemas
    ├── mirra-widget.ts   # Mirra's colours and face on the shared bubble
    ├── chat-widget.ts    # Shared shadow-DOM bubble
    ├── adi-routes.ts     # /adi/widget.js, /adi/chat, /adi/leads, /adi/preview
    ├── adi-facts.ts      # Formula Jon facts and the price check
    ├── adi-prompt.ts     # ADI's instructions
    ├── adi-tools.ts      # Pupil enquiry tools
    ├── adi-enquiry.ts    # ADI lines in the shared lead file
    ├── adi-widget.ts     # ADI's colours, type and cap
    ├── adi-preview.ts    # Local preview page
    ├── mirra-xai.ts      # xAI Responses API client
    ├── call-session.ts   # Realtime WebSocket + tool handlers + end-of-call summary
    ├── call-context.ts   # Per-call caller-ID and returning-caller lines
    ├── call-summary.ts   # Summary text, email body, xAI fallback
    ├── caller-number.ts  # SIP/TEL From header → E.164
    ├── caller-memory.ts  # Previous name for this number
    ├── retention.ts      # Delete personal data older than DATA_RETENTION_DAYS
    ├── data-lock.ts      # Serialise JSONL appends with the purge rewrite
    ├── transcript.ts     # Caller and Amber transcript
    ├── london-time.ts    # UK clock and zoned date
    ├── opening-hours.ts  # Per-school hours, open/closed line
    ├── office-closures.ts # One-off closure periods
    ├── office-closures.json # Christmas and later shutdowns, no code change to add one
    ├── voice-client.ts   # Pick Amber or Formula Jon from the SIP To number
    ├── formula-jon-prompt.ts # Formula Jon voice instructions and greeting
    ├── formula-jon-tools.ts  # save_enquiry, transfer_to_jon, end_call
    ├── formula-jon-call.ts   # Enquiry save, refer, hangup
    ├── formula-jon-store.ts  # Separate lead, call and name files
    ├── bank-holidays.ts  # GOV.UK feed, disk cache, bundled fallback
    ├── bank-holidays-fallback.ts # England and Wales, Scotland, Northern Ireland, 2026–2028
    ├── webhook-verify.ts # Standard Webhooks / Svix verify
    └── notify.ts         # JSONL + email
```
