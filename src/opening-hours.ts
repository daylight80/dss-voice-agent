/**
 * Opening hours for one school or office, in a named IANA time zone.
 * Driving School Solutions and Formula Jon each pass their own OpeningHours
 * into isOpenNow and the prompt helpers. The DSS default is unchanged.
 *
 * Bank holidays come from the school's GOV.UK division. Driving School
 * Solutions observes England and Wales. A school that does not close for
 * bank holidays leaves bankHolidayDivision unset.
 */
import { isBankHoliday, type BankHolidayDivision } from "./bank-holidays.js";
import { formatZonedDateTime, zonedClock } from "./london-time.js";
import {
  activeClosure,
  announcedClosure,
  DSS_OFFICE_CLOSURES,
  type OfficeClosure,
} from "./office-closures.js";

export type OpeningHours = {
  timeZone: string;
  /** Days the office is open. 0 = Sunday, 1 = Monday, … 6 = Saturday. */
  openWeekdays: readonly number[];
  /** Inclusive opening time, in the school's time zone. */
  openHour: number;
  openMinute: number;
  /** Exclusive closing time. 17:00 means the office is closed from 17:00. */
  closeHour: number;
  closeMinute: number;
  /** Spoken hours, British English, for "when are you open?" */
  spoken: string;
  /**
   * GOV.UK bank-holiday division. Those dates are closed all day, including
   * substitute days. Omit when the school does not observe bank holidays.
   */
  bankHolidayDivision?: BankHolidayDivision;
  /** Extra YYYY-MM-DD closures in the school's time zone, on top of the division. */
  extraClosedDates?: readonly string[];
  /**
   * One-off periods such as Christmas. Times in each entry are in `timeZone`.
   * Omit or pass an empty list when the school has none.
   */
  closures?: readonly OfficeClosure[];
};

/** Driving School Solutions office hours, confirmed by Grant on 6 December 2026. */
export const DSS_OPENING_HOURS: OpeningHours = {
  timeZone: "Europe/London",
  openWeekdays: [1, 2, 3, 4, 5],
  openHour: 9,
  openMinute: 0,
  closeHour: 17,
  closeMinute: 0,
  spoken: "Monday to Friday, 9am to 5pm; closed at weekends and on bank holidays",
  bankHolidayDivision: "england-and-wales",
  closures: DSS_OFFICE_CLOSURES,
};

/**
 * Formula Jon Driving School. Seven days, 08:00 to 20:00 UK time, including
 * bank holidays. Confirmed by Grant on 6 December 2026. Closing time is
 * exclusive, so 20:00 is closed.
 */
export const FORMULA_JON_OPENING_HOURS: OpeningHours = {
  timeZone: "Europe/London",
  openWeekdays: [0, 1, 2, 3, 4, 5, 6],
  openHour: 8,
  openMinute: 0,
  closeHour: 20,
  closeMinute: 0,
  spoken: "seven days a week, eight in the morning until eight at night, including bank holidays",
};

export type OfficeAssessment = {
  open: boolean;
  /** True when today's date, in the school's time zone, is one of its bank holidays. */
  bankHoliday: boolean;
  /** One-off closure in force now, such as Christmas. The office is shut for the whole period. */
  closure: OfficeClosure | null;
  /** Closure to mention if they ask about opening times, including the run-up before it starts. */
  notice: OfficeClosure | null;
};

/** Open/closed, including the weekly window and that school's bank holidays. */
export function officeAssessment(now: Date = new Date(), hours: OpeningHours = DSS_OPENING_HOURS): OfficeAssessment {
  const clock = zonedClock(now, hours.timeZone);
  const bankHoliday = hours.bankHolidayDivision
    ? isBankHoliday(clock.isoDate, hours.bankHolidayDivision)
    : false;
  const extraClosed = hours.extraClosedDates?.includes(clock.isoDate) ?? false;
  const closures = hours.closures ?? [];
  const closure = activeClosure(now, hours.timeZone, closures);
  const notice = announcedClosure(now, hours.timeZone, closures);
  const weekdayOpen = hours.openWeekdays.includes(clock.weekday);
  const minuteOfDay = clock.hour * 60 + clock.minute;
  const opens = hours.openHour * 60 + hours.openMinute;
  const closes = hours.closeHour * 60 + hours.closeMinute;
  return {
    open: weekdayOpen && minuteOfDay >= opens && minuteOfDay < closes && !bankHoliday && !extraClosed && !closure,
    bankHoliday,
    closure,
    notice,
  };
}

/** True when `now` falls inside the school's opening hours in that school's time zone. */
export function isOpenNow(now: Date = new Date(), hours: OpeningHours = DSS_OPENING_HOURS): boolean {
  return officeAssessment(now, hours).open;
}

/**
 * Live clock and open/closed status for this call.
 * The spoken greeting must not change; this is for session instructions only.
 */
export function officeStatusLine(now: Date = new Date(), hours: OpeningHours = DSS_OPENING_HOURS): string {
  const { date, time } = formatZonedDateTime(now, hours.timeZone);
  const { open, bankHoliday, closure, notice } = officeAssessment(now, hours);
  const status = open
    ? "The office is currently open."
    : closure
      ? "The office is currently closed."
      : bankHoliday
        ? "The office is currently closed for a bank holiday."
        : "The office is currently closed.";
  const mention = notice
    ? ` If they ask when you are open, also say: "${notice.spoken}"`
    : "";
  const clockLabel = hours.timeZone === "Europe/London" ? "Current UK time" : "Current local time";
  return `${clockLabel}: ${date}, ${time} (${hours.timeZone}). ${status}${mention} Use this to judge whether you may transfer and how to answer if they ask whether the office is open now. Do not mention the clock unless they ask.`;
}
