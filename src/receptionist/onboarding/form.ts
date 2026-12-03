/** The set-up form's fields, and turning what was typed into what is saved. */

import { z } from "zod";
import { toE164 } from "../../caller-number.js";
import {
  assistantNameSchema, cleanText, factsSchema, isAllowedTransferNumber, schoolNameSchema, WEEKDAYS, type Facts,
} from "../clients/facts.js";

export const LESSON_TYPES = {
  manual: "Manual",
  automatic: "Automatic",
  intensive: "Intensive courses",
  refresher: "Refresher lessons",
  pass_plus: "Pass Plus",
} as const;

export const PRICE_ROWS = 20;
export const FAQ_ROWS = 10;
export const MAX_NOTIFY_EMAILS = 5;

const rows = (count: number, ...names: string[]) =>
  Array.from({ length: count }, (_, i) => names.map((name) => `${name}_${i}`)).flat();

/** Every field kept in the draft. The DualControl key is not one: it is only ever stored encrypted. */
export const FIELDS: readonly string[] = [
  "school_name", "contact_name", "contact_email", "assistant_name", "areas",
  ...Object.keys(LESSON_TYPES).map((type) => `lesson_${type}`), "other_lesson",
  ...rows(PRICE_ROWS, "price_label", "price_amount"),
  ...WEEKDAYS.flatMap((day) => [`open_${day}`, `close_${day}`]),
  "transfer_number", "notify_emails",
  ...rows(FAQ_ROWS, "faq_q", "faq_a"),
  "website", "google_profile", "terms",
];

export type Draft = Record<string, string>;

export function readDraft(body: Record<string, unknown>): Draft {
  const draft: Draft = {};
  for (const field of FIELDS) {
    const value = body[field];
    // Longer than any field allows, so an over-long entry is still reported rather than cut to fit.
    if (typeof value === "string" && value.trim()) draft[field] = value.slice(0, 2000);
  }
  return draft;
}

export type Details = {
  schoolName: string;
  contactName: string;
  contactEmail: string;
  assistantName: string;
  transferNumber: string | null;
  notifyEmails: string[];
  facts: Facts;
};

export type Errors = Record<string, string>;

const email = z.email();
const lines = (value: string) => value.split(/\r?\n/).map(cleanText).filter(Boolean);

function webAddress(value: string): string | undefined {
  const full = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(full) && full.length <= 300 ? full : undefined;
}

export function parseDraft(draft: Draft, ownNumbers: Iterable<string>): { errors: Errors; details?: Details } {
  const errors: Errors = {};
  const get = (field: string) => cleanText(draft[field] ?? "");
  const limited = (field: string, max: number) => {
    const value = get(field);
    if (value.length > max) errors[field] = `Use ${max} characters or fewer`;
    return value;
  };

  const check = <T>(field: string, schema: z.ZodType<T>): T | undefined => {
    const result = schema.safeParse(draft[field] ?? "");
    if (!result.success) errors[field] = result.error.issues[0].message;
    return result.data;
  };
  const schoolName = check("school_name", schoolNameSchema);
  const assistantName = check("assistant_name", assistantNameSchema);

  const contactName = limited("contact_name", 80);
  if (!contactName) errors.contact_name = "Enter your name";
  const contactEmail = limited("contact_email", 254);
  if (!email.safeParse(contactEmail).success) errors.contact_email = "Enter a valid email address";

  const areas = lines(draft.areas ?? "");
  if (!areas.length) errors.areas = "Enter at least one area";
  else if (areas.length > 20) errors.areas = "Enter 20 areas or fewer";
  else if (areas.some((area) => area.length > 60)) errors.areas = "Each area must be 60 characters or fewer";

  const lessonTypes = Object.keys(LESSON_TYPES).filter((type) => draft[`lesson_${type}`]) as Facts["lessonTypes"];
  const otherLessonType = limited("other_lesson", 60) || undefined;

  const prices: Facts["prices"] = [];
  for (let i = 0; i < PRICE_ROWS; i++) {
    const label = limited(`price_label_${i}`, 60);
    const amount = get(`price_amount_${i}`).replace(/[£,\s]/g, "");
    if (!label && !amount) continue;
    if (!label) errors[`price_label_${i}`] = "Say what this price is for";
    const pence = /^\d{1,5}(\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : 0;
    if (pence < 1 || pence > 1_000_000) errors[`price_amount_${i}`] = "Enter an amount in pounds, such as 38 or 38.50";
    prices.push({ label, amountPence: pence });
  }

  const hours = {} as Facts["hours"];
  for (const day of WEEKDAYS) {
    const open = get(`open_${day}`);
    const close = get(`close_${day}`);
    const time = /^([01]\d|2[0-3]):[0-5]\d$/;
    hours[day] = null;
    if (!open && !close) continue;
    if (!time.test(open) || !time.test(close)) errors[`open_${day}`] = "Give both an opening and a closing time, such as 09:00";
    else if (open >= close) errors[`open_${day}`] = "Closing time must be after opening time";
    else hours[day] = { open, close };
  }

  let transferNumber: string | null = null;
  if (get("transfer_number")) {
    const number = toE164(get("transfer_number"));
    if (number && isAllowedTransferNumber(number, ownNumbers)) transferNumber = number;
    else errors.transfer_number = "Enter a UK mobile, landline or 03 number, not your receptionist number";
  }

  const notifyEmails = (draft.notify_emails ?? "").split(/[\s,;]+/).filter(Boolean);
  if (!notifyEmails.length) notifyEmails.push(contactEmail);
  if (notifyEmails.length > MAX_NOTIFY_EMAILS) errors.notify_emails = `Enter ${MAX_NOTIFY_EMAILS} addresses or fewer`;
  else if (draft.notify_emails && !notifyEmails.every((address) => email.safeParse(address).success)) {
    errors.notify_emails = "Check each email address";
  }

  const faqs: Facts["faqs"] = [];
  for (let i = 0; i < FAQ_ROWS; i++) {
    const question = limited(`faq_q_${i}`, 200);
    const answer = limited(`faq_a_${i}`, 400);
    if (!question && !answer) continue;
    if (!question) errors[`faq_q_${i}`] = "Add the question for this answer";
    if (!answer) errors[`faq_a_${i}`] = "Add the answer to this question";
    faqs.push({ question, answer });
  }

  const links: { website?: string; googleProfileUrl?: string } = {};
  for (const [field, key] of [["website", "website"], ["google_profile", "googleProfileUrl"]] as const) {
    if (!get(field)) continue;
    const address = webAddress(get(field));
    if (address) links[key] = address;
    else errors[field] = "Enter a web address";
  }

  if (!draft.terms) errors.terms = "You need to accept the terms to continue";

  if (Object.keys(errors).length) return { errors };
  return {
    errors,
    details: {
      schoolName: schoolName!,
      contactName,
      contactEmail,
      assistantName: assistantName!,
      transferNumber,
      notifyEmails,
      facts: factsSchema.parse({ areas, lessonTypes, otherLessonType, prices, hours, faqs, ...links }),
    },
  };
}
