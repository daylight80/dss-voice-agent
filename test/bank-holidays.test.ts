import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BANK_HOLIDAY_DIVISIONS,
  BANK_HOLIDAY_REFRESH_MS,
  BANK_HOLIDAY_RETRY_MS,
  GOVUK_BANK_HOLIDAYS_URL,
  bankHolidaySource,
  isBankHoliday,
  loadBankHolidayCache,
  refreshBankHolidays,
  resetBankHolidaysForTests,
  startBankHolidayRefresh,
} from "../src/bank-holidays.js";
import { FALLBACK_BANK_HOLIDAYS, type BankHolidayDivision } from "../src/bank-holidays-fallback.js";
import { DSS_OPENING_HOURS, isOpenNow } from "../src/opening-hours.js";

const SUBSTITUTE_BOXING_DAY = "2026-12-28";
const NEXT_WORKING_DAY = "2026-12-29";

/** 29 December is inside the Christmas closure, so bank-holiday checks ignore that list. */
const hoursOnly = { ...DSS_OPENING_HOURS, closures: [] };

function fallbackLists(extra?: { division: BankHolidayDivision; date: string }): Record<BankHolidayDivision, string[]> {
  const lists = {} as Record<BankHolidayDivision, string[]>;
  for (const division of BANK_HOLIDAY_DIVISIONS) {
    lists[division] = FALLBACK_BANK_HOLIDAYS[division].map((event) => event.date);
  }
  if (extra && !lists[extra.division].includes(extra.date)) {
    lists[extra.division] = [...lists[extra.division], extra.date];
  }
  return lists;
}

function feedOf(lists: Record<BankHolidayDivision, string[]>): unknown {
  const body: Record<string, { division: string; events: Array<{ date: string; title: string }> }> = {};
  for (const division of BANK_HOLIDAY_DIVISIONS) {
    body[division] = {
      division,
      events: lists[division].map((date) => ({ date, title: "Bank holiday" })),
    };
  }
  return body;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("the bundled calendar closes the 2026 substitute Boxing Day and not the next morning", () => {
  resetBankHolidaysForTests();
  const boxingDay = FALLBACK_BANK_HOLIDAYS["england-and-wales"].find((event) => event.date === SUBSTITUTE_BOXING_DAY);
  assert.equal(boxingDay?.title, "Boxing Day");
  assert.equal(boxingDay?.notes, "Substitute day");
  assert.equal(isBankHoliday(SUBSTITUTE_BOXING_DAY, "england-and-wales"), true);
  assert.equal(isBankHoliday(NEXT_WORKING_DAY, "england-and-wales"), false);
  assert.equal(isOpenNow(new Date("2026-12-28T10:00:00.000Z"), hoursOnly), false);
  assert.equal(isOpenNow(new Date("2026-12-29T10:00:00.000Z"), hoursOnly), true);
  assert.equal(bankHolidaySource(), "fallback");
});

test("a feed outage keeps the bundled calendar", async () => {
  resetBankHolidaysForTests();
  const warn = test.mock.method(console, "warn", () => undefined);
  try {
    const failed = await refreshBankHolidays({
      cacheFile: null,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.source, "fallback");
    assert.match(failed.error ?? "", /offline/);

    const http = await refreshBankHolidays({
      cacheFile: null,
      fetchImpl: async () => jsonResponse({ error: "nope" }, 503),
    });
    assert.equal(http.ok, false);
    assert.equal(http.error, "HTTP 503");

    const shortFeed = feedOf({
      "england-and-wales": [SUBSTITUTE_BOXING_DAY],
      scotland: [SUBSTITUTE_BOXING_DAY],
      "northern-ireland": [SUBSTITUTE_BOXING_DAY],
    });
    const truncated = await refreshBankHolidays({
      cacheFile: null,
      fetchImpl: async () => jsonResponse(shortFeed),
    });
    assert.equal(truncated.ok, false);
    assert.equal(truncated.error, "response was not a usable calendar");

    assert.equal(isOpenNow(new Date("2026-12-28T10:00:00.000Z"), hoursOnly), false);
    assert.equal(isOpenNow(new Date("2026-12-29T10:00:00.000Z"), hoursOnly), true);
    assert.equal(bankHolidaySource(), "fallback");
  } finally {
    warn.mock.restore();
    resetBankHolidaysForTests();
  }
});

test("a usable feed replaces the calendar and a later outage keeps that feed", async () => {
  resetBankHolidaysForTests();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bank-holidays-"));
  const cacheFile = path.join(dir, "bank-holidays.json");
  const lists = fallbackLists({ division: "england-and-wales", date: NEXT_WORKING_DAY });
  let requested = "";
  try {
    const refreshed = await refreshBankHolidays({
      cacheFile,
      fetchImpl: async (input) => {
        requested = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return jsonResponse(feedOf(lists));
      },
    });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.source, "govuk");
    assert.equal(requested, GOVUK_BANK_HOLIDAYS_URL);
    assert.equal(bankHolidaySource(), "govuk");
    assert.equal(isOpenNow(new Date("2026-12-29T10:00:00.000Z"), hoursOnly), false);

    const saved = JSON.parse(await fs.readFile(cacheFile, "utf8")) as {
      dates: Record<BankHolidayDivision, string[]>;
    };
    assert.equal(saved.dates["england-and-wales"].includes(NEXT_WORKING_DAY), true);

    const outage = await refreshBankHolidays({
      cacheFile,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(outage.ok, false);
    assert.equal(outage.source, "govuk");
    assert.equal(isOpenNow(new Date("2026-12-29T10:00:00.000Z"), hoursOnly), false);
    assert.equal(JSON.parse(await fs.readFile(cacheFile, "utf8")).dates["england-and-wales"].includes(NEXT_WORKING_DAY), true);

    resetBankHolidaysForTests();
    assert.equal(isOpenNow(new Date("2026-12-29T10:00:00.000Z"), hoursOnly), true);
    assert.equal(await loadBankHolidayCache(cacheFile), true);
    assert.equal(bankHolidaySource(), "disk");
    assert.equal(isOpenNow(new Date("2026-12-29T10:00:00.000Z"), hoursOnly), false);
  } finally {
    resetBankHolidaysForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("startup uses a saved calendar when the feed is down, and ignores a corrupt cache", async () => {
  resetBankHolidaysForTests();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bank-holidays-boot-"));
  const cacheFile = path.join(dir, "bank-holidays.json");
  const warn = test.mock.method(console, "warn", () => undefined);
  try {
    const seeded = await refreshBankHolidays({
      cacheFile,
      fetchImpl: async () => jsonResponse(feedOf(fallbackLists({ division: "england-and-wales", date: NEXT_WORKING_DAY }))),
    });
    assert.equal(seeded.ok, true);
    resetBankHolidaysForTests();

    const delays: number[] = [];
    await startBankHolidayRefresh({
      cacheFile,
      fetchImpl: async () => {
        throw new Error("offline");
      },
      schedule: (delay) => {
        delays.push(delay);
      },
    });
    assert.equal(bankHolidaySource(), "disk");
    assert.equal(isBankHoliday(NEXT_WORKING_DAY, "england-and-wales"), true);
    assert.deepEqual(delays, [BANK_HOLIDAY_RETRY_MS]);

    resetBankHolidaysForTests();
    await fs.writeFile(cacheFile, "{not json");
    assert.equal(await loadBankHolidayCache(cacheFile), false);
    assert.equal(bankHolidaySource(), "fallback");
    assert.equal(isBankHoliday(NEXT_WORKING_DAY, "england-and-wales"), false);

    const successDelays: number[] = [];
    await startBankHolidayRefresh({
      cacheFile: null,
      fetchImpl: async () => jsonResponse(feedOf(fallbackLists())),
      schedule: (delay) => {
        successDelays.push(delay);
      },
    });
    assert.equal(bankHolidaySource(), "govuk");
    assert.deepEqual(successDelays, [BANK_HOLIDAY_REFRESH_MS]);
  } finally {
    warn.mock.restore();
    resetBankHolidaysForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
