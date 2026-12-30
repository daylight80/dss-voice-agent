/**
 * Tool calls for a Formula Jon voice session. Amber's tools never come here.
 * Transfer uses the same xAI refer as Amber. That refer has no call-whisper
 * and no voicemail screen: 200 means the destination answered, and a timeout
 * or rejection comes back as no_answer so the assistant can take a message.
 */

import { sendAdiEnquiryToDualControl, type AdiEnquirySource, type DualControlSendResult } from "./adi-dualcontrol.js";
import { config } from "./config.js";
import { hangupXaiCall, type HangupInfo } from "./hangup.js";
import { formulaJonCallbackPhrase } from "./formula-jon-prompt.js";
import { FORMULA_JON_CLIENT_ID, FORMULA_JON_LEADS_FILE } from "./formula-jon-store.js";
import { FORMULA_JON_OPENING_HOURS, officeAssessment } from "./opening-hours.js";
import { persistRecord, type LeadRecord, type LeadType } from "./notify.js";
import { resolveToolPhone } from "./caller-number.js";
import { callerNameFromTools, type CapturedTool } from "./call-summary.js";
import { companionCallUrl, renderCallNotificationEmail } from "./receptionist/companion/email.js";
import { callReasonFor, needsYouCopy, type CompanionOutcome } from "./receptionist/companion/transcripts.js";
import { receptionistConfig } from "./receptionist/config.js";

const PHONE_SOURCE = "Phone (AI receptionist)";
const MESSAGE_ENQUIRY_TYPES = new Set(["reschedule", "cancellation", "complaint", "urgent_lesson_day", "other"]);

export type FormulaJonToolInput = {
  callId: string;
  from?: string;
  to?: string;
  name: string;
  args: Record<string, unknown>;
  callerNumber?: string;
  now: Date;
};

type Detail = { key: string; label: string; value: string };

export async function handleFormulaJonTool(input: FormulaJonToolInput): Promise<Record<string, unknown>> {
  switch (input.name) {
    case "save_enquiry":
      return saveEnquiry(input);
    case "transfer_to_jon":
      return transferToJon(input);
    case "end_call":
      return { ok: true, hangup: true, message_for_caller: "The call is ending. Do not speak again." };
    default:
      return { ok: false, error: `Unknown tool: ${input.name}` };
  }
}

const copiedToDualControl = new Set<string>();

/** Whether this call's enquiry reached DualControl. Asking also forgets it. */
export function sentToDualControl(callId: string): boolean {
  return copiedToDualControl.delete(callId);
}

export async function hangupFormulaJonCall(callId: string, info?: HangupInfo): Promise<void> {
  await hangupXaiCall(callId, fetch, info);
}

async function saveEnquiry(input: FormulaJonToolInput): Promise<Record<string, unknown>> {
  if (!consented(input.args.consent_to_store)) {
    return {
      ok: false,
      stored: false,
      error: "consent_required",
      message_for_caller:
        "Do not store anything. If they have not been asked, ask whether it is okay to take their details so Jon's team can call them back. If they said no, do not call save_enquiry again. Say they can ring again or use the contact form on the website.",
    };
  }

  const phone = resolveToolPhone(str(input.args.callback_number) ?? str(input.args.phone), input.callerNumber);
  const details = enquiryDetails(input.args, phone);
  const enquiryType = str(input.args.type);
  const record: LeadRecord = {
    type: leadTypeFor(enquiryType),
    source: "phone",
    client: FORMULA_JON_CLIENT_ID,
    callId: input.callId,
    from: input.from,
    to: input.to,
    receivedAt: input.now.toISOString(),
    name: str(input.args.name),
    phone,
    school_or_area: str(input.args.postcode_or_area),
    preferred_time: str(input.args.preferred_times),
    message: str(input.args.message),
    notes: enquiryType,
    details,
  };

  // Kept on disk at once. The email and DualControl wait for the end of the call: see finishFormulaJonCall.
  const file = await persistRecord(record, FORMULA_JON_LEADS_FILE);

  const open = officeAssessment(input.now, FORMULA_JON_OPENING_HOURS).open;
  const when = open
    ? "Jon's team will ring them back as soon as they can. Do not promise the same day."
    : `Someone will ring them ${formulaJonCallbackPhrase(input.now)}.`;

  return {
    ok: true,
    saved_to: file,
    ...(phone ? { phone } : {}),
    message_for_caller: `Enquiry saved. Read back a short summary and correct anything wrong. Then say ${when} Do not promise an exact time.`,
  };
}

/**
 * The call is over. A caller who corrects a detail is saved twice, so the saves are merged into one,
 * and a lesson enquiry is copied to DualControl once, with the final details.
 */
export async function finishFormulaJonCall(
  callId: string,
  tools: CapturedTool[],
): Promise<{ tools: CapturedTool[]; dualControl?: DualControlSendResult }> {
  const merged = new Map<string, CapturedTool>();
  const rest: CapturedTool[] = [];
  for (const tool of tools) {
    if (tool.name !== "save_enquiry" || tool.result.ok !== true) {
      rest.push(tool);
      continue;
    }
    // shortcut: a corrected name counts as a second person, so that two children are never merged into one.
    const name = str(tool.args.name)?.toLowerCase() ?? "";
    const key = `${isLessonEnquiry(str(tool.args.type))} ${name}`;
    const earlier = merged.get(key);
    merged.set(key, {
      ...tool,
      args: { ...earlier?.args, ...tool.args },
      result: { ...earlier?.result, ...tool.result },
    });
  }

  let dualControl: DualControlSendResult | undefined;
  for (const enquiry of merged.values()) {
    if (!isLessonEnquiry(str(enquiry.args.type))) continue;
    const result = await copyLessonEnquiry(callId, lessonEnquirySource(enquiry.args, str(enquiry.result.phone)));
    if (result === "sent") copiedToDualControl.add(callId);
    if (dualControl !== "failed") dualControl = result;
  }
  return { tools: [...rest, ...merged.values()], dualControl };
}

export function formulaJonOutcome(tools: CapturedTool[]): CompanionOutcome {
  if (tools.some((tool) => tool.name === "transfer_to_jon" && tool.result.transferred === true)) return "transferred";
  const enquiries = tools.filter((tool) => tool.name === "save_enquiry" && tool.result.ok === true);
  if (enquiries.some((tool) => isLessonEnquiry(str(tool.args.type)))) return "enquiry";
  return enquiries.length ? "out_of_hours_message" : "other";
}

/** The one email for a call, in the same design as the other schools' "New call received". */
export function formulaJonCallEmail(input: {
  tools: CapturedTool[];
  dualControl?: DualControlSendResult;
  assistantName: string;
  summary: string;
  callerNumber?: string;
  startedAt: Date;
}): { subject: string; text: string; html: string } {
  const outcome = formulaJonOutcome(input.tools);
  const enquiries = input.tools.filter((tool) => tool.name === "save_enquiry" && tool.result.ok === true);
  const needs = needsYouCopy({ outcome, callerName: callerNameFromTools(input.tools), summary: input.summary });
  const details = enquiries.flatMap((tool) =>
    enquiryDetails(tool.args, str(tool.result.phone)).map((row): [string, string] => [row.label, row.value]),
  );
  if (input.dualControl === "sent") details.push(["DualControl", "copied"]);
  if (input.dualControl === "failed") details.push(["DualControl", "not copied, please add it by hand"]);
  return renderCallNotificationEmail({
    urgent: enquiries.some((tool) => tool.args.type === "urgent_lesson_day" || tool.args.urgent === true),
    receptionistName: input.assistantName,
    schoolName: "Formula Jon Driving School",
    needsYouHeadline: needs.headline,
    needsYouSummary: needs.summary,
    phoneNumber: str(enquiries.at(-1)?.result.phone) ?? input.callerNumber ?? "Unknown",
    callReason: callReasonFor(outcome, []),
    startedAt: input.startedAt,
    summaryHeadline: needs.headline,
    summaryBody: input.summary,
    openInAmberUrl: companionCallUrl(receptionistConfig.publicBaseUrl),
    viewCallUrl: companionCallUrl(receptionistConfig.publicBaseUrl),
    qualification: details,
  });
}

async function transferToJon(input: FormulaJonToolInput): Promise<Record<string, unknown>> {
  const office = officeAssessment(input.now, FORMULA_JON_OPENING_HOURS);
  if (!office.open) {
    return {
      ok: false,
      transferred: false,
      error: "out_of_hours",
      message_for_caller: `The school is closed. Do not transfer. Say you can take a message and someone will call back ${formulaJonCallbackPhrase(input.now)}.`,
    };
  }

  const target = config.formulaJonTransferNumber;
  const targetUri = target.startsWith("tel:") || target.startsWith("sip:") ? target : `tel:${target}`;

  let res: Response;
  try {
    res = await fetch(`https://api.x.ai/v1/realtime/calls/${encodeURIComponent(input.callId)}/refer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.xaiApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ target_uri: targetUri }),
    });
  } catch (err) {
    console.error(`[call ${input.callId}] transfer to Jon failed`, err);
    return noAnswer("The transfer did not connect.");
  }

  const bodyText = await res.text().catch(() => "");
  await persistRecord(
    {
      type: "message",
      source: "phone",
      client: FORMULA_JON_CLIENT_ID,
      callId: input.callId,
      from: input.from,
      to: input.to,
      receivedAt: input.now.toISOString(),
      notes: `Transfer ${res.status === 200 ? "answered" : "no answer"} → ${targetUri}. Reason: ${str(input.args.reason) ?? "n/a"}. Status ${res.status}.`,
      reason: str(input.args.reason),
    },
    FORMULA_JON_LEADS_FILE,
  ).catch(() => undefined);

  if (res.status === 200) {
    return {
      ok: true,
      transferred: true,
      target_uri: targetUri,
      message_for_caller: "Jon answered. You may briefly confirm they are being connected.",
    };
  }

  console.error(`[call ${input.callId}] transfer to Jon was not answered`, res.status, bodyText.slice(0, 200));
  return noAnswer(res.status === 504 ? "Jon did not answer before the transfer timed out." : "Jon did not answer.");
}

function noAnswer(detail: string): Record<string, unknown> {
  return {
    ok: false,
    transferred: false,
    no_answer: true,
    error: "no_answer",
    detail,
    message_for_caller:
      "Sorry, Jon can't pick up just now. Take their details and say he will ring them back as soon as he can. Do not try the transfer again on this call.",
  };
}

/** New lesson interest is copied. Operational messages stay on email only. */
function isLessonEnquiry(enquiryType: string | undefined): boolean {
  if (!enquiryType) return true;
  return !MESSAGE_ENQUIRY_TYPES.has(enquiryType);
}

async function copyLessonEnquiry(callId: string, source: AdiEnquirySource): Promise<DualControlSendResult> {
  try {
    const result = await sendAdiEnquiryToDualControl(source, {
      formKey: config.formulaJonDualControlFormKey,
      via: PHONE_SOURCE,
      logTag: "formula-jon",
    });
    if (result === "sent") console.log(`[call ${callId}] DualControl enquiry copied`);
    return result;
  } catch (err) {
    console.error(`[call ${callId}] DualControl enquiry failed`, err instanceof Error ? err.name : "error");
    return "failed";
  }
}

const UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?(?:\s?\d[A-Z]{2})?$/;

function lessonEnquirySource(args: Record<string, unknown>, phone: string | undefined): AdiEnquirySource {
  const area = str(args.postcode_or_area);
  const postcode = area && UK_POSTCODE.test(area.toUpperCase()) ? area : undefined;
  const theory = str(args.theory_passed);
  const notes = [
    postcode ? undefined : area ? `Pickup area: ${area}` : undefined,
    args.age_under_18 === true ? "Under 18" : undefined,
    str(args.parent_name) ? `Parent or guardian: ${str(args.parent_name)}` : undefined,
    str(args.parent_number) ? `Parent or guardian number: ${str(args.parent_number)}` : undefined,
    str(args.experience) ? `Experience: ${str(args.experience)?.replaceAll("_", " ")}` : undefined,
    str(args.provisional_licence) ? `Provisional licence: ${str(args.provisional_licence)}` : undefined,
    str(args.test_booked) && str(args.test_booked) !== "not_asked"
      ? `Practical test: ${str(args.test_booked)}`
      : undefined,
    str(args.message),
  ]
    .filter((line): line is string => Boolean(line))
    .join(". ");
  const transmission = str(args.transmission)?.replaceAll("_", " ");
  return {
    name: str(args.name),
    phone,
    lesson_type: transmission,
    pickup_postcode: postcode,
    lesson_availability: str(args.preferred_times),
    theory_passed: theory && theory !== "not_asked" ? theory : undefined,
    notes: notes || undefined,
  };
}

function leadTypeFor(enquiryType: string | undefined): LeadType {
  switch (enquiryType) {
    case "reschedule":
    case "cancellation":
    case "complaint":
    case "urgent_lesson_day":
    case "other":
      return "message";
    default:
      return "lead";
  }
}

function enquiryDetails(args: Record<string, unknown>, phone: string | undefined): Detail[] {
  const transmission = str(args.transmission);
  const lessonType =
    transmission === "manual" || transmission === "automatic" || transmission === "not_sure"
      ? transmission.replace("_", " ")
      : transmission;
  const rows: Array<[string, string, string | undefined]> = [
    ["name", "Name", str(args.name)],
    ["phone", "Phone number", phone],
    ["pickup_postcode", "Pickup postcode", str(args.postcode_or_area)],
    ["lesson_type", "Lesson type (automatic or manual)", lessonType],
    ["lesson_availability", "Lesson availability", str(args.preferred_times)],
    ["theory_passed", "Theory test passed", str(args.theory_passed)],
    ["experience", "Experience", str(args.experience)?.replaceAll("_", " ")],
    ["provisional_licence", "Provisional licence", str(args.provisional_licence)],
    ["test_booked", "Practical test booked", str(args.test_booked)],
    ["enquiry_type", "Enquiry type", str(args.type)?.replaceAll("_", " ")],
    ["urgent", "Urgent", args.urgent === true ? "yes" : args.urgent === false ? "no" : undefined],
    ["under_18", "Under 18", args.age_under_18 === true ? "yes" : args.age_under_18 === false ? "no" : undefined],
    ["parent_name", "Parent or guardian", str(args.parent_name)],
    ["parent_number", "Parent or guardian number", str(args.parent_number)],
    ["message", "Message", str(args.message)],
    ["call_outcome", "Call outcome", str(args.call_outcome)?.replaceAll("_", " ")],
  ];
  return rows.flatMap(([key, label, value]) => (value ? [{ key, label, value }] : []));
}

function consented(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "string" && /^(true|yes)$/i.test(value.trim())) return true;
  return false;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}
