import { stripEmoji } from "../../mirra-guard.js";
import { z } from "zod";
import {
  isShortNoticePolicy,
  isShortNoticeWeeks,
  type ShortNoticePolicy,
} from "../calls/short-notice.js";
import { coveredPostcodeList, isOutOfAreaPolicy, type OutOfAreaPolicy } from "../calls/coverage.js";
import { checkMobileNumber } from "./contact-details.js";
import { checkTransferNumber, transferRejectionMessage } from "./transfer-number.js";

const ASSISTANT_NAME = /^[\p{L}][\p{L} '\u2019-]{0,19}$/u;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const daySchema = z.union([
  z.object({ closed: z.literal(true) }),
  z.object({
    closed: z.literal(false),
    open: z.string().regex(TIME),
    close: z.string().regex(TIME),
  }),
]);

export type DayHours = z.infer<typeof daySchema>;

const lessonSchema = z.object({
  manual: z.boolean().default(false),
  automatic: z.boolean().default(false),
  intensive: z.boolean().default(false),
  refresher: z.boolean().default(false),
  pass_plus: z.boolean().default(false),
  motorway: z.boolean().default(false),
  other: z.string().optional(),
});

export type LessonTypes = z.infer<typeof lessonSchema>;

const factsSchema = z.object({
  school_name: z.string(),
  contact_name: z.string(),
  contact_email: z.string(),
  contact_mobile: z.string(),
  assistant_name: z.string(),
  areas: z.array(z.string()).min(1).max(20),
  lesson_types: lessonSchema,
  prices: z.array(z.object({ label: z.string(), amount_pence: z.number().int().nonnegative() })).max(30).default([]),
  opening_hours: z.object({
    monday: daySchema,
    tuesday: daySchema,
    wednesday: daySchema,
    thursday: daySchema,
    friday: daySchema,
    saturday: daySchema,
    sunday: daySchema,
  }),
  transfer_number: z.string().optional(),
  notify_emails: z.array(z.string()).min(1).max(10),
  instructors: z.array(z.string()).max(20).default([]),
  faqs: z.array(z.object({ question: z.string(), answer: z.string() })).max(10).default([]),
  website_url: z.string().optional(),
  gbp_url: z.string().optional(),
  uses_dualcontrol: z.boolean().default(false),
  terms_accepted: z.literal(true),
});

export type ClientFacts = {
  school_name: string;
  contact_name: string;
  contact_email: string;
  contact_mobile: string;
  assistant_name: string;
  areas: string[];
  lesson_types: {
    manual: boolean;
    automatic: boolean;
    intensive: boolean;
    refresher: boolean;
    pass_plus: boolean;
    motorway: boolean;
    other?: string;
  };
  prices: Array<{ label: string; amount_pence: number }>;
  opening_hours: Record<Weekday, DayHours>;
  transfer_number?: string;
  notify_emails: string[];
  instructors: string[];
  faqs: Array<{ question: string; answer: string }>;
  website_url?: string;
  gbp_url?: string;
  uses_dualcontrol: boolean;
  terms_accepted: true;
  /** Tests within this many weeks count as short notice. Null or missing means no limit. */
  short_notice_test_weeks?: number | null;
  short_notice_test_policy?: ShortNoticePolicy;
  /** Outward postcodes such as SM1. */
  covered_postcodes?: string[];
  out_of_area_policy?: OutOfAreaPolicy;
};

export type FieldErrors = Record<string, string>;

export type FactsOptions = {
  reservedNames?: readonly string[];
  ownNumbers?: readonly string[];
  verifyOwnership?: boolean;
};

export function parseFacts(
  input: unknown,
  options?: FactsOptions,
): { ok: true; facts: ClientFacts } | { ok: false; errors: FieldErrors } {
  const parsed = factsSchema.safeParse(input);
  const errors: FieldErrors = {};
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join(".") || "form";
      if (!errors[path]) errors[path] = "Check this field.";
    }
  }

  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const school = cleanText(source.school_name, 80);
  const contact = cleanText(source.contact_name, 80);
  const email = cleanText(source.contact_email, 320).toLowerCase();
  const mobileRaw = typeof source.contact_mobile === "string" ? source.contact_mobile.trim() : "";
  const mobile = checkMobileNumber(mobileRaw);
  const assistant = cleanText(source.assistant_name, 20);

  if (school.length < 2) errors.school_name = "Enter the school name (2 to 80 characters).";
  if (contact.length < 1) errors.contact_name = "Enter a contact name.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.contact_email = "Enter a valid email address.";
  if (!mobile.ok) errors.contact_mobile = "Enter a UK mobile number.";

  const nameError = assistantNameError(assistant, options?.reservedNames ?? []);
  if (nameError) errors.assistant_name = nameError;

  const areas = Array.isArray(source.areas) ? source.areas.map((area) => cleanText(area, 60)).filter(Boolean) : [];
  if (areas.length < 1) errors.areas = "Enter at least one area.";
  if (areas.length > 20) errors.areas = "Enter at most 20 areas.";
  if (areas.some((area) => area.length > 60)) errors.areas = "Each area can be at most 60 characters.";

  const lessons = normaliseLessons(source.lesson_types);
  if (!lessonChosen(lessons)) errors.lesson_types = "Choose at least one lesson type.";

  const prices = normalisePrices(source.prices, errors);
  const hours = normaliseHours(source.opening_hours, errors);

  let transfer: string | undefined;
  const transferRaw = typeof source.transfer_number === "string" ? source.transfer_number.trim() : "";
  if (transferRaw) {
    const checked = checkTransferNumber(transferRaw, {
      ownNumbers: options?.ownNumbers,
      verifyOwnership: options?.verifyOwnership,
    });
    if (!checked.ok) errors.transfer_number = transferRejectionMessage(checked.reason);
    else transfer = checked.e164;
  }

  const notify = normaliseEmails(source.notify_emails);
  if (notify.length < 1) errors.notify_emails = "Enter at least one email address for enquiries.";

  const instructors = Array.isArray(source.instructors)
    ? source.instructors.map((name) => cleanText(name, 60)).filter(Boolean).slice(0, 20)
    : [];
  if (Array.isArray(source.instructors) && source.instructors.length > 20) {
    errors.instructors = "Enter at most 20 instructor names.";
  }

  const faqs = normaliseFaqs(source.faqs, errors);
  const website = optionalUrl(source.website_url, "website_url", errors);
  const gbp = optionalUrl(source.gbp_url, "gbp_url", errors);
  if (source.terms_accepted !== true) errors.terms_accepted = "Please accept the terms.";

  if (!parsed.success && Object.keys(errors).length === 0) {
    errors.form = "Check the form and try again.";
  }
  if (Object.keys(errors).length > 0 || !hours || !mobile.ok) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    facts: {
      school_name: school,
      contact_name: contact,
      contact_email: email,
      contact_mobile: mobile.e164,
      assistant_name: assistant,
      areas,
      lesson_types: lessons,
      prices,
      opening_hours: hours,
      ...(transfer ? { transfer_number: transfer } : {}),
      notify_emails: notify.length > 0 ? notify : [email],
      instructors,
      faqs,
      ...(website ? { website_url: website } : {}),
      ...(gbp ? { gbp_url: gbp } : {}),
      uses_dualcontrol: source.uses_dualcontrol === true,
      terms_accepted: true,
      ...(isShortNoticeWeeks(source.short_notice_test_weeks)
        ? { short_notice_test_weeks: source.short_notice_test_weeks }
        : {}),
      ...(isShortNoticePolicy(source.short_notice_test_policy)
        ? { short_notice_test_policy: source.short_notice_test_policy }
        : {}),
      ...(coveredPostcodeList(source.covered_postcodes)?.length
        ? { covered_postcodes: coveredPostcodeList(source.covered_postcodes) }
        : {}),
      ...(isOutOfAreaPolicy(source.out_of_area_policy) ? { out_of_area_policy: source.out_of_area_policy } : {}),
    },
  };
}

export function assistantNameError(name: string, reserved: readonly string[]): string | undefined {
  if (name.length < 2 || name.length > 20) {
    return "Use 2 to 20 letters, spaces, hyphens or apostrophes.";
  }
  if (!ASSISTANT_NAME.test(name)) {
    return "Use 2 to 20 letters, spaces, hyphens or apostrophes.";
  }
  const folded = name.toLowerCase();
  if (reserved.some((item) => item.toLowerCase() === folded)) {
    return "That name is reserved. Please choose another.";
  }
  return undefined;
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const stripped = stripEmoji(value).replace(/[\u0000-\u001F\u007F]/g, " ");
  return stripped.replace(/\s+/g, " ").trim().slice(0, max);
}

function lessonChosen(lessons: LessonTypes): boolean {
  return (
    lessons.manual ||
    lessons.automatic ||
    lessons.intensive ||
    lessons.refresher ||
    lessons.pass_plus ||
    lessons.motorway ||
    Boolean(lessons.other)
  );
}

function normaliseLessons(value: unknown): LessonTypes {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const other = cleanText(source.other, 60);
  return {
    manual: source.manual === true,
    automatic: source.automatic === true,
    intensive: source.intensive === true,
    refresher: source.refresher === true,
    pass_plus: source.pass_plus === true,
    motorway: source.motorway === true,
    ...(other ? { other } : {}),
  };
}

function normalisePrices(
  value: unknown,
  errors: FieldErrors,
): Array<{ label: string; amount_pence: number }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.prices = "Prices must be a list.";
    return [];
  }
  if (value.length > 30) errors.prices = "Enter at most 30 prices.";
  const prices: Array<{ label: string; amount_pence: number }> = [];
  for (const item of value.slice(0, 30)) {
    if (!item || typeof item !== "object") {
      errors.prices = "Each price needs a label and an amount in pence.";
      continue;
    }
    const record = item as Record<string, unknown>;
    const label = cleanText(record.label, 80);
    const amount = record.amount_pence;
    if (!label || typeof amount !== "number" || !Number.isInteger(amount) || amount < 0) {
      errors.prices = "Each price needs a label and a whole number of pence.";
      continue;
    }
    prices.push({ label, amount_pence: amount });
  }
  return prices;
}

function normaliseHours(value: unknown, errors: FieldErrors): ClientFacts["opening_hours"] | undefined {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const hours = {} as ClientFacts["opening_hours"];
  let ok = true;
  for (const day of WEEKDAYS) {
    const raw = source[day];
    if (!raw || typeof raw !== "object") {
      errors[`opening_hours.${day}`] = "Say whether this day is open or closed.";
      ok = false;
      continue;
    }
    const record = raw as Record<string, unknown>;
    if (record.closed === true) {
      hours[day] = { closed: true };
      continue;
    }
    const open = typeof record.open === "string" ? record.open.trim() : "";
    const close = typeof record.close === "string" ? record.close.trim() : "";
    if (!TIME.test(open) || !TIME.test(close) || toMinutes(close) <= toMinutes(open)) {
      errors[`opening_hours.${day}`] = "Enter an opening time and a later closing time, using 24-hour times.";
      ok = false;
      continue;
    }
    hours[day] = { closed: false, open, close };
  }
  return ok ? hours : undefined;
}

function normaliseEmails(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    const email = cleanText(item, 320).toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) seen.add(email);
  }
  return [...seen].slice(0, 10);
}

function normaliseFaqs(
  value: unknown,
  errors: FieldErrors,
): Array<{ question: string; answer: string }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.faqs = "FAQs must be a list.";
    return [];
  }
  if (value.length > 10) errors.faqs = "Enter at most 10 questions.";
  const faqs: Array<{ question: string; answer: string }> = [];
  for (const item of value.slice(0, 10)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const question = cleanText(record.question, 200);
    const answer = cleanText(record.answer, 400);
    if (!question || !answer) {
      errors.faqs = "Each question needs an answer.";
      continue;
    }
    faqs.push({ question, answer });
  }
  return faqs;
}

function optionalUrl(value: unknown, field: string, errors: FieldErrors): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const text = cleanText(value, 300);
  if (!text) return undefined;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      errors[field] = "Enter a website address starting with https://.";
      return undefined;
    }
    return url.toString();
  } catch {
    errors[field] = "Enter a valid website address.";
    return undefined;
  }
}

function toMinutes(hhmm: string): number {
  const [hour, minute] = hhmm.split(":").map(Number);
  return hour * 60 + minute;
}
