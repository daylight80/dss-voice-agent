/** Free times from busy periods, opening hours and the school's options. Pure: no database, no network. */

import { zonedClock } from "../../london-time.js";
import { WEEKDAYS, type DayHours, type Weekday } from "../clients/facts.js";
import type { Busy } from "./types.js";

export type Slot = { start: Date; end: Date };

export type SlotInput = {
  now: Date;
  openingHours?: Partial<Record<Weekday, DayHours>>;
  busy: Busy[];
  lessonMinutes: number;
  gapMinutes: number;
  daysAhead: number;
  noticeHours: number;
  isHoliday?: (isoDate: string) => boolean;
  /** What the caller said, such as "Tuesday", "weekday evenings" or 2027-01-05. */
  preferred?: string;
  limit?: number;
};

const ZONE = "Europe/London";
const STEP = 30;
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** The instant at which London clocks read this time on this date. */
export function londonTime(isoDate: string, minutes: number): Date {
  const guess = new Date(`${isoDate}T00:00:00.000Z`).getTime() + minutes * 60_000;
  const seen = zonedClock(new Date(guess), ZONE);
  const shown = new Date(`${seen.isoDate}T00:00:00.000Z`).getTime() + (seen.hour * 60 + seen.minute) * 60_000;
  return new Date(guess - (shown - guess));
}

function minutesOf(clock: string): number {
  const [hour, minute] = clock.split(":").map(Number);
  return hour! * 60 + minute!;
}

function preference(text: string | undefined) {
  const said = (text ?? "").toLowerCase();
  const days = new Set<number>();
  DAY_NAMES.forEach((name, index) => {
    if (said.includes(name)) days.add(index);
  });
  if (said.includes("weekday")) [1, 2, 3, 4, 5].forEach((day) => days.add(day));
  if (said.includes("weekend")) [0, 6].forEach((day) => days.add(day));
  const dates = new Set(said.match(/\d{4}-\d{2}-\d{2}/g) ?? []);
  const window: [number, number] | undefined = said.includes("morning")
    ? [0, 12 * 60]
    : said.includes("afternoon")
      ? [12 * 60, 17 * 60]
      : said.includes("evening")
        ? [17 * 60, 24 * 60]
        : undefined;
  return {
    day: (isoDate: string, weekday: number) => (dates.size ? dates.has(isoDate) : days.size === 0 || days.has(weekday)),
    time: (minute: number) => !window || (minute >= window[0] && minute < window[1]),
  };
}

export function freeSlots(input: SlotInput): Slot[] {
  const hours = input.openingHours;
  if (!hours || !WEEKDAYS.some((day) => hours[day] && !hours[day]!.closed)) return [];
  const limit = input.limit ?? 3;
  const earliest = input.now.getTime() + input.noticeHours * 3_600_000;
  const latest = input.now.getTime() + input.daysAhead * 86_400_000;
  const gap = input.gapMinutes * 60_000;
  const wanted = preference(input.preferred);
  const today = new Date(`${zonedClock(input.now, ZONE).isoDate}T12:00:00.000Z`).getTime();

  type Found = Slot & { wantedDay: boolean; wantedTime: boolean };
  const days: Found[][] = [];
  for (let offset = 0; offset <= input.daysAhead; offset++) {
    const date = new Date(today + offset * 86_400_000);
    const isoDate = date.toISOString().slice(0, 10);
    const weekday = date.getUTCDay();
    const day = hours[DAY_NAMES[weekday]!];
    if (!day || day.closed || input.isHoliday?.(isoDate)) continue;
    const found: Found[] = [];
    for (let minute = minutesOf(day.open); minute + input.lessonMinutes <= minutesOf(day.close); minute += STEP) {
      const start = londonTime(isoDate, minute);
      const end = new Date(start.getTime() + input.lessonMinutes * 60_000);
      if (start.getTime() < earliest || start.getTime() > latest) continue;
      if (input.busy.some((period) => period.start.getTime() < end.getTime() + gap && period.end.getTime() > start.getTime() - gap)) continue;
      found.push({ start, end, wantedDay: wanted.day(isoDate, weekday), wantedTime: wanted.time(minute) });
    }
    if (found.length) days.push(found);
  }

  const rank = (slot: Found) => (slot.wantedDay ? 2 : 0) + (slot.wantedTime ? 1 : 0);
  // The best time on each day, preferred days first: this spreads the offer across the week.
  const best = days.map((found) => [...found].sort((a, b) => rank(b) - rank(a) || +a.start - +b.start)[0]!);
  const chosen: Found[] = best.sort((a, b) => rank(b) - rank(a) || +a.start - +b.start).slice(0, limit);
  // Fewer days than that: add later times from the same days, not overlapping.
  for (const slot of days.flat().sort((a, b) => rank(b) - rank(a) || +a.start - +b.start)) {
    if (chosen.length >= Math.min(limit, 2)) break;
    if (!chosen.some((other) => slot.start < other.end && slot.end > other.start)) chosen.push(slot);
  }
  // Preferred days are said first.
  return chosen.sort((a, b) => rank(b) - rank(a) || +a.start - +b.start).map(({ start, end }) => ({ start, end }));
}

function clockWords(date: Date): string {
  const { hour, minute } = zonedClock(date, ZONE);
  return `${hour % 12 || 12}${minute ? `.${String(minute).padStart(2, "0")}` : ""}${hour < 12 ? "am" : "pm"}`;
}

function dayWords(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, weekday: "long", day: "numeric", month: "long" })
    .format(date)
    .replace(",", "");
}

/** "Tuesday 5 January at 10am", as the receptionist says it. */
export function spokenTime(date: Date): string {
  return `${dayWords(date)} at ${clockWords(date)}`;
}

/** "Tuesday 5 January, 10:00 to 11:00", as an email shows it. */
export function writtenRange(slot: Slot): string {
  const clock = (date: Date) => {
    const { hour, minute } = zonedClock(date, ZONE);
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  };
  return `${dayWords(slot.start)}, ${clock(slot.start)} to ${clock(slot.end)}`;
}
