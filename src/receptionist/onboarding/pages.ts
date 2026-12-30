import type express from "express";
import { encryptSecret } from "../db/crypto.js";
import { formatClientDetails } from "../clients/contact-details.js";
import { parseFacts, WEEKDAYS, type Weekday } from "../clients/facts.js";
import { insertScriptVersion } from "../clients/repo.js";
import { transitionClient } from "../clients/state.js";
import { receptionistConfig } from "../config.js";
import { formatMonthlyPrice, planByKey } from "../plans.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { renderClientScript, renderGreeting } from "../script/render.js";
import { enqueueScan, scanStatus } from "../scan/job.js";
import { blockingChecks, prefillFromFacts, type OnboardingDraft } from "../scan/prefill.js";
import type { KeptFact } from "../scan/rules.js";
import { checkScanUrl } from "../scan/url-safety.js";
import { provisionAndTest } from "../provisioning/resume.js";
import { cardLink, checkOnboardingTrial, normaliseFullPostcode, TRIAL_RULE, trialHoldLabel } from "../stripe/trial.js";
import { sendContinuePage, escapeHtml, sendAmberPage, type AmberOnboardingStep, type AmberPageOptions } from "../web/html.js";
import { consumeMagicLink, csrfMatches, csrfToken, readClientSession, writeSessionCookie, type ClientSession } from "./session.js";

const END = (tag: string) => "<" + "/" + tag + ">";
const LESSONS = [
  ["manual", "Manual"],
  ["automatic", "Automatic"],
  ["intensive", "Intensive"],
  ["refresher", "Refresher"],
  ["pass_plus", "Pass Plus"],
  ["motorway", "Motorway"],
] as const;

type Draft = OnboardingDraft & {
  no_website?: boolean;
  contact_name?: string;
  contact_email?: string;
  contact_mobile?: string;
  school_postcode?: string;
  assistant_name?: string;
  uses_dualcontrol?: boolean;
  dualcontrol_key?: string;
  confirmed?: string[];
};

export async function handleMagicLink(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (req.method !== "POST") {
    sendContinuePage(res, `/amber/magic?t=${encodeURIComponent(token)}`, "Continue to set-up");
    return;
  }
  const opened = await consumeMagicLink(runtime.pool, token, runtime.now?.() ?? new Date());
  if (!opened.ok) {
    send(res, 400, "This link has expired", "<p>This set-up link has already been used or has expired. Use the latest link in your email.</p>");
    return;
  }
  writeSessionCookie(res, opened.sessionId);
  res.redirect(302, "/amber/onboarding/website");
}

export async function handleOnboarding(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const session = await readClientSession(runtime.pool, req, runtime.now?.() ?? new Date());
  if (!session) {
    send(res, 401, "Use your set-up link", "<p>Open the set-up link in your email.</p>");
    return;
  }
  const path = req.path;
  if (path.endsWith("/website")) return website(req, res, runtime, session);
  if (path.endsWith("/scan")) return progress(req, res, runtime, session);
  if (path.endsWith("/review")) return review(req, res, runtime, session);
  if (path.endsWith("/submit")) return submit(req, res, runtime, session);
  return details(req, res, runtime, session);
}

/** A finished crawl with no saved facts is an empty scan, even when the status is done. */
export function scanProgressMessage(status: string, savedFacts: number): string {
  const finished = ["done", "partial", "failed", "blocked"].includes(status);
  if (!finished) return "This usually takes one to three minutes.";
  if (status === "done" && savedFacts > 0) return "We read your website. Please check the details.";
  return "We couldn't read enough from your website, so please fill in your details below.";
}

/** ONBOARDING_ETA_TEXT may or may not start with "usually". */
function readySentence(): string {
  const eta = receptionistConfig.onboardingEtaText.replace(/^usually\s+/i, "");
  return `Your receptionist is usually ready ${escapeHtml(eta)}.`;
}

async function website(req: express.Request, res: express.Response, runtime: ReceptionistRuntime, session: ClientSession): Promise<void> {
  const draft = await loadDraft(runtime, session.clientId);
  let error = "";
  if (req.method === "POST") {
    if (!csrfMatches(session.csrfSecret, String(req.body?.csrf ?? ""))) {
      send(res, 400, "Please try again", "<p>The form expired. Go back and try again.</p>", { step: "website" });
      return;
    }
    const gbp = String(req.body?.gbp_url ?? "").trim();
    if (req.body?.choice === "skip") {
      draft.no_website = true;
      if (gbp) draft.gbp_url = gbp;
      await saveDraft(runtime, session.clientId, draft);
      res.redirect(303, "/amber/onboarding");
      return;
    }
    const checked = await checkScanUrl(String(req.body?.website_url ?? ""));
    if (!checked.ok) error = "Enter a public website address, starting with https.";
    else {
      draft.website_url = checked.url.href;
      if (gbp) draft.gbp_url = gbp;
      await saveDraft(runtime, session.clientId, draft);
      await runtime.pool.query(
        "update clients set website_url = $2, gbp_url = coalesce($3, gbp_url), updated_at = now() where id = $1",
        [session.clientId, checked.url.href, gbp || null],
      );
      const queued = await enqueueScan(
        runtime.pool,
        { clientId: session.clientId, startUrl: checked.url.href, now: runtime.now?.() },
        runtime.scan,
      );
      if (!queued.started) error = "This school has already used its scans. You can type your details instead.";
      else {
        res.redirect(303, `/amber/onboarding/scan?id=${encodeURIComponent(queued.id)}`);
        return;
      }
    }
  }
  const token = csrfToken(session.csrfSecret);
  send(res, 200, "Your school's website", [
    "<p>AI Call Assist can read your public website and fill in the form. You still check every detail. Nothing is used until you confirm it. Your receptionist answers your pupils. DualControl copying, if you use it, needs a Pro or Franchise plan.</p>",
    error ? `<p class="error">${escapeHtml(error)}</p>` : "",
    formOpen("/amber/onboarding/website", token),
    labelled("website_url", "What is your driving school's website address?", "url", draft.website_url ?? ""),
    labelled("gbp_url", "Google Business Profile link, if you have one", "url", draft.gbp_url ?? ""),
    "<p>We store that link for our records. We do not read Google pages.</p>",
    `<button type="submit" name="choice" value="scan">Scan my website</button>${END("form")}`,
    formOpen("/amber/onboarding/website", token),
    `<button class="secondary" type="submit" name="choice" value="skip">I don't have a website, I'll type my details</button>${END("form")}`,
  ].join(""), { step: "website" });
}

async function progress(req: express.Request, res: express.Response, runtime: ReceptionistRuntime, session: ClientSession): Promise<void> {
  const id = typeof req.query.id === "string" ? req.query.id : "";
  const status = id ? await scanStatus(runtime.pool, session.clientId, id) : undefined;
  if (!status) {
    send(res, 404, "Scan", "<p>That scan was not found.</p>", { step: "website" });
    return;
  }
  const finished = ["done", "partial", "failed", "blocked"].includes(status.status);
  let savedFacts = 0;
  if (finished) {
    await fillDraftFromScan(runtime, session.clientId, id);
    const counted = await runtime.pool.query<{ n: number }>(
      "select count(*)::int as n from scan_facts where scan_run_id = $1 and client_id = $2",
      [id, session.clientId],
    );
    savedFacts = counted.rows[0]?.n ?? 0;
  }
  const message = scanProgressMessage(status.status, savedFacts);
  send(
    res,
    200,
    "Reading your website",
    [
      `<p>${escapeHtml(message)}</p>`,
      `<p><a href="/amber/onboarding">Skip and type my details</a></p>`,
      finished ? `<p><a href="/amber/onboarding">Continue to your details</a></p>` : `<p><a href="/amber/onboarding/scan?id=${escapeHtml(id)}">Refresh</a></p>`,
    ].join(""),
    { step: "website", headHtml: finished ? "" : `<meta http-equiv="refresh" content="3">` },
  );
}

async function details(req: express.Request, res: express.Response, runtime: ReceptionistRuntime, session: ClientSession): Promise<void> {
  const draft = await loadDraft(runtime, session.clientId);
  if (!draft.website_url && !draft.no_website) {
    res.redirect(302, "/amber/onboarding/website");
    return;
  }
  let errors: Record<string, string> = {};
  const needsPostcode = await isCardTrial(runtime, session.clientId);
  if (req.method === "POST") {
    if (!csrfMatches(session.csrfSecret, String(req.body?.csrf ?? ""))) {
      send(res, 400, "Please try again", "<p>The form expired. Go back and try again.</p>", { step: "details" });
      return;
    }
    applyBody(draft, req.body ?? {});
    draft.confirmed = [...confirmed(req.body)];
    if (draft.dualcontrol_key) {
      await runtime.pool.query(
        "update clients set dualcontrol_form_key_enc = $2, dualcontrol_linked = $3, updated_at = now() where id = $1",
        [session.clientId, encryptSecret(draft.dualcontrol_key, runtime.encryptionKey), Boolean(draft.uses_dualcontrol)],
      );
    }
    await saveDraft(runtime, session.clientId, draft);
    if (req.body?.go === "review") {
      const parsed = parseFacts(buildFacts(draft), { reservedNames: receptionistConfig.reservedAssistantNames });
      if (!parsed.ok) errors = parsed.errors;
      if (blockingChecks(draft, confirmed(req.body)).length) errors.checks = "Please check the details we found on your website.";
      if (needsPostcode && !normaliseFullPostcode(draft.school_postcode)) {
        errors.school_postcode = "Enter your school's full postcode, for example SM1 4DP.";
      }
      if (Object.keys(errors).length === 0) {
        res.redirect(303, "/amber/onboarding/review");
        return;
      }
    }
  }
  send(res, 200, "Your details", formHtml(draft, errors, csrfToken(session.csrfSecret), runtime.now?.() ?? new Date(), needsPostcode), { step: "details" });
}

async function isCardTrial(runtime: ReceptionistRuntime, clientId: string): Promise<boolean> {
  const row = await runtime.pool.query<{ trial_card_required: boolean | null }>("select trial_card_required from clients where id = $1", [clientId]);
  return row.rows[0]?.trial_card_required === true;
}

async function review(req: express.Request, res: express.Response, runtime: ReceptionistRuntime, session: ClientSession): Promise<void> {
  const draft = await loadDraft(runtime, session.clientId);
  const client = await runtime.pool.query<{ plan: string }>("select plan from clients where id = $1", [session.clientId]);
  const plan = planByKey(client.rows[0]?.plan ?? "");
  const greeting = renderGreeting({
    schoolName: draft.school_name || "your school",
    assistantName: draft.assistant_name || "Amber",
    now: runtime.now?.() ?? new Date(),
  });
  const prices = (draft.prices ?? []).map((price) => `<li>${escapeHtml(price.label)}: £${(price.amount_pence / 100).toFixed(2)}</li>`).join("");
  const sources = draft.checks
    .map((check) => `<li>${escapeHtml(fieldLabel(check.field))}: ${escapeHtml(check.note)}${check.sourceUrl ? ` <a href="${escapeHtml(check.sourceUrl)}">View source</a>` : ""}</li>`)
    .join("");
  const areas = (draft.areas ?? []).map((area) => `<li>${escapeHtml(area)}</li>`).join("");
  const hours = WEEKDAYS.map((day) => `<li>${weekdayLabel(day)}: ${escapeHtml(hoursSummary(draft, day))}</li>`).join("");
  const dual = draft.uses_dualcontrol
    ? "You asked to copy enquiries to DualControl. That needs a DualControl Pro or Franchise plan."
    : "Email is always used. DualControl is optional and needs a Pro or Franchise plan. A Starter plan does not stop the email.";
  send(res, 200, "Check these details", [
    `<p>${escapeHtml(greeting.line)}</p>`,
    `<p>Plan: ${escapeHtml(plan?.label ?? "")}, ${escapeHtml(plan ? formatMonthlyPrice(plan.pricePence) : "")}. There is no set-up fee, and no VAT is added.</p>`,
    `<p>Enquiries go to ${escapeHtml((draft.notify_emails ?? []).join(", "))}. ${escapeHtml(dual)}</p>`,
    `<ul>${formatClientDetails({
      contactName: draft.contact_name,
      schoolName: draft.school_name,
      contactMobile: draft.contact_mobile,
      contactEmail: draft.contact_email,
      websiteUrl: draft.no_website ? "" : draft.website_url,
      gbpUrl: draft.gbp_url,
    })
      .split("\n")
      .map((line) => `<li>${escapeHtml(line)}</li>`)
      .join("")}</ul>`,
    `<p>Transfer number: ${escapeHtml(draft.transfer_number || "None")}</p>`,
    `<h2>Areas covered</h2><ul>${areas || "<li>None listed.</li>"}</ul>`,
    `<h2>Opening hours</h2><ul>${hours}</ul>`,
    `<ul>${prices || "<li>No prices confirmed. The receptionist will not quote a price.</li>"}</ul>`,
    sources ? `<h2>Details found on your website</h2><ul>${sources}</ul>` : "",
    `<p><a href="/amber/onboarding">Change something</a></p>`,
    formOpen("/amber/onboarding/submit", csrfToken(session.csrfSecret)),
    `<label for="prices_confirmed"><input id="prices_confirmed" type="checkbox" name="prices_confirmed" value="yes"> I confirm these prices</label>`,
    `<label for="terms_accepted"><input id="terms_accepted" type="checkbox" name="terms_accepted" value="yes"> I accept the terms</label>`,
    `<button type="submit">Confirm and submit</button>${END("form")}`,
  ].join(""), { step: "review" });
}

const ALREADY_SUBMITTED = new Set(["details_submitted", "provisioning", "testing", "awaiting_approval", "active"]);

async function submit(req: express.Request, res: express.Response, runtime: ReceptionistRuntime, session: ClientSession): Promise<void> {
  if (!csrfMatches(session.csrfSecret, String(req.body?.csrf ?? ""))) {
    send(res, 400, "Please try again", "<p>The form expired. Go back and try again.</p>", { step: "review" });
    return;
  }
  const current = await runtime.pool.query<{ status: string }>("select status from clients where id = $1", [session.clientId]);
  if (ALREADY_SUBMITTED.has(current.rows[0]?.status ?? "")) {
    finishSubmit(res);
    return;
  }
  const draft = await loadDraft(runtime, session.clientId);
  if (req.body?.prices_confirmed !== "yes" || req.body?.terms_accepted !== "yes") {
    send(res, 400, "Check these details", `<p>Tick to confirm the prices and the terms.</p><p><a href="/amber/onboarding/review">Back</a></p>`, { step: "review" });
    return;
  }
  const parsed = parseFacts(buildFacts(draft), { reservedNames: receptionistConfig.reservedAssistantNames });
  const postcodeMissing = (await isCardTrial(runtime, session.clientId)) && !normaliseFullPostcode(draft.school_postcode);
  if (!parsed.ok || postcodeMissing || blockingChecks(draft, new Set(draft.confirmed ?? [])).length > 0) {
    send(res, 400, "Check these details", `<p>Some details still need attention.</p><p><a href="/amber/onboarding">Change something</a></p>`, { step: "review" });
    return;
  }
  const key = draft.dualcontrol_key?.trim() ?? "";
  await runtime.pool.query(
    `update clients set school_name = $2, contact_name = $3, contact_email = $4, contact_mobile = $5, assistant_name = $6,
       notify_emails = $7, facts = $8::jsonb, website_url = $9, gbp_url = $10, no_website = $11,
       transfer_number = $12, dualcontrol_linked = $13, dualcontrol_form_key_enc = $14, updated_at = now()
     where id = $1`,
    [
      session.clientId,
      parsed.facts.school_name,
      parsed.facts.contact_name,
      parsed.facts.contact_email,
      parsed.facts.contact_mobile,
      parsed.facts.assistant_name,
      parsed.facts.notify_emails,
      JSON.stringify(parsed.facts),
      parsed.facts.website_url ?? null,
      parsed.facts.gbp_url ?? null,
      Boolean(draft.no_website),
      parsed.facts.transfer_number ?? null,
      parsed.facts.uses_dualcontrol,
      key ? encryptSecret(key, runtime.encryptionKey) : null,
    ],
  );
  if (await blockRepeatTrial(runtime, session.clientId, parsed.facts.website_url, parsed.facts.contact_mobile, parsed.facts.school_name, draft.school_postcode)) {
    send(
      res,
      200,
      "A second free trial is not available",
      [
        `<p>This school has already had an AI Call Assist free trial, so a second one cannot be started. Your card has not been charged and the trial has been cancelled. ${TRIAL_RULE}</p>`,
        cardLink()
          ? `<p>You can take a paid plan with no trial: <a href="${escapeHtml(cardLink())}">choose a plan</a>.</p>`
          : "<p>You can take a paid plan from the pricing page.</p>",
      ].join(""),
      { step: "review" },
    );
    return;
  }
  const script = renderClientScript(parsed.facts, runtime.now?.() ?? new Date());
  await insertScriptVersion(runtime.pool, {
    clientId: session.clientId,
    greeting: script.greeting,
    instructions: script.instructions,
    keyterms: script.keyterms,
    facts: parsed.facts,
  });
  await markScanActions(runtime, session.clientId, draft);
  await transitionClient(runtime.pool, { clientId: session.clientId, to: "details_submitted", actor: `adi:${session.clientId}` });
  await notifyGrantOfOnboarding(runtime, session.clientId, parsed.facts);
  try {
    await provisionAndTest(runtime.pool, session.clientId, {
      encryptionKey: runtime.encryptionKey,
      now: runtime.now,
      sendMail: runtime.sendMail,
      provider: runtime.provisioning?.provider,
      registrar: runtime.provisioning?.registrar,
      config: runtime.provisioning?.config,
    });
  } catch (err) {
    console.error("[provisioning]", err instanceof Error ? err.message : "error");
  }
  finishSubmit(res);
}

/**
 * A card-backed trial only. If another school's trial already used this website or mobile, cancel the
 * subscription before it converts, stop provisioning, and tell the school and Grant. Returns true if blocked.
 */
async function blockRepeatTrial(
  runtime: ReceptionistRuntime,
  clientId: string,
  website: string | undefined,
  mobile: string | undefined,
  schoolName?: string,
  postcode?: string,
): Promise<boolean> {
  const found = await runtime.pool.query<{
    trial_card_required: boolean;
    stripe_subscription_id: string | null;
    contact_email: string;
    school_name: string | null;
  }>("select trial_card_required, stripe_subscription_id, contact_email, school_name from clients where id = $1", [clientId]);
  const row = found.rows[0];
  if (!row?.trial_card_required) return false;
  const reason = await checkOnboardingTrial(runtime.pool, clientId, { website, mobile, name: schoolName, postcode: normaliseFullPostcode(postcode) });
  if (!reason) return false;

  let cancelled = false;
  if (runtime.stripe && row.stripe_subscription_id) {
    await runtime.stripe.cancelSubscription(row.stripe_subscription_id);
    cancelled = true;
  }
  await runtime.pool.query("update clients set trial_blocked_reason = $2, updated_at = now() where id = $1", [clientId, reason]);
  await runtime.pool.query(
    `insert into audit_log (actor, action, client_id, meta) values ('system', 'card_trial_blocked', $1, $2::jsonb)`,
    [clientId, JSON.stringify({ reason, stage: "onboarding", subscription_cancelled: cancelled })],
  );
  try {
    await transitionClient(runtime.pool, { clientId, to: "closed", actor: "system", meta: { reason: "repeat_trial" } });
  } catch (err) {
    console.error("[onboarding]", err instanceof Error ? err.message : "error");
  }
  if (runtime.sendMail) {
    const link = cardLink();
    const school = row.school_name || "your school";
    const grant = receptionistConfig.adminFallbackEmail;
    try {
      await runtime.sendMail({
        to: row.contact_email,
        subject: "AI Call Assist free trial",
        text: [
          `This school has already had an AI Call Assist free trial, so a second one cannot be started for ${school}. Your card has not been charged and the trial has been cancelled. ${TRIAL_RULE}`,
          link ? `You can take a paid plan with no trial here:\n\n${link}` : "You can take a paid plan from the pricing page.",
        ].join("\n\n"),
      });
      if (grant) {
        await runtime.sendMail({
          to: grant,
          subject: "AI Call Assist repeat trial blocked",
          text: [
            `A card-backed free trial was blocked at set-up because the ${reason} matches an earlier trial.`,
            cancelled ? "The subscription was cancelled before any charge." : "The subscription could not be cancelled from here. Please cancel it in Stripe.",
            `Number hold if one had been assigned: ${trialHoldLabel()}.`,
            "",
            `Client: ${clientId}`,
          ].join("\n"),
        });
      }
    } catch (err) {
      console.error("[onboarding]", err instanceof Error ? err.message : "error");
    }
  }
  return true;
}

function finishSubmit(res: express.Response): void {
  const thanks = receptionistConfig.wpThankYouUrl;
  if (!thanks) {
    send(res, 200, "Thank you", `<p>Your details are saved. ${readySentence()}</p>`, { step: "done" });
    return;
  }
  res.redirect(303, thanks);
}

function formHtml(draft: Draft, errors: Record<string, string>, token: string, now: Date, needsPostcode = false): string {
  const greeting = renderGreeting({
    schoolName: draft.school_name || "your school",
    assistantName: draft.assistant_name || "your receptionist",
    now,
  });
  const lessons = LESSONS.map(([key, label]) => {
    const on = draft.lesson_types?.[key] ? " checked" : "";
    return `<label><input type="checkbox" name="lesson_${key}" value="yes"${on}> ${label}</label>`;
  }).join("");
  const hours = WEEKDAYS.map((day) => {
    const value = hoursOf(draft, day);
    const closed = value?.closed !== false ? " checked" : "";
    return `<fieldset><legend>${day}</legend><label>Closed <input type="checkbox" name="closed_${day}" value="yes"${closed}></label>
<label for="open_${day}">Opens</label><input id="open_${day}" name="open_${day}" value="${escapeHtml(value?.open ?? "09:00")}">
<label for="close_${day}">Closes</label><input id="close_${day}" name="close_${day}" value="${escapeHtml(value?.close ?? "17:00")}">${END("fieldset")}`;
  }).join("");
  const checks = draft.checks
    .map((check) => {
      const label = fieldLabel(check.field);
      const must = check.confidence === "low" || check.flag;
      const box = must ? ` <label><input type="checkbox" name="checked" value="${escapeHtml(check.field)}"> I have checked ${escapeHtml(label)}</label>` : "";
      const link = check.sourceUrl ? ` <a href="${escapeHtml(check.sourceUrl)}">View source</a>` : "";
      return `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(check.note)}${box}${link}</p>`;
    })
    .join("");
  return [
    `<p>${escapeHtml(greeting.line)}</p>`,
    `<p>${readySentence()}</p>`,
    err(errors, "checks"),
    checks,
    formOpen("/amber/onboarding", token),
    labelled("school_name", "School name", "text", draft.school_name ?? "", true),
    err(errors, "school_name"),
    needsPostcode ? labelled("school_postcode", "School postcode", "text", draft.school_postcode ?? "", true) : "",
    needsPostcode ? err(errors, "school_postcode") : "",
    labelled("contact_name", "Your name", "text", draft.contact_name ?? "", true),
    err(errors, "contact_name"),
    labelled("contact_email", "Email", "email", draft.contact_email ?? "", true),
    err(errors, "contact_email"),
    labelled("contact_mobile", "Mobile number", "tel", draft.contact_mobile ?? "", true),
    err(errors, "contact_mobile"),
    labelled("assistant_name", "Receptionist name", "text", draft.assistant_name ?? "", true),
    "<p>2 to 20 letters. The greeting always says this is an AI receptionist.</p>",
    err(errors, "assistant_name"),
    `<label for="areas">Areas covered, one per line</label><textarea id="areas" name="areas" required>${escapeHtml((draft.areas ?? []).join("\n"))}</textarea>`,
    err(errors, "areas"),
    `<fieldset><legend>Lesson types</legend>${lessons}${END("fieldset")}`,
    err(errors, "lesson_types"),
    labelled("price_label", "A price label", "text", draft.prices?.[0]?.label ?? ""),
    labelled("price_amount", "Amount in pounds", "text", draft.prices?.[0] ? (draft.prices[0].amount_pence / 100).toFixed(2) : ""),
    hours,
    labelled("transfer_number", "Transfer number", "text", draft.transfer_number ?? ""),
    err(errors, "transfer_number"),
    labelled("notify_emails", "Email addresses for enquiries", "text", (draft.notify_emails ?? []).join(", ")),
    err(errors, "notify_emails"),
    `<label for="instructors">Instructor names, one per line</label><textarea id="instructors" name="instructors">${escapeHtml((draft.instructors ?? []).join("\n"))}</textarea>`,
    `<label><input type="checkbox" name="uses_dualcontrol" value="yes"${draft.uses_dualcontrol ? " checked" : ""}> Copy enquiries to DualControl</label>`,
    "<p>DualControl copying needs a DualControl Pro or Franchise plan. A Starter plan does not stop the email.</p>",
    labelled("dualcontrol_key", "DualControl form key, if you have one", "text", ""),
    `<button class="secondary" type="submit" name="go" value="save">Save draft</button>`,
    `<button type="submit" name="go" value="review">Check these details</button>${END("form")}`,
  ].join("");
}

function applyBody(draft: Draft, body: Record<string, unknown>): void {
  draft.school_name = String(body.school_name ?? "");
  if (body.school_postcode !== undefined) draft.school_postcode = String(body.school_postcode).trim().slice(0, 12);
  draft.contact_name = String(body.contact_name ?? "");
  draft.contact_email = String(body.contact_email ?? "");
  draft.contact_mobile = String(body.contact_mobile ?? "");
  draft.assistant_name = String(body.assistant_name ?? "");
  draft.areas = String(body.areas ?? "").split(/\n/).map((line) => line.trim()).filter(Boolean);
  draft.lesson_types = { manual: false, automatic: false, intensive: false, refresher: false, pass_plus: false, motorway: false };
  for (const [key] of LESSONS) if (body[`lesson_${key}`] === "yes") draft.lesson_types[key] = true;
  const label = String(body.price_label ?? "").trim();
  const amount = String(body.price_amount ?? "").trim();
  if (label && amount && Number.isFinite(Number(amount))) draft.prices = [{ label, amount_pence: Math.round(Number(amount) * 100) }];
  else draft.prices = [];
  const hours: Record<string, { closed: boolean; open?: string; close?: string }> = {};
  for (const day of WEEKDAYS) {
    hours[day] = body[`closed_${day}`] === "yes"
      ? { closed: true }
      : { closed: false, open: String(body[`open_${day}`] ?? "09:00"), close: String(body[`close_${day}`] ?? "17:00") };
  }
  draft.opening_hours = hours;
  draft.transfer_number = String(body.transfer_number ?? "");
  draft.notify_emails = String(body.notify_emails ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  draft.instructors = String(body.instructors ?? "").split(/\n/).map((line) => line.trim()).filter(Boolean);
  draft.uses_dualcontrol = body.uses_dualcontrol === "yes";
  if (String(body.dualcontrol_key ?? "").trim()) draft.dualcontrol_key = String(body.dualcontrol_key).trim();
}

function buildFacts(draft: Draft): Record<string, unknown> {
  return {
    school_name: draft.school_name ?? "",
    contact_name: draft.contact_name ?? "",
    contact_email: draft.contact_email ?? "",
    contact_mobile: draft.contact_mobile ?? "",
    assistant_name: draft.assistant_name ?? "",
    areas: draft.areas ?? [],
    lesson_types: draft.lesson_types ?? {},
    prices: draft.prices ?? [],
    opening_hours: draft.opening_hours ?? closedWeek(),
    transfer_number: draft.transfer_number ?? "",
    notify_emails: draft.notify_emails?.length ? draft.notify_emails : [draft.contact_email ?? ""],
    instructors: draft.instructors ?? [],
    faqs: draft.faqs ?? [],
    website_url: draft.website_url,
    gbp_url: draft.gbp_url,
    uses_dualcontrol: Boolean(draft.uses_dualcontrol),
    terms_accepted: true,
  };
}

function confirmed(body: Record<string, unknown> | undefined): Set<string> {
  const value = body?.checked;
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return new Set(list.map((item) => String(item)));
}

async function fillDraftFromScan(runtime: ReceptionistRuntime, clientId: string, scanId: string): Promise<void> {
  const draft = await loadDraft(runtime, clientId);
  if (draft.checks.length) return;
  const facts = await runtime.pool.query<{
    field: string;
    value: unknown;
    source_url: string;
    evidence: string | null;
    confidence: "high" | "medium" | "low";
    flag: string | null;
  }>("select field, value, source_url, evidence, confidence, flag from scan_facts where scan_run_id = $1 and client_id = $2", [scanId, clientId]);
  const kept: KeptFact[] = facts.rows.map((row) => ({
    field: row.field,
    value: row.value,
    sourceUrl: row.source_url,
    evidence: row.evidence ?? "",
    confidence: row.confidence,
    ...(row.flag ? { flag: row.flag } : {}),
  }));
  Object.assign(draft, prefillFromFacts(kept, draft.website_url, draft.gbp_url));
  await saveDraft(runtime, clientId, draft);
}

async function markScanActions(runtime: ReceptionistRuntime, clientId: string, draft: Draft): Promise<void> {
  const rows = await runtime.pool.query<{ id: string; field: string; value: unknown }>(
    "select id, field, value from scan_facts where client_id = $1",
    [clientId],
  );
  for (const row of rows.rows) {
    const current = JSON.stringify((draft as Record<string, unknown>)[row.field] ?? null);
    const original = JSON.stringify(row.value ?? null);
    const action = current === original ? "accepted" : "edited";
    await runtime.pool.query("update scan_facts set school_action = $2 where id = $1", [row.id, action]);
  }
}

async function loadDraft(runtime: ReceptionistRuntime, clientId: string): Promise<Draft> {
  const row = await runtime.pool.query<{
    onboarding_draft: Draft;
    contact_email: string;
    contact_name: string | null;
    contact_mobile: string | null;
    website_url: string | null;
    gbp_url: string | null;
  }>(
    "select onboarding_draft, contact_email, contact_name, contact_mobile, website_url, gbp_url from clients where id = $1",
    [clientId],
  );
  const draft = row.rows[0]?.onboarding_draft ?? { checks: [] };
  if (!draft.contact_email) draft.contact_email = row.rows[0]?.contact_email;
  if (!draft.contact_name && row.rows[0]?.contact_name) draft.contact_name = row.rows[0].contact_name ?? undefined;
  if (!draft.contact_mobile && row.rows[0]?.contact_mobile) draft.contact_mobile = row.rows[0].contact_mobile ?? undefined;
  if (!draft.website_url && row.rows[0]?.website_url) draft.website_url = row.rows[0].website_url ?? undefined;
  if (!draft.gbp_url && row.rows[0]?.gbp_url) draft.gbp_url = row.rows[0].gbp_url ?? undefined;
  if (!draft.checks) draft.checks = [];
  return draft;
}

async function notifyGrantOfOnboarding(
  runtime: ReceptionistRuntime,
  clientId: string,
  facts: { contact_name: string; school_name: string; contact_mobile: string; contact_email: string; website_url?: string; gbp_url?: string },
): Promise<void> {
  const to = receptionistConfig.adminFallbackEmail;
  if (!to || !runtime.sendMail) return;
  try {
    await runtime.sendMail({
      to,
      subject: "AI Call Assist set-up details submitted",
      text: [
        "A school has submitted its AI Call Assist set-up details.",
        "",
        formatClientDetails({
          contactName: facts.contact_name,
          schoolName: facts.school_name,
          contactMobile: facts.contact_mobile,
          contactEmail: facts.contact_email,
          websiteUrl: facts.website_url,
          gbpUrl: facts.gbp_url,
        }),
      ].join("\n"),
    });
  } catch (err) {
    console.error("[onboarding]", err instanceof Error ? err.message : "error");
  }
}

async function saveDraft(runtime: ReceptionistRuntime, clientId: string, draft: Draft): Promise<void> {
  const stored = { ...draft };
  delete stored.dualcontrol_key;
  await runtime.pool.query("update clients set onboarding_draft = $2::jsonb, updated_at = now() where id = $1", [clientId, JSON.stringify(stored)]);
}

function formOpen(action: string, token: string): string {
  return `<form method="post" action="${action}"><input type="hidden" name="csrf" value="${escapeHtml(token)}">`;
}

function labelled(id: string, label: string, type: string, value: string, required = false): string {
  return `<label for="${id}">${escapeHtml(label)}</label><input id="${id}" name="${id}" type="${type}" value="${escapeHtml(value)}"${required ? " required" : ""}>`;
}

function err(errors: Record<string, string>, key: string): string {
  return errors[key] ? `<p class="error">${escapeHtml(errors[key])}</p>` : "";
}

function hoursOf(draft: Draft, day: Weekday): { closed?: boolean; open?: string; close?: string } | undefined {
  const hours = draft.opening_hours as Record<string, { closed?: boolean; open?: string; close?: string }> | undefined;
  return hours?.[day];
}

function hoursSummary(draft: Draft, day: Weekday): string {
  const value = hoursOf(draft, day);
  if (!value || value.closed !== false) return "Closed";
  return `${value.open ?? ""} to ${value.close ?? ""}`;
}

function weekdayLabel(day: Weekday): string {
  return day.slice(0, 1).toUpperCase() + day.slice(1);
}

const FIELD_LABELS: Record<string, string> = {
  school_name: "School name",
  contact_name: "Your name",
  contact_email: "Email",
  contact_mobile: "Mobile number",
  assistant_name: "Receptionist name",
  areas: "Areas covered",
  lesson_types: "Lesson types",
  prices: "Prices",
  opening_hours: "Opening hours",
  transfer_number: "Transfer number",
  notify_emails: "Email addresses for enquiries",
  instructors: "Instructors",
  faqs: "FAQs",
  website_url: "Website",
  gbp_url: "Google Business Profile",
  phone: "Phone",
  email: "Email",
};

function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field.replace(/_/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

function closedWeek(): Record<Weekday, { closed: true }> {
  return { monday: { closed: true }, tuesday: { closed: true }, wednesday: { closed: true }, thursday: { closed: true }, friday: { closed: true }, saturday: { closed: true }, sunday: { closed: true } };
}

function send(
  res: express.Response,
  status: number,
  title: string,
  body: string,
  options: AmberPageOptions & { step?: AmberOnboardingStep } = {},
): void {
  sendAmberPage(res, status, title, body, options);
}
