/**
 * One-off closures, such as Christmas, for one school.
 * Times are local to that school's time zone (Europe/London for DSS).
 * Edit office-closures.json to add another period. No code change is required.
 * `from` is inclusive. `until` is the reopening moment and is exclusive.
 * `announceFrom` is when Amber starts mentioning it if asked about opening times.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { zonedClock } from "./london-time.js";

export type OfficeClosure = {
  /** Short label for the people editing the list. */
  reason: string;
  /** Inclusive local start, YYYY-MM-DDTHH:mm. */
  from: string;
  /** Exclusive local reopening, YYYY-MM-DDTHH:mm. */
  until: string;
  /** Inclusive local moment to start mentioning this closure. */
  announceFrom: string;
  /** British English sentence to say when someone asks about opening times. */
  spoken: string;
};

const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

type LocalPoint = {
  isoDate: string;
  minuteOfDay: number;
};

function parseLocal(value: string, label: string): LocalPoint {
  const match = LOCAL_TIME.exec(value);
  if (!match) throw new Error(`${label} must be YYYY-MM-DDTHH:mm (got ${value})`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const check = new Date(Date.UTC(year, month - 1, day));
  const real =
    check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
  if (!real || hour > 23 || minute > 59) {
    throw new Error(`${label} is not a real local time (got ${value})`);
  }
  return { isoDate: `${match[1]}-${match[2]}-${match[3]}`, minuteOfDay: hour * 60 + minute };
}

function compare(a: LocalPoint, b: LocalPoint): number {
  if (a.isoDate !== b.isoDate) return a.isoDate < b.isoDate ? -1 : 1;
  return a.minuteOfDay - b.minuteOfDay;
}

function parseClosure(value: unknown, index: number): OfficeClosure {
  if (!value || typeof value !== "object") throw new Error(`Closure ${index} must be an object`);
  const row = value as Record<string, unknown>;
  const reason = typeof row.reason === "string" ? row.reason.trim() : "";
  const spoken = typeof row.spoken === "string" ? row.spoken.trim() : "";
  const from = typeof row.from === "string" ? row.from : "";
  const until = typeof row.until === "string" ? row.until : "";
  const announceFrom = typeof row.announceFrom === "string" && row.announceFrom ? row.announceFrom : from;
  if (!reason) throw new Error(`Closure ${index} needs a reason`);
  if (!spoken) throw new Error(`Closure ${index} needs a spoken sentence`);
  const start = parseLocal(from, `Closure ${index} from`);
  const end = parseLocal(until, `Closure ${index} until`);
  const announce = parseLocal(announceFrom, `Closure ${index} announceFrom`);
  if (compare(end, start) <= 0) throw new Error(`Closure ${index} reopening must be after it starts`);
  if (compare(announce, end) >= 0) throw new Error(`Closure ${index} announceFrom must be before it reopens`);
  return { reason, from, until, announceFrom, spoken };
}

export function loadOfficeClosures(json: unknown): OfficeClosure[] {
  if (!Array.isArray(json)) throw new Error("office-closures.json must be a list");
  return json.map((item, index) => parseClosure(item, index));
}

function readBundledClosures(): OfficeClosure[] {
  const path = fileURLToPath(new URL("./office-closures.json", import.meta.url));
  return loadOfficeClosures(JSON.parse(fs.readFileSync(path, "utf8")) as unknown);
}

/** Closures shipped with Driving School Solutions. */
export const DSS_OFFICE_CLOSURES: readonly OfficeClosure[] = readBundledClosures();

function pointIn(now: Date, timeZone: string): LocalPoint {
  const clock = zonedClock(now, timeZone);
  return { isoDate: clock.isoDate, minuteOfDay: clock.hour * 60 + clock.minute };
}

function covers(now: Date, timeZone: string, closure: OfficeClosure, startField: "from" | "announceFrom"): boolean {
  const point = pointIn(now, timeZone);
  const start = parseLocal(closure[startField], closure.reason);
  const end = parseLocal(closure.until, closure.reason);
  return compare(point, start) >= 0 && compare(point, end) < 0;
}

/** The closure in force at `now`, if the office has not yet reopened. */
export function activeClosure(
  now: Date,
  timeZone: string,
  closures: readonly OfficeClosure[] = DSS_OFFICE_CLOSURES,
): OfficeClosure | null {
  return closures.find((closure) => covers(now, timeZone, closure, "from")) ?? null;
}

/**
 * A closure Amber should mention when asked about opening times.
 * This includes the run-up (announceFrom) as well as the closed period.
 */
export function announcedClosure(
  now: Date,
  timeZone: string,
  closures: readonly OfficeClosure[] = DSS_OFFICE_CLOSURES,
): OfficeClosure | null {
  return closures.find((closure) => covers(now, timeZone, closure, "announceFrom")) ?? null;
}
