import { calendarInstructions } from "../calendar/call.js";
import { ukTimeOfDayGreeting } from "../../amber-prompt.js";
import { callerMemoryLine, firstName, type CallerMemory } from "../../caller-memory.js";
import { callerNumberLine } from "../../caller-number.js";
import { isBankHoliday } from "../../bank-holidays.js";
import { zonedClock } from "../../london-time.js";
import { type ClientFacts, type Weekday } from "../clients/facts.js";
import { FACTS_END, FACTS_START, factsBlock, renderInstructions, URGENT_RULE, shortNoticeInstruction, outOfAreaInstruction } from "./template.js";

const QUESTION = "How may I assist you today?";
export const RECORDING = "Calls are transcribed so we can follow up on your enquiry";

const BY_WEEKDAY: readonly Weekday[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

export function renderGreeting(input: {
  schoolName: string;
  assistantName: string;
  now: Date;
  callerName?: string;
}): { line: string; hint: string } {
  const school = input.schoolName.replace(/"/g, "'");
  const assistant = input.assistantName.replace(/"/g, "'");
  const line = `${timeOfDay(input.now)}. Thank you for calling ${school}. I'm ${assistant}, the AI receptionist. ${RECORDING}. ${QUESTION}`;
  const spoken = input.callerName ? withCallerName(line, firstName(input.callerName)) : line;
  return {
    line,
    hint: `Open with this exact script and no other words: "${spoken}"`,
  };
}

export function renderClientScript(facts: ClientFacts, now = new Date()): {
  greeting: string;
  greetingHint: string;
  instructions: string;
  keyterms: string[];
} {
  const greeting = renderGreeting({
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    now,
  });
  return {
    greeting: greeting.line,
    greetingHint: greeting.hint,
    instructions: renderInstructions(facts),
    keyterms: clientKeyterms(facts),
  };
}

export function clientKeyterms(facts: ClientFacts): string[] {
  const terms = [facts.school_name, facts.assistant_name, "ADI", "DualControl", ...facts.areas];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const term of terms) {
    const cleaned = term.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

/**
 * The approved instructions keep their rules as approved, but the facts section is rebuilt from the
 * school's current settings, so a change to areas, prices, name or hours reaches the next call.
 * With no facts section to replace, the text is returned unchanged.
 */
export function withCurrentFacts(base: string, facts: ClientFacts): string {
  const start = base.indexOf(FACTS_START);
  const end = base.indexOf(FACTS_END, start);
  if (start === -1 || end === -1) return base;
  return `${base.slice(0, start)}${factsBlock(facts)}${base.slice(end + FACTS_END.length)}`;
}

/** Stored instructions plus the lines that belong to this call only. */
export function instructionsForCall(input: {
  base: string;
  facts: ClientFacts;
  now: Date;
  callerNumber?: string;
  memory?: CallerMemory;
  bankHolidays: boolean;
  availabilityOverride?: string;
  /** Set only for a school with a working calendar, on a normal call. */
  calendar?: { holds: boolean };
}): string {
  const extras: string[] = [clientOfficeLine(input.now, input.facts, input.bankHolidays, input.availabilityOverride)];
  if (input.callerNumber) extras.push(callerNumberLine(input.callerNumber));
  if (input.callerNumber && input.memory) {
    const at = new Date(input.memory.calledAt);
    if (!Number.isNaN(at.getTime())) extras.push(callerMemoryLine(input.memory.name, at));
  }
  extras.push(URGENT_RULE);
  const shortNotice = shortNoticeInstruction(input.facts);
  if (shortNotice) extras.push(shortNotice);
  const outOfArea = outOfAreaInstruction(input.facts);
  if (outOfArea) extras.push(outOfArea);
  if (input.calendar) extras.push(calendarInstructions(input.calendar.holds));
  return `${withCurrentFacts(input.base, input.facts)}\n\n${extras.join("\n\n")}`;
}

export function clientOfficeOpen(
  now: Date,
  facts: ClientFacts,
  bankHolidays: boolean,
  availabilityOverride?: string,
): { open: boolean; bankHoliday: boolean } {
  if (availabilityOverride === "on_lesson" || availabilityOverride === "out_of_hours") {
    return { open: false, bankHoliday: false };
  }
  const clock = zonedClock(now, "Europe/London");
  const bankHoliday = bankHolidays && isBankHoliday(clock.isoDate, "england-and-wales");
  const day = facts.opening_hours[BY_WEEKDAY[clock.weekday] ?? "monday"];
  if (!day || day.closed || bankHoliday) return { open: false, bankHoliday };
  const minute = clock.hour * 60 + clock.minute;
  const [openHour, openMinute] = day.open.split(":").map(Number);
  const [closeHour, closeMinute] = day.close.split(":").map(Number);
  const open = minute >= openHour * 60 + openMinute && minute < closeHour * 60 + closeMinute;
  return { open, bankHoliday: false };
}

export function greetingForCall(input: {
  facts: ClientFacts;
  now: Date;
  memory?: CallerMemory;
}): string {
  return renderGreeting({
    schoolName: input.facts.school_name,
    assistantName: input.facts.assistant_name,
    now: input.now,
    callerName: input.memory?.name,
  }).hint;
}

function timeOfDay(now: Date): "Good morning" | "Good afternoon" | "Good evening" {
  const word = ukTimeOfDayGreeting(now);
  if (word === "Good Morning") return "Good morning";
  if (word === "Good Afternoon") return "Good afternoon";
  return "Good evening";
}

function withCallerName(line: string, first: string): string {
  const named = `Hi ${first}, nice to hear from you again. ${QUESTION}`;
  if (line.endsWith(QUESTION)) return `${line.slice(0, -QUESTION.length)}${named}`;
  return `${line} ${named}`;
}

function clientOfficeLine(now: Date, facts: ClientFacts, bankHolidays: boolean, availabilityOverride?: string): string {
  if (availabilityOverride === "on_lesson") {
    return "The instructor is on a lesson. The office is not taking live transfers. Take a message or book a callback.";
  }
  if (availabilityOverride === "out_of_hours") {
    return "The office is currently closed. Take a message or book a callback.";
  }
  const { open, bankHoliday } = clientOfficeOpen(now, facts, bankHolidays, availabilityOverride);
  if (open) return "The office is currently open.";
  if (bankHoliday) return "The office is currently closed for a bank holiday.";
  return "The office is currently closed.";
}

export const CLIENT_REPLACE: Record<string, string> = {
  DualControl: "Dual Control",
  ADI: "A D I",
  GBP: "G B P",
};
