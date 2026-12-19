import assert from "node:assert/strict";
import test from "node:test";
import {
  DSS_OPENING_HOURS,
  FORMULA_JON_OPENING_HOURS,
  isOpenNow,
  officeAssessment,
  officeStatusLine,
} from "../src/opening-hours.js";
import { DSS_OFFICE_CLOSURES, loadOfficeClosures } from "../src/office-closures.js";

const CHRISTMAS = "We're closed for Christmas from 24 December and back at 9am on Monday 4 January.";

/** December 2026 and January 2027 are Greenwich Mean Time, so UK time matches UTC. */
function london(isoLocal: string): Date {
  return new Date(`${isoLocal}:00.000Z`);
}

test("the shipped closure list is the Christmas shutdown", () => {
  assert.equal(DSS_OFFICE_CLOSURES.length, 1);
  assert.deepEqual(DSS_OFFICE_CLOSURES[0], {
    reason: "Christmas",
    from: "2026-12-24T00:00",
    until: "2027-01-04T09:00",
    announceFrom: "2026-12-10T00:00",
    spoken: CHRISTMAS,
  });
  assert.equal(DSS_OPENING_HOURS.closures, DSS_OFFICE_CLOSURES);
});

test("Christmas closure boundaries, with the weekly hours otherwise unchanged", () => {
  assert.equal(isOpenNow(london("2026-12-23T16:59")), true);
  assert.equal(isOpenNow(london("2026-12-24T00:00")), false);
  assert.equal(isOpenNow(london("2026-12-24T10:00")), false);
  assert.equal(isOpenNow(london("2027-01-02T10:00")), false);
  assert.equal(isOpenNow(london("2027-01-04T08:59")), false);
  assert.equal(isOpenNow(london("2027-01-04T09:00")), true);
  // Formula Jon keeps its own hours. The DSS Christmas list is not applied to that school.
  assert.equal(isOpenNow(london("2026-12-24T10:00"), FORMULA_JON_OPENING_HOURS), true);
  assert.equal(officeAssessment(london("2026-12-24T10:00"), FORMULA_JON_OPENING_HOURS).closure, null);

  const newYear = london("2027-01-01T10:00");
  assert.equal(isOpenNow(newYear), false);
  const bankHolidayOnly = officeAssessment(newYear, { ...DSS_OPENING_HOURS, closures: [] });
  assert.equal(bankHolidayOnly.open, false);
  assert.equal(bankHolidayOnly.bankHoliday, true);
  assert.equal(bankHolidayOnly.closure, null);
});

test("Amber mentions Christmas from 10 December until the office reopens", () => {
  const before = officeStatusLine(london("2026-12-09T10:00"));
  assert.match(before, /The office is currently open/);
  assert.equal(before.includes(CHRISTMAS), false);

  const runUp = officeStatusLine(london("2026-12-10T00:00"));
  assert.match(runUp, /The office is currently closed/);
  assert.match(runUp, /Thursday 10 December 2026, 00:00/);
  assert.ok(runUp.includes(CHRISTMAS));

  const lastOpenAfternoon = officeStatusLine(london("2026-12-23T16:59"));
  assert.match(lastOpenAfternoon, /The office is currently open/);
  assert.ok(lastOpenAfternoon.includes(`If they ask when you are open, also say: "${CHRISTMAS}"`));

  // 19 December 2026 is a Saturday, inside the announcement window that started on 10 December.
  const today = officeStatusLine(london("2026-12-19T10:00"));
  assert.match(today, /Saturday 19 December 2026, 10:00/);
  assert.match(today, /The office is currently closed/);
  assert.ok(today.includes(CHRISTMAS));
  assert.equal(isOpenNow(london("2026-12-19T10:00")), false);

  const closed = officeAssessment(london("2026-12-24T10:00"));
  assert.equal(closed.open, false);
  assert.equal(closed.closure?.reason, "Christmas");
  assert.equal(closed.bankHoliday, false);
  assert.ok(officeStatusLine(london("2026-12-24T10:00")).includes(CHRISTMAS));

  assert.ok(officeStatusLine(london("2027-01-04T08:59")).includes(CHRISTMAS));
  const reopened = officeStatusLine(london("2027-01-04T09:00"));
  assert.match(reopened, /The office is currently open/);
  assert.equal(reopened.includes(CHRISTMAS), false);
  assert.equal(officeAssessment(london("2027-01-04T09:00")).notice, null);
});

test("another closure can be added as data without changing the hours rules", () => {
  const [stocktake] = loadOfficeClosures([
    {
      reason: "Stocktake",
      from: "2026-11-05T12:00",
      until: "2026-11-05T14:00",
      spoken: "We're closed for a stocktake from midday and back at 2pm.",
    },
  ]);
  assert.equal(stocktake.announceFrom, "2026-11-05T12:00");
  const hours = { ...DSS_OPENING_HOURS, closures: [stocktake] };
  assert.equal(isOpenNow(new Date("2026-11-05T11:59:00.000Z"), hours), true);
  assert.equal(isOpenNow(new Date("2026-11-05T12:00:00.000Z"), hours), false);
  assert.equal(isOpenNow(new Date("2026-11-05T13:59:00.000Z"), hours), false);
  assert.equal(isOpenNow(new Date("2026-11-05T14:00:00.000Z"), hours), true);
  assert.match(officeStatusLine(new Date("2026-11-05T13:00:00.000Z"), hours), /closed for a stocktake/);
});
