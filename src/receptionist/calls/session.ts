import type pg from "pg";
import { qualificationFields, qualificationForDualControl, qualificationLines } from "./qualification.js";
import type { IncomingCallMeta, JoinOptions } from "../../call-session.js";
import { joinCall } from "../../call-session.js";
import type { CallerMemory } from "../../caller-memory.js";
import { resolveToolPhone } from "../../caller-number.js";
import { callerNameFromTools, publishCallSummary, summariseTranscript } from "../../call-summary.js";
import { durationSeconds, formatLondonDateTime } from "../../london-time.js";
import { receptionistConfig } from "../config.js";
import { companionCallUrl, renderCallNotificationEmail } from "../companion/email.js";
import { sendClientPush } from "../companion/push.js";
import {
  callReasonFor,
  companionOutcome,
  needsYouCopy,
  turnsFromLines,
  upsertCallTranscriptUnlessErased,
} from "../companion/transcripts.js";
import { clientVoiceId } from "../companion/voices.js";
import { endLiveCall, publishLiveTurns, registerLiveControls, startLiveCall } from "../companion/live.js";
import {
  finishCall,
  insertCallRow,
  insertLead,
  rememberCaller,
  type ClientRow,
} from "../clients/repo.js";
import type { ApprovedScript } from "../clients/repo.js";
import type { ClientFacts } from "../clients/facts.js";
import { withTransaction } from "../db/pool.js";
import { clientOfficeOpen, CLIENT_REPLACE, greetingForCall, instructionsForCall } from "../script/render.js";
import { LIMITED_CALL_SECONDS, limitedGreetingHint, limitedInstructions } from "../script/limited.js";
import { redactUnknownPrices } from "../script/guard.js";
import { billableMinutes } from "./billing.js";
import { releaseClientSlot } from "./concurrency.js";
import { applyCallUsage, dispatchUsageAlerts, isOnTrial } from "./usage.js";
import { hangupXaiCall } from "../../hangup.js";
import { CLIENT_TOOLS } from "./tools.js";
import { isOutOfArea } from "./coverage.js";
import { isShortNoticeTest } from "./short-notice.js";
import { isUrgent, urgencyFields, urgentHeadline, urgentPush } from "./urgency.js";
import { emailLeads, handoffLead } from "../leads/handoff.js";
import { queueMail } from "../stripe/outbox.js";
import { transferToSchool } from "./transfer.js";
import { calendarSession, calendarTools, type CalendarCall } from "../calendar/call.js";

export type ClientSessionDeps = {
  pool: pg.Pool;
  client: ClientRow;
  facts: ClientFacts;
  script: ApprovedScript;
  toE164: string;
  isTest: boolean;
  /** Trial minutes or the spending limit are already used. Message only, not billed. */
  limited?: boolean;
  /** A test call on a draft script: no transfer, live view or takeover. */
  preApproval?: boolean;
  /** The school's working calendar. Left unset for limited, pre-approval and test calls. */
  calendar?: CalendarCall;
  connect?: JoinOptions["connect"];
  now?: () => Date;
  fetchImpl?: typeof fetch;
  encryptionKey?: Buffer;
  summarise?: (input: {
    transcript: string;
    details: string;
    outcome: string;
    system?: string;
  }) => Promise<{ summary: string; source: "model" | "fallback" }>;
};

export function joinClientCall(meta: IncomingCallMeta, deps: ClientSessionDeps): boolean {
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const purgeAfter = new Date(startedAt.getTime() + deps.client.retention_days * 24 * 60 * 60 * 1000);
  let callRow: Promise<string> | undefined;
  const ensureCall = (fromE164?: string) => {
    callRow ??= insertCallRow(deps.pool, {
      clientId: deps.client.id,
      xaiCallId: meta.callId,
      fromE164,
      toE164: deps.toE164,
      isTest: deps.isTest,
      startedAt,
      purgeAfter,
    });
    return callRow;
  };

  const diary =
    deps.calendar && !deps.limited && !deps.preApproval && !deps.isTest
      ? calendarSession(deps.calendar, { pool: deps.pool, facts: deps.facts, retentionDays: deps.client.retention_days, callRowId: ensureCall })
      : undefined;
  const holds = deps.calendar?.connection.add_provisional_entries === true;
  const calendarRows = (): Array<[string, string]> => {
    const held = diary?.held();
    return held ? [["Calendar", held.note]] : [];
  };

  const allowedPence = deps.facts.prices.map((price) => price.amount_pence);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const limited = deps.limited === true;
  const schoolName = deps.facts.school_name;
  const assistantName = deps.facts.assistant_name;

  // Live view is off unless the school switched it on. Nothing here may affect the call.
  const liveOn = deps.client.live_view_enabled === true && !deps.preApproval;
  const takeoverOn = liveOn && deps.client.takeover_enabled === true;
  let liveWrites: Promise<void> = Promise.resolve();
  let lastLive = "[]";
  let takenOver: Promise<Date | null> = Promise.resolve(null);
  const liveLog = (what: string) => (err: unknown) => {
    console.error(`[call ${meta.callId}] live view ${what} failed`, err instanceof Error ? err.message : "error");
  };

  // Saved on this call. The email and DualControl wait for the end, so a correction is not sent twice.
  const enquiries: Enquiry[] = [];

  return joinCall(meta, {
    connect: deps.connect,
    now: deps.now,
    profile: {
      speakerLabel: assistantName,
      voice: clientVoiceId(deps.client),
      tools: limited
        ? CLIENT_TOOLS.filter((tool) => tool.name === "leave_message")
        : deps.preApproval
          ? CLIENT_TOOLS.filter((tool) => tool.name !== "transfer_call")
          : diary
            ? [...CLIENT_TOOLS, ...calendarTools(holds)]
            : CLIENT_TOOLS,
      keyterms: deps.script.keyterms,
      replace: CLIENT_REPLACE,
      maxCallSeconds: limited ? LIMITED_CALL_SECONDS : receptionistConfig.maxCallSeconds,
      hangup: (callId, info) => hangupXaiCall(callId, fetchImpl, info),
      start: (callerNumber) => {
        void ensureCall(callerNumber).catch((err: unknown) => {
          console.error(`[call ${meta.callId}] could not store the call`, err);
        });
        if (liveOn) {
          liveWrites = liveWrites
            .then(() =>
              startLiveCall(deps.pool, {
                clientId: deps.client.id,
                callSid: meta.callId,
                callerNumber,
                startedAt,
              }),
            )
            .catch(liveLog("start"));
        }
      },
      onTurn: ({ lines, callerNumber }) => {
        if (!liveOn) return;
        const turns = turnsFromLines(
          lines.map((line) => redactUnknownPrices(line, allowedPence)),
          assistantName,
        );
        const snapshot = JSON.stringify(turns);
        if (snapshot === lastLive) return;
        lastLive = snapshot;
        liveWrites = liveWrites
          .then(() =>
            publishLiveTurns(deps.pool, {
              clientId: deps.client.id,
              callSid: meta.callId,
              callerNumber,
              turns,
              now: clock(),
            }),
          )
          .catch(liveLog("update"));
      },
      onLive: (controls) => {
        if (takeoverOn) registerLiveControls(meta.callId, controls);
      },
      onEnded: () => {
        releaseClientSlot(deps.client.id);
        if (liveOn) {
          // Last in the queue, so the row is removed after any pending update.
          takenOver = liveWrites.then(() => endLiveCall(deps.pool, meta.callId)).catch((err: unknown) => {
            liveLog("end")(err);
            return null;
          });
        }
      },
      lookupMemory: async (e164) => {
        if (deps.isTest) return undefined;
        return lookupMemory(deps.pool, deps.client.id, e164);
      },
      buildInstructions: ({ callerNumber, memory, now }) =>
        limited
          ? limitedInstructions(schoolName, assistantName)
          : instructionsForCall({
              base: deps.script.instructions,
              facts: deps.facts,
              now,
              callerNumber,
              memory,
              bankHolidays: receptionistConfig.bankHolidaysEnabled,
              availabilityOverride: deps.client.availability_override,
              ...(diary ? { calendar: { holds } } : {}),
            }),
      buildGreeting: (memory, now) =>
        limited ? limitedGreetingHint(schoolName, assistantName) : greetingForCall({ facts: deps.facts, now, memory }),
      handleTool: async ({ name, args, callerNumber, now }) => {
        if (name === "transfer_call") {
          if (deps.preApproval) {
            return { ok: false, error: "Transfers are off for this test call.", message_for_caller: "I cannot put you through, but I can take a message." };
          }
          return transferToSchool(meta.callId, deps, args, now, fetchImpl);
        }
        if (diary && name === "check_availability") return diary.checkAvailability(args, now);
        if (diary && name === "hold_provisional_slot") return diary.hold(args, callerNumber, now);
        if (name !== "save_lead" && name !== "book_callback" && name !== "leave_message") {
          return { ok: false, error: `Unknown tool: ${name}` };
        }
        const given = typeof args.phone === "string" ? args.phone : undefined;
        const phone = resolveToolPhone(given, callerNumber);
        const leadType = name === "book_callback" ? "callback" : name === "leave_message" ? "message" : "lead";
        const details = leadDetails(args);
        if (isShortNoticeTest(args, deps.facts, now)) details.short_notice_test = true;
        const outside = isOutOfArea(args, deps.facts);
        if (outside !== undefined) details.out_of_area = outside;
        const declined = outside === true && deps.facts.out_of_area_policy === "polite_decline";
        const turnedAway = details.short_notice_test === true && deps.facts.short_notice_test_policy === "decline";
        let callRowId: string | undefined;
        try {
          callRowId = await ensureCall(callerNumber);
        } catch (err) {
          console.error(`[call ${meta.callId}] could not store the call`, err);
        }
        const leadId = await insertLead(deps.pool, {
          clientId: deps.client.id,
          callRowId,
          type: leadType,
          isTest: deps.isTest,
          name: clip(args.name, 200),
          phone,
          email: clip(args.email, 320),
          details,
          purgeAfter,
        });
        diary?.noteCaller({ declined: declined || turnedAway, urgent: isUrgent(args) });
        if (diary && callRowId && leadType !== "message") {
          await diary.linkLead(callRowId, leadId).catch((err: unknown) => {
            console.error(`[call ${meta.callId}] calendar entry not linked`, err instanceof Error ? err.message : "error");
          });
        }
        if (!deps.isTest) {
          const office = clientOfficeOpen(
            now,
            deps.facts,
            receptionistConfig.bankHolidaysEnabled,
            deps.client.availability_override,
          );
          const outcome = leadType === "message" || !office.open ? "out_of_hours_message" : "enquiry";
          const callerName = clip(args.name, 200);
          const urgent = isUrgent(args);
          enquiries.push({
            leadId,
            type: leadType,
            name: callerName,
            phone,
            details,
            refused: args.consent_to_contact === false,
            callerNumber,
            when: now,
            urgent,
            outOfArea: outside === true,
          });
          const summaryBits = enquirySentence(schoolName, callerName, phone, details);
          const plain = needsYouCopy({ outcome, callerName, summary: summaryBits });
          const needs = urgent ? { ...plain, headline: urgentHeadline(callerName) } : plain;
          try {
            // Sent whatever the availability setting: an instructor on a lesson still needs this one.
            // A declined out of area call is emailed and listed, but does not buzz the phone.
            if (urgent || (!declined && (outcome === "enquiry" || outcome === "out_of_hours_message"))) {
              await sendClientPush(
                deps.pool,
                deps.client.id,
                {
                  ...withCalendarNote(
                    urgent
                      ? urgentPush(callerName, details.message ?? details.notes ?? details.interest)
                      : { title: needs.headline, body: needs.summary },
                    diary?.held()?.note,
                  ),
                  data: { leadId, callSid: meta.callId },
                },
                fetchImpl,
              ).catch((err: unknown) => {
                console.error(`[call ${meta.callId}] push failed`, err instanceof Error ? err.message : "error");
              });
            }
          } catch (err) {
            console.error(`[call ${meta.callId}] push failed after the record was saved`, err);
          }
        }
        return {
          ok: true,
          ...(phone ? { phone } : {}),
          message_for_caller: declined && !isUrgent(args)
            ? "Saved. The school does not cover that area, so do not promise a callback."
            : turnedAway && !isUrgent(args)
            ? "Saved. The school cannot take on a new pupil with a test this soon, so do not promise a callback. A current pupil will still hear from the school."
            : leadType === "callback"
              ? "Callback request saved. Confirm that the school will ring them back."
              : leadType === "message"
                ? "Message saved. Confirm that the school will receive it."
                : "Enquiry saved. Thank the caller and confirm the school will follow up.",
        };
      },
      onClose: async ({ startedAt: openedAt, endedAt, lines, tools, callerNumber }) => {
        // A saved enquiry must still be emailed if the call row cannot be written.
        await ensureCall(callerNumber).catch((err: unknown) => {
          console.error(`[call ${meta.callId}] could not store the call`, err);
        });
        const emailOn = !deps.isTest && deps.client.email_notifications_enabled !== false;
        const people = mergeEnquiries(enquiries);
        const callEmail = (summary: string, callerName?: string, number?: string, started = openedAt) => {
          const outcome = companionOutcome(tools);
          const urgent = people.some((e) => e.urgent) || tools.some((tool) => tool.result.ok === true && isUrgent(tool.args));
          const plain = needsYouCopy({ outcome, callerName, summary });
          const needs = urgent ? { ...plain, headline: urgentHeadline(callerName) } : plain;
          const notes = people.map((e) =>
            e.details.consent_to_contact === true ? "" : "\nDualControl was not used because the caller did not agree to be contacted.",
          );
          const mail = renderCallNotificationEmail({
            urgent,
            outOfArea:
              people.some((e) => e.outOfArea) ||
              tools.some((tool) => tool.result.ok === true && isOutOfArea(tool.args, deps.facts) === true),
            receptionistName: assistantName,
            schoolName,
            needsYouHeadline: needs.headline,
            needsYouSummary: needs.summary,
            phoneNumber: people.at(-1)?.phone || number || "Unknown",
            callReason: callReasonFor(outcome, tools),
            startedAt: started,
            summaryHeadline: needs.headline,
            summaryBody: [summary, ...people.map((e, i) => `${enquirySentence(schoolName, e.name, e.phone, e.details)}${notes[i]}`)]
              .join(" ")
              .trim(),
            openInAmberUrl: companionCallUrl(receptionistConfig.publicBaseUrl),
            viewCallUrl: companionCallUrl(receptionistConfig.publicBaseUrl),
            qualification: [...people.flatMap((e) => qualificationLines(e.details)), ...calendarRows()],
          });
          const bodies = people.map(
            (e, i) =>
              `\n\n${leadEmailBody({
                school: schoolName,
                type: e.type,
                name: e.name,
                phone: e.phone,
                area: e.details.area,
                interest: e.details.interest,
                preferredTime: e.details.preferred_time,
                message: e.details.message,
                qualification: qualificationLines(e.details),
                callerNumber: e.callerNumber,
                when: e.when,
                consent: e.details.consent_to_contact === true,
              })}${notes[i]}`,
          );
          return { ...mail, text: `${mail.text}${bodies.join("")}` };
        };
        let built: ReturnType<typeof callEmail> | undefined;
        // Before the summary is stored, which records whether DualControl has the enquiry.
        for (const e of people) {
          try {
            await handoffLead(deps.pool, {
              leadId: e.leadId,
              clientId: deps.client.id,
              school: schoolName,
              // DualControl only: the one email is sent below.
              recipients: [],
              subject: "",
              text: "",
              name: e.name,
              phone: e.phone,
              consent: e.details.consent_to_contact === true,
              linked: deps.client.dualcontrol_linked,
              enquiry: dualControlEnquiry(e.details, e.urgent),
              keyCipher: await formKeyCipher(deps.pool, deps.client.id),
              encryptionKey: deps.encryptionKey,
              fetchImpl,
            });
          } catch (err) {
            console.error(`[call ${meta.callId}] enquiry hand-off failed after the record was saved`, err);
          }
        }
        const redactedLines = lines.map((line) => redactUnknownPrices(line, allowedPence));
        await publishCallSummary(
          {
            callId: meta.callId,
            from: meta.from,
            to: meta.to,
            callerNumber,
            startedAt: openedAt,
            endedAt,
            lines: redactedLines,
            tools,
          },
          {
            subjectPrefix: deps.facts.school_name,
            signOff: `— ${deps.facts.assistant_name}, ${deps.facts.school_name}`,
            summarySystem: summarySystem(deps.facts.school_name),
            notifyTo: deps.facts.notify_emails.join(", "),
            clientId: deps.client.id,
            mailBusiness: "receptionist",
            // With something saved, the one email goes below, with retries. Otherwise this is it.
            sendEmail: emailOn && !people.length,
            onEmailFailed: async ({ to, ...mail }) => {
              if (to) await queueMail(deps.pool, { to, ...mail });
            },
            buildEmail: ({ summary, callerName, callerNumber: number, startedAt: started }) =>
              (built = callEmail(summary, callerName, number, started)),
            summarise: async (input) => {
              const summarised = await (deps.summarise ?? defaultSummarise)(input);
              return { ...summarised, summary: redactUnknownPrices(summarised.summary, allowedPence) };
            },
            persist: async (record) => {
              const minutes = billableMinutes(record.durationSeconds, deps.isTest || limited);
              const now = endedAt;
              const outcome = companionOutcome(tools);
              const callerName = callerNameFromTools(tools);
              // The app reads the caller's name from this headline, so urgent calls keep the usual wording.
              const needs = needsYouCopy({ outcome, callerName, summary: record.summary });
              const lead = await deps.pool.query<{ phone: string | null; dualcontrol_status: string }>(
                `select phone, dualcontrol_status from leads where client_id = $1 and call_id = (
                   select id from calls where xai_call_id = $2
                 ) order by created_at desc limit 1`,
                [deps.client.id, meta.callId],
              );
              const stored = await upsertCallTranscriptUnlessErased(deps.pool, {
                clientId: deps.client.id,
                callSid: meta.callId,
                callerNumber,
                callbackNumber: lead.rows[0]?.phone ?? callerNumber,
                callReason: callReasonFor(outcome, tools),
                outcome,
                needsYouHeadline: needs.headline,
                needsYouSummary: needs.summary,
                summaryHeadline: needs.headline,
                summaryBody: record.summary,
                turns: turnsFromLines(redactedLines, assistantName),
                dualcontrolSynced: lead.rows[0]?.dualcontrol_status === "sent",
                startedAt: openedAt,
                durationSeconds: durationSeconds(openedAt, endedAt),
                takenOverAt: await takenOver,
              }).catch((err: unknown) => {
                console.error(`[call ${meta.callId}] could not store the companion transcript`, err);
                return true;
              });
              const alerts = await withTransaction(deps.pool, async (client) => {
                await finishCall(client, {
                  xaiCallId: meta.callId,
                  endedAt,
                  durationSeconds: record.durationSeconds,
                  billableMinutes: minutes,
                  outcome: record.outcome,
                  summary: record.summary,
                  transcript: { lines: redactedLines, tools: record.tools },
                });
                if (minutes <= 0) return null;
                return applyCallUsage(client, {
                  clientId: deps.client.id,
                  plan: deps.client.plan,
                  minutes,
                  now,
                  trial: isOnTrial(deps.client, now),
                  spendingLimitPence: deps.client.spending_limit_pence,
                });
              });
              if (alerts?.applied) {
                await dispatchUsageAlerts(alerts, {
                  schoolName,
                  schoolEmails: deps.facts.notify_emails,
                  now,
                  clientId: deps.client.id,
                  pool: deps.pool,
                  cardTrial: deps.client.trial_card_required === true,
                }).catch((err: unknown) => {
                  console.error(`[call ${meta.callId}] usage email failed`, err instanceof Error ? err.message : "error");
                });
              }
              if (!stored || deps.isTest || limited || !callerNumber) return;
              const name = callerNameFromTools(tools);
              if (!name) return;
              await rememberCaller(deps.pool, {
                clientId: deps.client.id,
                callerE164: callerNumber,
                name,
                lastCallAt: endedAt,
              });
            },
          },
        );
        if (emailOn && people.length) {
          await emailLeads(deps.pool, {
            leadIds: enquiries.map((e) => e.leadId),
            clientId: deps.client.id,
            recipients: deps.facts.notify_emails,
            // Unbuilt only if the summary step failed: the saved details are still sent.
            ...(built ?? callEmail("", callerNameFromTools(tools), callerNumber)),
          });
        }
      },
    },
  });
}

type Enquiry = {
  leadId: string;
  type: string;
  name?: string;
  phone?: string;
  details: Record<string, unknown>;
  /** They said no to being contacted, as opposed to not being asked on this save. */
  refused: boolean;
  callerNumber?: string;
  when: Date;
  urgent: boolean;
  outOfArea: boolean;
};

/** A caller who corrects a detail, or asks for a callback too, is saved twice: show each person once. */
function mergeEnquiries(saved: Enquiry[]): Enquiry[] {
  const people = new Map<string, Enquiry>();
  for (const next of saved) {
    // shortcut: a corrected name counts as a second person, so that two children are never merged into one.
    const key = next.name?.toLowerCase() ?? next.leadId;
    const earlier = people.get(key);
    if (!earlier) {
      people.set(key, next);
      continue;
    }
    const types = [earlier.type, next.type];
    people.set(key, {
      ...next,
      type: types.includes("callback") ? "callback" : types.includes("lead") ? "lead" : "message",
      phone: next.phone || earlier.phone,
      details: {
        ...earlier.details,
        ...next.details,
        consent_to_contact:
          !next.refused && (earlier.details.consent_to_contact === true || next.details.consent_to_contact === true),
      },
      urgent: earlier.urgent || next.urgent,
      outOfArea: earlier.outOfArea || next.outOfArea,
    });
  }
  return [...people.values()];
}

function enquirySentence(school: string, name: string | undefined, phone: string | undefined, details: Record<string, unknown>): string {
  return [
    name ? `${name} called ${school}.` : `A caller rang ${school}.`,
    typeof details.interest === "string" ? details.interest : "",
    typeof details.message === "string" ? details.message : "",
    phone ? `The callback number is ${phone}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

async function lookupMemory(pool: pg.Pool, clientId: string, e164: string): Promise<CallerMemory | undefined> {
  const result = await pool.query<{ name: string; last_call_at: Date }>(
    "select name, last_call_at from caller_memory where client_id = $1 and caller_e164 = $2",
    [clientId, e164],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const calledAt = row.last_call_at instanceof Date ? row.last_call_at.toISOString() : String(row.last_call_at);
  return { name: row.name, calledAt };
}

function withCalendarNote<T extends { body: string }>(notice: T, note?: string): T {
  return note ? { ...notice, body: `${notice.body} Calendar: ${note}` } : notice;
}

export function leadDetails(args: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(clip(args.area, 120) ? { area: clip(args.area, 120) } : {}),
    ...(clip(args.interest, 300) ? { interest: clip(args.interest, 300) } : {}),
    ...(clip(args.preferred_time, 200) ? { preferred_time: clip(args.preferred_time, 200) } : {}),
    ...(clip(args.message, 2000) ? { message: clip(args.message, 2000) } : {}),
    ...(clip(args.notes, 2000) ? { notes: clip(args.notes, 2000) } : {}),
    ...qualificationFields(args),
    ...urgencyFields(args),
    consent_to_contact: args.consent_to_contact === true,
  };
}

function dualControlEnquiry(details: Record<string, unknown>, urgent: boolean) {
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const said = [text(details.area) ? `Area: ${text(details.area)}` : "", text(details.message) ?? ""].filter(Boolean).join(". ");
  return {
    ...qualificationForDualControl(details),
    interest: text(details.interest),
    preferred_time: text(details.preferred_time),
    message: `${urgent ? "URGENT TODAY. " : ""}${said || "Phone enquiry"}`,
  };
}

function leadEmailBody(input: {
  school: string;
  type: string;
  name?: string;
  phone?: string;
  area?: unknown;
  interest?: unknown;
  preferredTime?: unknown;
  message?: unknown;
  qualification?: Array<[string, string]>;
  callerNumber?: string;
  when: Date;
  consent: boolean;
}): string {
  const lines = [
    `New ${input.type === "callback" ? "callback" : input.type === "message" ? "message" : "enquiry"} for ${input.school}.`,
    "",
    `Name: ${input.name || "Not given"}`,
    `Phone: ${input.phone || "Not given"}`,
    `Area: ${textOr(input.area)}`,
    `What they want: ${textOr(input.interest)}`,
    `Preferred time: ${textOr(input.preferredTime)}`,
    `Message: ${textOr(input.message)}`,
    ...(input.qualification ?? []).map(([label, value]) => `${label}: ${value}`),
    `Caller number: ${input.callerNumber || "Unknown"}`,
    `Call time (London): ${formatLondonDateTime(input.when).date}, ${formatLondonDateTime(input.when).time}`,
    `Happy to be contacted: ${input.consent ? "Yes" : "No"}`,
  ];
  return lines.join("\n");
}

async function formKeyCipher(pool: pg.Pool, clientId: string): Promise<string | null> {
  const result = await pool.query<{ dualcontrol_form_key_enc: string | null }>(
    "select dualcontrol_form_key_enc from clients where id = $1",
    [clientId],
  );
  return result.rows[0]?.dualcontrol_form_key_enc ?? null;
}

function summarySystem(school: string): string {
  return `You write short call summaries for ${school}, a UK driving school. Use British English. Call people learning to drive pupils. No emoji. Two to four sentences of plain English. Mention what the caller wanted and how the call ended. Use only the transcript and the details provided. Do not invent names, numbers, prices or promises. Reply with the summary only, with no heading.`;
}

async function defaultSummarise(input: {
  transcript: string;
  details: string;
  outcome: string;
  system?: string;
}): Promise<{ summary: string; source: "model" | "fallback" }> {
  return summariseTranscript(input);
}

function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, max);
}

function textOr(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "Not given";
}
