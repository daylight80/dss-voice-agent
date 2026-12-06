/**
 * England, Wales, Scotland and Northern Ireland bank holidays.
 *
 * The live source is the GOV.UK bank holidays feed. A successful response
 * replaces the calendar in memory and is written under DATA_DIR so a later
 * restart can still answer if the feed is down. If there is no saved calendar
 * either, the bundled list in bank-holidays-fallback.ts is used. A call never
 * waits on the network: isBankHoliday reads whatever calendar is already loaded.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  BANK_HOLIDAY_DIVISIONS,
  FALLBACK_BANK_HOLIDAYS,
  type BankHolidayDivision,
} from "./bank-holidays-fallback.js";

export type { BankHolidayDivision };
export { BANK_HOLIDAY_DIVISIONS };

export const GOVUK_BANK_HOLIDAYS_URL = "https://www.gov.uk/bank-holidays.json";

/** How often a healthy feed is fetched again. */
export const BANK_HOLIDAY_REFRESH_MS = 12 * 60 * 60 * 1000;

/** How soon to try again after a failed fetch. The current calendar stays in use. */
export const BANK_HOLIDAY_RETRY_MS = 15 * 60 * 1000;

/**
 * A real GOV.UK division has many more dates than this (history plus future years).
 * Fewer than this is treated as a broken payload so a short response cannot wipe
 * the calendar and mark bank holidays as open.
 */
const MIN_DATES_PER_DIVISION = 8;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type BankHolidaySource = "fallback" | "disk" | "govuk";

export type BankHolidayRefreshResult = {
  ok: boolean;
  source: BankHolidaySource;
  error?: string;
};

type DateLists = Record<BankHolidayDivision, string[]>;

type Calendar = {
  dates: Record<BankHolidayDivision, ReadonlySet<string>>;
  source: BankHolidaySource;
  fetchedAt: string | null;
};

export type BankHolidayRefreshOptions = {
  /** Test hook. Production uses global fetch. */
  fetchImpl?: typeof fetch;
  /** Where to read and write the last good feed. Null keeps the result in memory only. */
  cacheFile?: string | null;
  timeoutMs?: number;
  /** Test hook. Production schedules with setTimeout. */
  schedule?: (delayMs: number, run: () => void) => void;
};

function listsFromFallback(): DateLists {
  const lists = {} as DateLists;
  for (const division of BANK_HOLIDAY_DIVISIONS) {
    lists[division] = FALLBACK_BANK_HOLIDAYS[division].map((event) => event.date);
  }
  return lists;
}

function calendarFromLists(lists: DateLists, source: BankHolidaySource, fetchedAt: string | null): Calendar {
  const dates = {} as Calendar["dates"];
  for (const division of BANK_HOLIDAY_DIVISIONS) {
    dates[division] = new Set(lists[division]);
  }
  return { dates, source, fetchedAt };
}

function isValidDate(iso: string): boolean {
  if (!DATE_RE.test(iso)) return false;
  const [year, month, day] = iso.split("-").map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function acceptLists(lists: DateLists | null): lists is DateLists {
  if (!lists) return false;
  return BANK_HOLIDAY_DIVISIONS.every((division) => lists[division].length >= MIN_DATES_PER_DIVISION);
}

function parseDateLists(value: unknown): DateLists | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const lists = {} as DateLists;
  for (const division of BANK_HOLIDAY_DIVISIONS) {
    const raw = record[division];
    if (!Array.isArray(raw)) return null;
    const dates: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || !isValidDate(item)) return null;
      dates.push(item);
    }
    lists[division] = [...new Set(dates)];
  }
  return acceptLists(lists) ? lists : null;
}

function parseGovUkFeed(body: unknown): DateLists | null {
  if (!body || typeof body !== "object") return null;
  const feed = body as Record<string, unknown>;
  const raw = {} as Record<BankHolidayDivision, unknown>;
  for (const division of BANK_HOLIDAY_DIVISIONS) {
    const block = feed[division];
    if (!block || typeof block !== "object") return null;
    const events = (block as { events?: unknown }).events;
    if (!Array.isArray(events)) return null;
    const dates: unknown[] = [];
    for (const event of events) {
      if (!event || typeof event !== "object") return null;
      dates.push((event as { date?: unknown }).date);
    }
    raw[division] = dates;
  }
  return parseDateLists(raw);
}

const bundled = listsFromFallback();
if (!acceptLists(bundled)) {
  throw new Error("Bundled bank holiday calendar is incomplete");
}

let calendar: Calendar = calendarFromLists(bundled, "fallback", null);
let refreshInFlight: Promise<BankHolidayRefreshResult> | null = null;
let bootPromise: Promise<void> | null = null;

export function bankHolidaySource(): BankHolidaySource {
  return calendar.source;
}

export function isBankHoliday(isoDate: string, division: BankHolidayDivision): boolean {
  return calendar.dates[division].has(isoDate);
}

/** Restore the bundled calendar. Tests use this so a feed fixture cannot leak. */
export function resetBankHolidaysForTests(): void {
  calendar = calendarFromLists(bundled, "fallback", null);
  refreshInFlight = null;
  bootPromise = null;
}

export async function loadBankHolidayCache(cacheFile: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await fs.readFile(cacheFile, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") console.warn("[bank-holidays] could not read the calendar cache");
    return false;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      console.warn("[bank-holidays] ignoring an unusable calendar cache");
      return false;
    }
    const record = parsed as { fetchedAt?: unknown; dates?: unknown };
    if (typeof record.fetchedAt !== "string" || !record.dates) {
      console.warn("[bank-holidays] ignoring an unusable calendar cache");
      return false;
    }
    const lists = parseDateLists(record.dates);
    if (!lists) {
      console.warn("[bank-holidays] ignoring an unusable calendar cache");
      return false;
    }
    calendar = calendarFromLists(lists, "disk", record.fetchedAt);
    return true;
  } catch {
    console.warn("[bank-holidays] ignoring an unusable calendar cache");
    return false;
  }
}

async function writeBankHolidayCache(cacheFile: string, lists: DateLists, fetchedAt: string): Promise<void> {
  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.tmp`;
  const body = JSON.stringify({ fetchedAt, dates: lists });
  await fs.writeFile(tmp, body);
  try {
    await fs.rename(tmp, cacheFile);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Fetch the GOV.UK feed and, when it is usable, replace the calendar.
 * A failed fetch leaves the current calendar (bundled, disk, or the last good feed) in place.
 */
export function refreshBankHolidays(options?: BankHolidayRefreshOptions): Promise<BankHolidayRefreshResult> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = refreshOnce(options).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function refreshOnce(options?: BankHolidayRefreshOptions): Promise<BankHolidayRefreshResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 5000;
  try {
    const response = await fetchImpl(GOVUK_BANK_HOLIDAYS_URL, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      return { ok: false, source: calendar.source, error: `HTTP ${response.status}` };
    }
    const lists = parseGovUkFeed(await response.json());
    if (!lists) {
      return { ok: false, source: calendar.source, error: "response was not a usable calendar" };
    }
    const fetchedAt = new Date().toISOString();
    calendar = calendarFromLists(lists, "govuk", fetchedAt);
    if (options?.cacheFile) {
      try {
        await writeBankHolidayCache(options.cacheFile, lists, fetchedAt);
      } catch {
        console.warn("[bank-holidays] could not save the calendar cache");
      }
    }
    return { ok: true, source: "govuk" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "GOV.UK bank holidays feed failed";
    return { ok: false, source: calendar.source, error: message };
  }
}

function defaultSchedule(delayMs: number, run: () => void): void {
  const timer = setTimeout(run, delayMs);
  timer.unref();
}

/**
 * Load a saved calendar, then keep refreshing the GOV.UK feed.
 * The returned promise resolves after the first attempt. Later attempts are scheduled.
 * Safe to call once at process start. It does not block incoming calls.
 */
export function startBankHolidayRefresh(options?: BankHolidayRefreshOptions): Promise<void> {
  if (bootPromise) return bootPromise;
  const schedule = options?.schedule ?? defaultSchedule;

  const refreshAndSchedule = async (): Promise<void> => {
    const result = await refreshBankHolidays(options);
    if (!result.ok) {
      console.warn(
        `[bank-holidays] GOV.UK feed unavailable (${result.error ?? "unknown"}). Using the ${bankHolidaySource()} calendar.`,
      );
    }
    const delay = result.ok ? BANK_HOLIDAY_REFRESH_MS : BANK_HOLIDAY_RETRY_MS;
    schedule(delay, () => {
      void refreshAndSchedule();
    });
  };

  bootPromise = (async () => {
    if (options?.cacheFile) await loadBankHolidayCache(options.cacheFile);
    await refreshAndSchedule();
  })();
  return bootPromise;
}
