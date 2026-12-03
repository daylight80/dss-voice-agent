/** The set-up pages: open the emailed link, fill in details, check them, submit. */

import crypto from "node:crypto";
import express from "express";
import { AGENCY } from "../../agency-facts.js";
import { createRateLimiter } from "../../mirra-guard.js";
import { AWAITING_CHANGES } from "../approval/decide.js";
import { WEEKDAYS } from "../clients/facts.js";
import { transition } from "../clients/state.js";
import { encryptSecret } from "../db/crypto.js";
import { formKey } from "../leads/dualcontrol.js";
import { PLANS, type PlanKey } from "../plans.js";
import { greetingBody, pounds, spokenGreeting } from "../script/render.js";
import type { BillingDeps } from "../stripe/billing.js";
import { html, Markup, sendDocument, sendPage } from "../web/html.js";
import { detailsReceived } from "../email/templates.js";
import {
  FAQ_ROWS, LESSON_TYPES, parseDraft, PRICE_ROWS, readDraft, type Details, type Draft, type Errors,
} from "./form.js";
import { consumeMagicLink, csrfMatches, readSession, startSession, type Session } from "./session.js";

export type OnboardingDeps = BillingDeps & {
  encryptionKey: Buffer;
  /** Starts the number set-up. It runs on after the page has answered. */
  onSubmitted?: (clientId: string) => void;
};

type Client = {
  id: string;
  status: string;
  plan: PlanKey;
  contact_name: string | null;
  contact_email: string;
  draft: Draft | null;
  has_key: boolean;
  /** Grant has asked for changes to details already submitted. */
  changing: boolean;
};

const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

// Fills the greeting preview as the school types. The wording comes from the same function the calls use.
const PREVIEW_SCRIPT = `
const box = document.getElementById("preview");
const school = document.getElementById("school_name");
const name = document.getElementById("assistant_name");
const draw = () => {
  box.textContent = box.dataset.template
    .replace("{school}", () => school.value.trim() || "your school")
    .replace("{name}", () => name.value.trim() || "(name)");
};
school.addEventListener("input", draw);
name.addEventListener("input", draw);
`;

function formPage(session: Session, draft: Draft, errors: Errors, hasKey: boolean, now: Date): Markup {
  const attrs = (field: string, hint?: boolean) =>
    new Markup(
      `id="${field}" name="${field}"${errors[field] ? ' aria-invalid="true"' : ""}` +
        (errors[field] || hint ? ` aria-describedby="${[hint && `${field}-hint`, errors[field] && `${field}-error`].filter(Boolean).join(" ")}"` : ""),
    );
  const error = (field: string) => errors[field] && html`<p class="error" id="${field}-error">${errors[field]}</p>`;
  const value = (field: string) => draft[field] ?? "";
  const input = (field: string, label: string, extra: string, hint?: string) => html`
<label for="${field}">${label}</label>
${hint && html`<p class="hint" id="${field}-hint">${hint}</p>`}
${error(field)}
<input ${attrs(field, Boolean(hint))} value="${value(field)}" ${new Markup(extra)}>`;
  const area = (field: string, label: string, rows: number, max: number, hint?: string, required = false) => html`
<label for="${field}">${label}</label>
${hint && html`<p class="hint" id="${field}-hint">${hint}</p>`}
${error(field)}
<textarea ${attrs(field, Boolean(hint))} rows="${rows}" maxlength="${max}" ${required && "required"}>${value(field)}</textarea>`;
  const tick = (field: string, label: string, required = false) => html`
<label class="tick"><input type="checkbox" ${attrs(field)} value="yes" ${draft[field] && "checked"} ${required && "required"}>${label}</label>`;

  /** The first few rows show; the rest open on request, or when something is in them. */
  const repeated = (total: number, shown: number, more: string, names: string[], row: (i: number) => Markup) => {
    const all = Array.from({ length: total }, (_, i) => row(i));
    const used = Array.from({ length: total - shown }, (_, i) => i + shown).some((i) =>
      names.some((name) => draft[`${name}_${i}`] || errors[`${name}_${i}`]));
    return html`${all.slice(0, shown)}<details ${used && "open"}><summary>${more}</summary>${all.slice(shown)}</details>`;
  };

  const preview = spokenGreeting(greetingBody("{school}", "{name}"), now);
  const shownPreview = preview
    .replace("{school}", () => value("school_name").trim() || "your school")
    .replace("{name}", () => value("assistant_name").trim() || "(name)");
  const problems = Object.keys(errors).length;

  return html`
${problems > 0 && html`<p class="error" role="alert">Please check the ${problems === 1 ? "field" : `${problems} fields`} marked below. Nothing you typed has been lost.</p>`}
<p>Tell us about your driving school. Your receptionist answers from what you give here, and nothing else.</p>
<form method="post" action="/amber/onboarding">
<input type="hidden" name="csrf" value="${session.csrf}">

<fieldset><legend>Your school</legend>
${input("school_name", "School name", 'required minlength="2" maxlength="80" autocomplete="organization"')}
${input("contact_name", "Your name", 'required maxlength="80" autocomplete="name"')}
${input("contact_email", "Your email address", 'required type="email" maxlength="254" autocomplete="email"')}
</fieldset>

<fieldset><legend>Your receptionist</legend>
${input("assistant_name", "Receptionist's name", 'required minlength="2" maxlength="20"',
    "2 to 20 characters: letters, spaces, hyphens and apostrophes. Please do not use another assistant's name, such as Alexa or Siri.")}
<p>Callers will hear:</p>
<p class="preview" id="preview" data-template="${preview}" aria-live="polite">${shownPreview}</p>
</fieldset>

<fieldset><legend>Lessons</legend>
${area("areas", "Areas you cover", 4, 1300, "One area on each line, up to 20.", true)}
<p>Lesson types</p>
${Object.entries(LESSON_TYPES).map(([type, label]) => tick(`lesson_${type}`, label))}
${input("other_lesson", "Other lesson type (optional)", 'maxlength="60"')}
</fieldset>

<fieldset><legend>Prices (optional)</legend>
<p class="hint">Your receptionist only quotes prices listed here. Leave them empty and it will not quote any.</p>
${repeated(PRICE_ROWS, 4, "Add more prices", ["price_label", "price_amount"], (i) => html`
${input(`price_label_${i}`, `Price ${i + 1}: what it is for`, 'maxlength="60"')}
${input(`price_amount_${i}`, `Price ${i + 1}: amount in pounds`, 'maxlength="10" inputmode="decimal"')}`)}
</fieldset>

<fieldset><legend>Opening hours</legend>
<p class="hint">These control when calls can be put through to you. Your receptionist answers day and night. Leave both times empty for a closed day.</p>
${WEEKDAYS.map((day) => html`
<div class="day" role="group" aria-label="${capital(day)}"><strong>${capital(day)}</strong>
<label>${capital(day)} opens<br><input type="time" ${attrs(`open_${day}`)} value="${value(`open_${day}`)}"></label>
<label>${capital(day)} closes<br><input type="time" ${attrs(`close_${day}`)} value="${value(`close_${day}`)}"></label>
</div>${error(`open_${day}`)}`)}
</fieldset>

<fieldset><legend>Calls and messages</legend>
${input("transfer_number", "Number to put callers through to (optional)", 'type="tel" maxlength="20" autocomplete="tel"',
    "A UK mobile, landline or 03 number. Leave empty to take messages only.")}
${input("notify_emails", "Where to email enquiries (optional)", 'maxlength="600" inputmode="email"',
    "Separate addresses with commas. Left empty, they go to your email address above.")}
</fieldset>

<fieldset><legend>Common questions (optional)</legend>
<p class="hint">Up to 10 questions pupils often ask, with your answers.</p>
${repeated(FAQ_ROWS, 2, "Add more questions", ["faq_q", "faq_a"], (i) => html`
${input(`faq_q_${i}`, `Question ${i + 1}`, 'maxlength="200"')}
${area(`faq_a_${i}`, `Answer ${i + 1}`, 3, 400)}`)}
</fieldset>

<fieldset><legend>Other details (optional)</legend>
${input("website", "Website address", 'maxlength="300" inputmode="url"')}
${input("google_profile", "Google Business Profile link", 'maxlength="300" inputmode="url"')}
<label for="dualcontrol_key">DualControl enquiry form key</label>
<p class="hint" id="dualcontrol_key-hint">${hasKey ? "A key is saved. Leave this empty to keep it." : "Only if you use DualControl: paste your website form key, or the whole Webhook address."}</p>
<input type="password" id="dualcontrol_key" name="dualcontrol_key" maxlength="300" autocomplete="off" aria-describedby="dualcontrol_key-hint">
</fieldset>

<fieldset><legend>Terms</legend>
${error("terms")}
${tick("terms", "I accept the Driving School Solutions terms of service for the AI receptionist.", true)}
</fieldset>

<button type="submit">Check these details</button>
</form>`;
}

const fingerprint = (draft: Draft) =>
  crypto.createHash("sha256").update(JSON.stringify(Object.entries(draft).sort())).digest("hex");

function reviewPage(session: Session, client: Client, draft: Draft, details: Details, etaText: string, now: Date): Markup {
  const { facts } = details;
  const plan = PLANS[client.plan];
  const lessons: string[] = facts.lessonTypes.map((type) => LESSON_TYPES[type]);
  if (facts.otherLessonType) lessons.push(facts.otherLessonType);
  const row = (term: string, text: string) => html`<dt>${term}</dt><dd>${text}</dd>`;
  return html`
<p>Please check everything before you submit.</p>
<p class="preview">${spokenGreeting(greetingBody(details.schoolName, details.assistantName), now)}</p>
<dl>
${row("School name", details.schoolName)}
${row("Your name", details.contactName)}
${row("Your email address", details.contactEmail)}
${row("Receptionist's name", details.assistantName)}
${row("Areas covered", facts.areas.join(", "))}
${row("Lesson types", lessons.join(", ") || "Not given")}
${row("Prices", facts.prices.map((p) => `${p.label}: ${pounds(p.amountPence)}`).join("\n") || "None. Your receptionist will not quote any price.")}
${row("Opening hours", WEEKDAYS.map((d) => `${capital(d)}: ${facts.hours[d] ? `${facts.hours[d].open} to ${facts.hours[d].close}` : "closed"}`).join("\n"))}
${row("Calls put through to", details.transferNumber ?? "Nobody. Your receptionist takes a message.")}
${row("Enquiries emailed to", details.notifyEmails.join(", "))}
${row("Common questions", facts.faqs.map((f) => `${f.question}\n${f.answer}`).join("\n\n") || "None")}
${row("Website", facts.website ?? "Not given")}
${row("Google Business Profile", facts.googleProfileUrl ?? "Not given")}
${row("DualControl key", client.has_key ? "Saved" : "Not given")}
${row("Your plan", `${plan.name}: ${pounds(plan.monthlyPence)} a month, ${plan.minutes} minutes. No set-up fee, no VAT.`)}
</dl>
<p>After you submit, we set up your number and test it. This is ${etaText}.</p>
<form method="post" action="/amber/onboarding/submit">
<input type="hidden" name="csrf" value="${session.csrf}">
<input type="hidden" name="seen" value="${fingerprint(draft)}">
<a class="button secondary" href="/amber/onboarding">Change something</a>
<button type="submit">Confirm and submit</button>
</form>`;
}

export function createOnboardingRouter(deps: OnboardingDeps): express.Router {
  const { pool, billing } = deps;
  const router = express.Router();
  const limiter = createRateLimiter([
    { windowMs: 60_000, max: 30 },
    { windowMs: 3_600_000, max: 200 },
  ]);
  const form = express.urlencoded({ extended: false, limit: "100kb", parameterLimit: 200 });
  const thankYouOrigin = new URL(billing.thankYouUrl).origin;

  const signInAgain = (res: express.Response) =>
    sendPage(res, 401, "Please open your set-up link",
      `Use the link we emailed you. If it has been used or has expired, email ${AGENCY.email} for a new one.`);

  const page =
    (run: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
    (req, res) => {
      const decision = limiter.allow(req.ip ?? "unknown");
      if (!decision.ok) {
        res.set("Retry-After", String(decision.retryAfterSeconds));
        sendPage(res, 429, "Please wait", "Too many requests. Try again in a few minutes.");
        return;
      }
      run(req, res).catch((err: unknown) => {
        console.error("[onboarding] page failed", (err as Error).message);
        if (!res.headersSent) sendPage(res, 500, "Something went wrong", "Please try again in a few minutes.");
      });
    };

  /** A signed-in client still filling in details; anyone else gets an explanation. */
  const signedIn = (
    run: (req: express.Request, res: express.Response, session: Session, client: Client) => Promise<void>,
  ) =>
    page(async (req, res) => {
      const session = await readSession(req, pool, billing.sessionSecret, deps.now());
      if (!session) return signInAgain(res);
      if (req.method === "POST" && !csrfMatches(session, req.body?.csrf)) {
        sendPage(res, 403, "That page had expired", "Go back, reload the page and try again.");
        return;
      }
      const result = await pool.query<Client>(
        `select id, status, plan, contact_name, contact_email, draft, dualcontrol_form_key_enc is not null as has_key,
                exists (select 1 from provisioning_steps s where s.client_id = clients.id and s.error = $2) as changing
           from clients where id = $1`,
        [session.clientId, AWAITING_CHANGES],
      );
      const client = result.rows[0];
      if (!client || (client.status !== "onboarding" && !(client.status === "provisioning" && client.changing))) {
        sendPage(res, 200, "We have your details",
          `There is nothing more to fill in. To change something, email ${AGENCY.email}.`);
        return;
      }
      await run(req, res, session, client);
    });

  const check = async (draft: Draft) => {
    const numbers = await pool.query<{ e164: string }>("select e164 from client_numbers where released_at is null");
    return parseDraft(draft, numbers.rows.map((row) => row.e164));
  };

  const prefill = (client: Client): Draft =>
    client.draft ?? { contact_name: client.contact_name ?? "", contact_email: client.contact_email };

  // Opening the link only shows a button, so an email scanner that fetches it does not use it up.
  router.get("/amber/magic", page(async (req, res) => {
    sendDocument(res, 200, "Set up your AI receptionist", html`
<p>Press continue to start filling in your details.</p>
<form method="post" action="/amber/magic">
<input type="hidden" name="t" value="${String(req.query.t ?? "").slice(0, 200)}">
<button type="submit">Continue</button>
</form>`);
  }));

  router.post("/amber/magic", form, page(async (req, res) => {
    const clientId = await consumeMagicLink(pool, String(req.body?.t ?? ""), deps.now());
    if (clientId) await startSession(res, pool, clientId, billing.sessionSecret, deps.now());
    // A used link still lets in a browser that is already signed in.
    else if (!(await readSession(req, pool, billing.sessionSecret, deps.now()))) return signInAgain(res);
    res.redirect(303, "/amber/onboarding");
  }));

  router.get("/amber/onboarding", signedIn(async (_req, res, session, client) => {
    // A saved draft is checked again, so returning to it shows what still needs fixing.
    const errors = client.draft ? (await check(client.draft)).errors : {};
    sendDocument(res, 200, "Set up your AI receptionist",
      formPage(session, prefill(client), errors, client.has_key, deps.now()), { script: PREVIEW_SCRIPT });
  }));

  router.post("/amber/onboarding", form, signedIn(async (req, res, session, client) => {
    const draft = readDraft(req.body);
    const key = formKey(String(req.body.dualcontrol_key ?? ""));
    await pool.query(
      `update clients set draft = $2::jsonb, dualcontrol_form_key_enc = coalesce($3, dualcontrol_form_key_enc),
              updated_at = now()
        where id = $1 and status = $4`,
      [client.id, JSON.stringify(draft), key ? encryptSecret(key, deps.encryptionKey) : null, client.status],
    );
    const { errors, details } = await check(draft);
    if (details) {
      res.redirect(303, "/amber/onboarding/review");
      return;
    }
    sendDocument(res, 422, "Set up your AI receptionist",
      formPage(session, draft, errors, client.has_key || Boolean(key), deps.now()), { script: PREVIEW_SCRIPT });
  }));

  router.get("/amber/onboarding/review", signedIn(async (_req, res, session, client) => {
    const draft = client.draft ?? {};
    const { details } = await check(draft);
    if (!details) {
      res.redirect(303, "/amber/onboarding");
      return;
    }
    sendDocument(res, 200, "Check these details",
      reviewPage(session, client, draft, details, billing.etaText, deps.now()), { formTargets: [thankYouOrigin] });
  }));

  router.post("/amber/onboarding/submit", form, signedIn(async (req, res, _session, client) => {
    const draft = client.draft ?? {};
    const { details } = await check(draft);
    // Changed since it was reviewed (another tab, perhaps): show it again.
    if (!details || req.body.seen !== fingerprint(draft)) {
      res.redirect(303, "/amber/onboarding/review");
      return;
    }
    await pool.query(
      `update clients set school_name = $2, contact_name = $3, contact_email = $4, assistant_name = $5,
              transfer_number = $6, notify_emails = $7, facts = $8::jsonb, terms_accepted_at = $9, updated_at = now()
        where id = $1 and status = $10`,
      [client.id, details.schoolName, details.contactName, details.contactEmail, details.assistantName,
        details.transferNumber, details.notifyEmails, JSON.stringify(details.facts), deps.now(), client.status],
    );
    // After requested changes the client is already being set up: let the script and test run again.
    const moved = client.changing
      ? Boolean((await pool.query("delete from provisioning_steps where client_id = $1 and step = 'render_script' and error = $2",
          [client.id, AWAITING_CHANGES])).rowCount)
      : await transition(pool, client.id, "details_submitted", { actor: `adi:${client.id}`, onlyFrom: ["onboarding"] });
    if (moved) {
      deps.onSubmitted?.(client.id);
      await deps
        .sendEmail({ clientId: client.id, to: details.contactEmail, ...detailsReceived(billing.etaText), copyGrant: false })
        .catch((err: unknown) => console.error("[onboarding] confirmation not sent", (err as Error).message));
    }
    if (moved && billing.notifyEmail) {
      await deps
        .sendEmail({
          clientId: client.id,
          to: billing.notifyEmail,
          subject: "Amber: details submitted",
          text: `A school has submitted its set-up details. Client id: ${client.id}`,
          copyGrant: false,
        })
        .catch((err: unknown) => console.error("[onboarding] could not tell Grant", (err as Error).message));
    }
    res.redirect(303, billing.thankYouUrl);
  }));

  return router;
}
