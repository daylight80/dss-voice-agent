/**
 * Bundled bank holidays for England and Wales, Scotland, and Northern Ireland.
 * Captured from https://www.gov.uk/bank-holidays.json on 6 December 2026.
 * Covers 2026, 2027 and 2028, which is as far ahead as that feed published
 * on that day. Dates are the days the banks are closed, including substitute
 * days (the feed lists the substitute date, not the weekend it replaces).
 * Amber uses this list only when the live feed and the on-disk cache are
 * both unavailable.
 */

export const BANK_HOLIDAYS_FALLBACK_CAPTURED_ON = "2026-12-06";

export const BANK_HOLIDAY_DIVISIONS = [
  "england-and-wales",
  "scotland",
  "northern-ireland",
] as const;

export type BankHolidayDivision = (typeof BANK_HOLIDAY_DIVISIONS)[number];

export type FallbackBankHoliday = {
  date: string;
  title: string;
  notes: string;
};

export const FALLBACK_BANK_HOLIDAYS: Record<BankHolidayDivision, readonly FallbackBankHoliday[]> = {
  "england-and-wales": [
    { date: "2026-01-01", title: "New Year’s Day", notes: "" },
    { date: "2026-04-03", title: "Good Friday", notes: "" },
    { date: "2026-04-06", title: "Easter Monday", notes: "" },
    { date: "2026-05-04", title: "Early May bank holiday", notes: "" },
    { date: "2026-05-25", title: "Spring bank holiday", notes: "" },
    { date: "2026-08-31", title: "Summer bank holiday", notes: "" },
    { date: "2026-12-25", title: "Christmas Day", notes: "" },
    { date: "2026-12-28", title: "Boxing Day", notes: "Substitute day" },
    { date: "2027-01-01", title: "New Year’s Day", notes: "" },
    { date: "2027-03-26", title: "Good Friday", notes: "" },
    { date: "2027-03-29", title: "Easter Monday", notes: "" },
    { date: "2027-05-03", title: "Early May bank holiday", notes: "" },
    { date: "2027-05-31", title: "Spring bank holiday", notes: "" },
    { date: "2027-08-30", title: "Summer bank holiday", notes: "" },
    { date: "2027-12-27", title: "Christmas Day", notes: "Substitute day" },
    { date: "2027-12-28", title: "Boxing Day", notes: "Substitute day" },
    { date: "2028-01-03", title: "New Year’s Day", notes: "Substitute day" },
    { date: "2028-04-14", title: "Good Friday", notes: "" },
    { date: "2028-04-17", title: "Easter Monday", notes: "" },
    { date: "2028-05-01", title: "Early May bank holiday", notes: "" },
    { date: "2028-05-29", title: "Spring bank holiday", notes: "" },
    { date: "2028-08-28", title: "Summer bank holiday", notes: "" },
    { date: "2028-12-25", title: "Christmas Day", notes: "" },
    { date: "2028-12-26", title: "Boxing Day", notes: "" },
  ],
  "scotland": [
    { date: "2026-01-01", title: "New Year’s Day", notes: "" },
    { date: "2026-01-02", title: "2nd January", notes: "" },
    { date: "2026-04-03", title: "Good Friday", notes: "" },
    { date: "2026-05-04", title: "Early May bank holiday", notes: "" },
    { date: "2026-05-25", title: "Spring bank holiday", notes: "" },
    { date: "2026-06-15", title: "World Cup bank holiday", notes: "" },
    { date: "2026-08-03", title: "Summer bank holiday", notes: "" },
    { date: "2026-11-30", title: "St Andrew’s Day", notes: "" },
    { date: "2026-12-25", title: "Christmas Day", notes: "" },
    { date: "2026-12-28", title: "Boxing Day", notes: "Substitute day" },
    { date: "2027-01-01", title: "New Year’s Day", notes: "" },
    { date: "2027-01-04", title: "2nd January", notes: "Substitute day" },
    { date: "2027-03-26", title: "Good Friday", notes: "" },
    { date: "2027-05-03", title: "Early May bank holiday", notes: "" },
    { date: "2027-05-31", title: "Spring bank holiday", notes: "" },
    { date: "2027-08-02", title: "Summer bank holiday", notes: "" },
    { date: "2027-11-30", title: "St Andrew’s Day", notes: "" },
    { date: "2027-12-27", title: "Christmas Day", notes: "Substitute day" },
    { date: "2027-12-28", title: "Boxing Day", notes: "Substitute day" },
    { date: "2028-01-03", title: "New Year’s Day", notes: "Substitute day" },
    { date: "2028-01-04", title: "2nd January", notes: "Substitute day" },
    { date: "2028-04-14", title: "Good Friday", notes: "" },
    { date: "2028-05-01", title: "Early May bank holiday", notes: "" },
    { date: "2028-05-29", title: "Spring bank holiday", notes: "" },
    { date: "2028-08-07", title: "Summer bank holiday", notes: "" },
    { date: "2028-11-30", title: "St Andrew’s Day", notes: "" },
    { date: "2028-12-25", title: "Christmas Day", notes: "" },
    { date: "2028-12-26", title: "Boxing Day", notes: "" },
  ],
  "northern-ireland": [
    { date: "2026-01-01", title: "New Year’s Day", notes: "" },
    { date: "2026-03-17", title: "St Patrick’s Day", notes: "" },
    { date: "2026-04-03", title: "Good Friday", notes: "" },
    { date: "2026-04-06", title: "Easter Monday", notes: "" },
    { date: "2026-05-04", title: "Early May bank holiday", notes: "" },
    { date: "2026-05-25", title: "Spring bank holiday", notes: "" },
    { date: "2026-07-13", title: "Battle of the Boyne (Orangemen’s Day)", notes: "Substitute day" },
    { date: "2026-08-31", title: "Summer bank holiday", notes: "" },
    { date: "2026-12-25", title: "Christmas Day", notes: "" },
    { date: "2026-12-28", title: "Boxing Day", notes: "Substitute day" },
    { date: "2027-01-01", title: "New Year’s Day", notes: "" },
    { date: "2027-03-17", title: "St Patrick’s Day", notes: "" },
    { date: "2027-03-26", title: "Good Friday", notes: "" },
    { date: "2027-03-29", title: "Easter Monday", notes: "" },
    { date: "2027-05-03", title: "Early May bank holiday", notes: "" },
    { date: "2027-05-31", title: "Spring bank holiday", notes: "" },
    { date: "2027-07-12", title: "Battle of the Boyne (Orangemen’s Day)", notes: "" },
    { date: "2027-08-30", title: "Summer bank holiday", notes: "" },
    { date: "2027-12-27", title: "Christmas Day", notes: "Substitute day" },
    { date: "2027-12-28", title: "Boxing Day", notes: "Substitute day" },
    { date: "2028-01-03", title: "New Year’s Day", notes: "Substitute day" },
    { date: "2028-03-17", title: "St Patrick’s Day", notes: "" },
    { date: "2028-04-14", title: "Good Friday", notes: "" },
    { date: "2028-04-17", title: "Easter Monday", notes: "" },
    { date: "2028-05-01", title: "Early May bank holiday", notes: "" },
    { date: "2028-05-29", title: "Spring bank holiday", notes: "" },
    { date: "2028-07-12", title: "Battle of the Boyne (Orangemen’s Day)", notes: "" },
    { date: "2028-08-28", title: "Summer bank holiday", notes: "" },
    { date: "2028-12-25", title: "Christmas Day", notes: "" },
    { date: "2028-12-26", title: "Boxing Day", notes: "" },
  ],
};
