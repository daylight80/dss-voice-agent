const londonParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((p) => p.type === type)?.value ?? "";
}

/** Calendar date and 24-hour clock in Europe/London (GMT or BST). */
export function formatLondonDateTime(date: Date): { date: string; time: string } {
  const parts = londonParts.formatToParts(date);
  const hour = part(parts, "hour").padStart(2, "0");
  const minute = part(parts, "minute").padStart(2, "0");
  return {
    date: `${part(parts, "weekday")} ${part(parts, "day")} ${part(parts, "month")} ${part(parts, "year")}`,
    time: `${hour}:${minute}`,
  };
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

export type ZonedClock = {
  /** 0 = Sunday … 6 = Saturday, in `timeZone`. */
  weekday: number;
  hour: number;
  minute: number;
  /** YYYY-MM-DD in `timeZone`. */
  isoDate: string;
};

/** Weekday, clock and calendar date in a named IANA time zone, including BST for Europe/London. */
export function zonedClock(now: Date, timeZone: string): ZonedClock {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);

  const weekdayName = part(parts, "weekday");
  const weekday = WEEKDAY_INDEX[weekdayName];
  const year = Number(part(parts, "year"));
  const month = Number(part(parts, "month"));
  const day = Number(part(parts, "day"));
  let hour = Number(part(parts, "hour"));
  const minute = Number(part(parts, "minute"));
  // Some ICU builds format midnight as 24 with hourCycle h23.
  if (hour === 24) hour = 0;

  if (weekday === undefined) {
    throw new Error(`Could not read the weekday in ${timeZone} (got ${weekdayName})`);
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new Error(`Could not read the date in ${timeZone}`);
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`Could not read the hour in ${timeZone} (got ${part(parts, "hour")})`);
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`Could not read the minute in ${timeZone} (got ${part(parts, "minute")})`);
  }

  const isoDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { weekday, hour, minute, isoDate };
}

/** Hour of day in Europe/London (0–23), including BST. */
export function londonHour(now: Date): number {
  return zonedClock(now, "Europe/London").hour;
}

/** Same wording as formatLondonDateTime, for a school's own time zone. */
export function formatZonedDateTime(date: Date, timeZone: string): { date: string; time: string } {
  if (timeZone === "Europe/London") return formatLondonDateTime(date);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  let hour = part(parts, "hour");
  if (hour === "24") hour = "00";
  const minute = part(parts, "minute").padStart(2, "0");
  return {
    date: `${part(parts, "weekday")} ${part(parts, "day")} ${part(parts, "month")} ${part(parts, "year")}`,
    time: `${hour.padStart(2, "0")}:${minute}`,
  };
}

/** Day month year in Europe/London, e.g. "5 November 2026". */
export function formatLondonDay(date: Date): string {
  const parts = londonParts.formatToParts(date);
  return `${part(parts, "day")} ${part(parts, "month")} ${part(parts, "year")}`;
}

export function durationSeconds(start: Date, end: Date): number {
  const ms = end.getTime() - start.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms / 1000);
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  const parts: string[] = [];
  if (hours) parts.push(hours === 1 ? "1 hour" : `${hours} hours`);
  if (minutes) parts.push(minutes === 1 ? "1 minute" : `${minutes} minutes`);
  if (seconds || parts.length === 0) parts.push(seconds === 1 ? "1 second" : `${seconds} seconds`);
  return parts.join(" ");
}
