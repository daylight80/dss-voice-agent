/**
 * What a school tells us, validated. All of it is untrusted: it is cleaned
 * here and fenced as data in the script.
 */

import { z } from "zod";

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** One line of plain text: no control or invisible characters, no emoji. */
export function cleanText(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cf}\p{Extended_Pictographic}️]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

const text = (max: number) => z.string().transform(cleanText).pipe(z.string().min(1).max(max));

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24 hour times such as 09:00");

const day = z
  .object({ open: clock, close: clock })
  .refine((d) => d.open < d.close, "Closing time must be after opening time")
  .nullable()
  .default(null);

export const factsSchema = z.object({
  areas: z.array(text(60)).min(1).max(20),
  lessonTypes: z.array(z.enum(["manual", "automatic", "intensive", "refresher", "pass_plus"])).default([]),
  otherLessonType: text(60).optional(),
  prices: z.array(z.object({ label: text(60), amountPence: z.number().int().min(1).max(1_000_000) })).max(20).default([]),
  hours: z
    .object(Object.fromEntries(WEEKDAYS.map((d) => [d, day])) as Record<Weekday, typeof day>)
    .default(Object.fromEntries(WEEKDAYS.map((d) => [d, null])) as Record<Weekday, null>),
  faqs: z.array(z.object({ question: text(200), answer: text(400) })).max(10).default([]),
  // Kept for a later scan; never put in the script.
  website: z.string().max(300).optional(),
  googleProfileUrl: z.string().max(300).optional(),
});

export type Facts = z.infer<typeof factsSchema>;

const RESERVED_NAMES = new Set([
  "alexa", "bixby", "chatgpt", "claude", "copilot", "cortana", "gemini", "google", "grok", "siri",
]);

export const assistantNameSchema = z
  .string()
  .transform(cleanText)
  .pipe(
    z
      .string()
      .min(2, "The receptionist's name must be at least 2 characters")
      .max(20, "The receptionist's name must be 20 characters or fewer")
      .regex(/^\p{L}[\p{L} '-]*$/u, "The receptionist's name can use letters, spaces, hyphens and apostrophes only")
      .refine((name) => !RESERVED_NAMES.has(name.toLowerCase()), "Please choose a different name for your receptionist"),
  );

// The school name is spoken in the fixed greeting, so quotes and other punctuation are refused.
export const schoolNameSchema = z
  .string()
  .transform(cleanText)
  .pipe(
    z
      .string()
      .min(2, "The school name must be at least 2 characters")
      .max(80, "The school name must be 80 characters or fewer")
      .regex(/^[\p{L}\p{N} &'’.,()-]+$/u, "The school name can use letters, numbers and simple punctuation only"),
  );

/**
 * A UK number we will transfer to: mobile, geographic or 03. Everything else
 * (premium rate, freephone, 08, personal and pager ranges) is refused.
 * Numbers in `ownNumbers` are refused so a call cannot loop.
 */
export function isAllowedTransferNumber(e164: string, ownNumbers: Iterable<string> = []): boolean {
  if (!/^\+44(7\d{9}|[123]\d{8,9})$/.test(e164)) return false;
  if (e164.startsWith("+4470") || e164.startsWith("+4476")) return false;
  return !new Set(ownNumbers).has(e164);
}

/** True inside the school's opening hours, read on the Europe/London clock. */
export function isOpen(hours: Facts["hours"], now: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const today = hours[get("weekday").toLowerCase() as Weekday];
  if (!today) return false;
  const time = `${get("hour")}:${get("minute")}`;
  return time >= today.open && time < today.close;
}
