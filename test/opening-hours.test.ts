import assert from "node:assert/strict";
import test from "node:test";
import { buildCallInstructions } from "../src/call-context.js";
import { AMBER_INSTRUCTIONS } from "../src/amber-prompt.js";
import { DSS_OPENING_HOURS, isOpenNow, officeAssessment, officeStatusLine, type OpeningHours } from "../src/opening-hours.js";

/** Thursday 5 November 2026 is GMT (UTC+0). */
function gmtThursday(ukTime: string): Date {
  return new Date(`2026-11-05T${ukTime}:00.000Z`);
}

test("isOpenNow: weekday boundaries in Greenwich Mean Time", () => {
  assert.equal(isOpenNow(gmtThursday("08:59")), false);
  assert.equal(isOpenNow(gmtThursday("09:00")), true);
  assert.equal(isOpenNow(gmtThursday("16:59")), true);
  assert.equal(isOpenNow(gmtThursday("17:00")), false);
});

test("isOpenNow: closed all day on Saturday", () => {
  // The Saturday afternoon call of 7 November 2026, when Amber wrongly said open until 5pm.
  assert.equal(isOpenNow(new Date("2026-11-07T14:01:00.000Z")), false);
  assert.equal(isOpenNow(new Date("2026-11-07T09:00:00.000Z")), false);
  assert.equal(isOpenNow(new Date("2026-11-07T16:59:00.000Z")), false);
});

test("isOpenNow: closed all day on Sunday", () => {
  assert.equal(isOpenNow(new Date("2026-12-06T12:00:00.000Z")), false);
});

test("isOpenNow: weekday boundaries during British Summer Time", () => {
  // Monday 13 July 2026 is BST (UTC+1). 08:00 UTC is 09:00 in London.
  // It is a bank holiday in Northern Ireland, and an ordinary Monday in England and Wales.
  assert.equal(isOpenNow(new Date("2026-07-13T07:59:00.000Z")), false);
  assert.equal(isOpenNow(new Date("2026-07-13T08:00:00.000Z")), true);
  assert.equal(isOpenNow(new Date("2026-07-13T15:59:00.000Z")), true);
  assert.equal(isOpenNow(new Date("2026-07-13T16:00:00.000Z")), false);
});

test("isOpenNow accepts a different school's hours", () => {
  const saturdayHours: OpeningHours = {
    ...DSS_OPENING_HOURS,
    openWeekdays: [6],
    openHour: 10,
    openMinute: 0,
    closeHour: 14,
    closeMinute: 0,
    bankHolidayDivision: undefined,
    spoken: "Saturday, 10am to 2pm",
  };
  assert.equal(isOpenNow(new Date("2026-11-07T10:00:00.000Z"), saturdayHours), true);
  assert.equal(isOpenNow(new Date("2026-11-07T14:00:00.000Z"), saturdayHours), false);
  assert.equal(isOpenNow(gmtThursday("10:00"), saturdayHours), false);
});

test("England and Wales bank holidays are closed, including substitute days", () => {
  const substituteBoxingDay = new Date("2026-12-28T10:00:00.000Z");
  const nextMorning = new Date("2026-12-29T10:00:00.000Z");
  assert.equal(isOpenNow(substituteBoxingDay), false);
  assert.equal(isOpenNow(new Date("2026-12-28T09:00:00.000Z")), false);
  assert.equal(isOpenNow(new Date("2026-12-28T16:59:00.000Z")), false);
  assert.equal(officeAssessment(substituteBoxingDay).bankHoliday, true);
  // 29 December is not a bank holiday. The Christmas closure keeps the office shut that day.
  assert.equal(officeAssessment(nextMorning).bankHoliday, false);
  assert.equal(isOpenNow(nextMorning), false);
  const withoutClosure: OpeningHours = { ...DSS_OPENING_HOURS, closures: [] };
  assert.equal(isOpenNow(nextMorning, withoutClosure), true);
  assert.equal(isOpenNow(new Date("2026-12-25T10:00:00.000Z")), false);
  assert.equal(isOpenNow(new Date("2026-05-04T10:00:00.000Z")), false);
  assert.equal(isOpenNow(new Date("2026-05-05T10:00:00.000Z")), true);

  const earlyMay = new Date("2026-05-04T09:00:00.000Z");
  const holidayLine = officeStatusLine(earlyMay);
  assert.equal(
    holidayLine,
    "Current UK time: Monday 4 May 2026, 10:00 (Europe/London). The office is currently closed for a bank holiday. Use this to judge whether you may transfer and how to answer if they ask whether the office is open now. Do not mention the clock unless they ask.",
  );
  assert.equal(buildCallInstructions({ now: earlyMay }), `${AMBER_INSTRUCTIONS}\n\n${holidayLine}`);
});

test("bank holidays follow the school's division", () => {
  const scotland: OpeningHours = {
    ...DSS_OPENING_HOURS,
    bankHolidayDivision: "scotland",
    spoken: "Monday to Friday, 9am to 5pm; closed at weekends and on Scottish bank holidays",
  };
  const northernIreland: OpeningHours = {
    ...DSS_OPENING_HOURS,
    bankHolidayDivision: "northern-ireland",
    spoken: "Monday to Friday, 9am to 5pm; closed at weekends and on Northern Ireland bank holidays",
  };
  const ignoresHolidays: OpeningHours = {
    ...DSS_OPENING_HOURS,
    bankHolidayDivision: undefined,
    closures: [],
    extraClosedDates: ["2026-11-05"],
    spoken: "Monday to Friday, 9am to 5pm",
  };

  // 2 January 2026 is a bank holiday in Scotland only. 10:00 is inside the weekly window.
  assert.equal(isOpenNow(new Date("2026-01-02T10:00:00.000Z")), true);
  assert.equal(isOpenNow(new Date("2026-01-02T10:00:00.000Z"), scotland), false);

  // 15 June 2026 is the World Cup bank holiday in Scotland. 09:00 UTC is 10:00 BST.
  assert.equal(isOpenNow(new Date("2026-06-15T09:00:00.000Z")), true);
  assert.equal(isOpenNow(new Date("2026-06-15T09:00:00.000Z"), scotland), false);

  // 13 July 2026 is a substitute bank holiday in Northern Ireland. 08:00 UTC is 09:00 BST.
  assert.equal(isOpenNow(new Date("2026-07-13T08:00:00.000Z"), northernIreland), false);

  // A school can ignore the bank-holiday calendar and still add its own closed dates.
  assert.equal(isOpenNow(new Date("2026-12-28T10:00:00.000Z"), ignoresHolidays), true);
  assert.equal(isOpenNow(gmtThursday("10:00"), ignoresHolidays), false);
});

test("call instructions include the UK clock and open or closed status", () => {
  const openAt = new Date("2026-11-05T13:03:00.000Z");
  const closedAt = new Date("2026-11-07T14:01:00.000Z");
  const openLine = officeStatusLine(openAt);
  const closedLine = officeStatusLine(closedAt);

  assert.equal(
    openLine,
    "Current UK time: Thursday 5 November 2026, 13:03 (Europe/London). The office is currently open. Use this to judge whether you may transfer and how to answer if they ask whether the office is open now. Do not mention the clock unless they ask.",
  );
  assert.equal(
    closedLine,
    "Current UK time: Saturday 7 November 2026, 14:01 (Europe/London). The office is currently closed. Use this to judge whether you may transfer and how to answer if they ask whether the office is open now. Do not mention the clock unless they ask.",
  );

  assert.equal(buildCallInstructions({ now: openAt }), `${AMBER_INSTRUCTIONS}\n\n${openLine}`);
  assert.equal(buildCallInstructions({ now: closedAt }), `${AMBER_INSTRUCTIONS}\n\n${closedLine}`);
  assert.match(AMBER_INSTRUCTIONS, /Monday to Friday, 9am to 5pm; closed at weekends and on bank holidays/);
  assert.equal(AMBER_INSTRUCTIONS.includes("currently open"), false);
  assert.equal(AMBER_INSTRUCTIONS.includes("currently closed"), false);
});
