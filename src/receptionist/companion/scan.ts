import type pg from "pg";
import { parseFacts, type ClientFacts, type LessonTypes } from "../clients/facts.js";
import { enqueueScan, scanStatus, type ScanDeps } from "../scan/job.js";
import { checkScanUrl } from "../scan/url-safety.js";

export const APP_SCANS_PER_30_DAYS = 3;
export const SERVICE_KEYS = ["manual", "automatic", "refresher", "motorway", "pass_plus", "intensive"] as const;
export type ServiceKey = (typeof SERVICE_KEYS)[number];
export type Services = Record<ServiceKey, boolean>;

export function servicesFrom(lessons: Partial<LessonTypes> | undefined): Services {
  return Object.fromEntries(SERVICE_KEYS.map((key) => [key, lessons?.[key] === true])) as Services;
}

export async function appScansLeft(pool: pg.Pool, clientId: string, now: Date): Promise<number> {
  const used = await pool.query<{ n: number }>(
    `select count(*)::int as n from scan_runs
     where client_id = $1 and source = 'app' and started_at > $2::timestamptz - interval '30 days'`,
    [clientId, now],
  );
  return Math.max(0, APP_SCANS_PER_30_DAYS - (used.rows[0]?.n ?? 0));
}

async function savedSchool(pool: pg.Pool, clientId: string): Promise<{ website: string; facts: Partial<ClientFacts> }> {
  const row = await pool.query<{ website_url: string | null; facts: unknown }>(
    "select website_url, facts from clients where id = $1",
    [clientId],
  );
  const parsed = parseFacts(row.rows[0]?.facts);
  const facts = parsed.ok ? parsed.facts : ((row.rows[0]?.facts ?? {}) as Partial<ClientFacts>);
  return { website: row.rows[0]?.website_url ?? facts.website_url ?? "", facts };
}

export async function startAppScan(
  pool: pg.Pool,
  clientId: string,
  now: Date,
  deps: ScanDeps = {},
): Promise<{ ok: true; scanId: string } | { ok: false; status: number; error: string }> {
  const { website } = await savedSchool(pool, clientId);
  if (!website) return { ok: false, status: 400, error: "No website address is saved for your school." };
  const checked = await checkScanUrl(website, deps.lookup);
  if (!checked.ok) return { ok: false, status: 400, error: "Your saved website address cannot be read." };
  const queued = await enqueueScan(pool, { clientId, startUrl: checked.url.href, now, source: "app" }, deps);
  if (!queued.started) {
    return { ok: false, status: 429, error: "You have used your 3 website scans for the last 30 days." };
  }
  return { ok: true, scanId: queued.id };
}

export type Suggestions = {
  services: ServiceKey[];
  areas: string[];
  prices: Array<{ label: string; amount_pence: number; current_amount_pence: number | null }>;
};

// Facts with these flags are unclear on the page, so they are never suggested.
const UNCLEAR = new Set(["call_for_prices", "image_only", "conflict", "hours_unclear"]);

/** Only additions and price changes. A scan never suggests switching off or removing anything. */
export async function readAppScan(
  pool: pg.Pool,
  clientId: string,
  scanId: string,
): Promise<{ status: "working" | "done" | "failed"; suggestions?: Suggestions } | undefined> {
  const run = await scanStatus(pool, clientId, scanId);
  if (!run) return undefined;
  if (run.status === "queued" || run.status === "running") return { status: "working" };
  if (run.status !== "done" && run.status !== "partial") return { status: "failed" };
  const found = await pool.query<{ field: string; value: unknown; flag: string | null }>(
    "select field, value, flag from scan_facts where scan_run_id = $1 and client_id = $2",
    [scanId, clientId],
  );
  const { facts } = await savedSchool(pool, clientId);
  const on = servicesFrom(facts.lesson_types);
  const areas = new Set((facts.areas ?? []).map((area) => area.toLowerCase()));
  const prices = new Map((facts.prices ?? []).map((price) => [price.label.toLowerCase(), price.amount_pence]));
  const suggestions: Suggestions = { services: [], areas: [], prices: [] };
  for (const fact of found.rows) {
    if (!Array.isArray(fact.value) || (fact.flag && UNCLEAR.has(fact.flag))) continue;
    if (fact.field === "lesson_types") {
      suggestions.services = SERVICE_KEYS.filter((key) => (fact.value as unknown[]).includes(key) && !on[key]);
    }
    if (fact.field === "areas") {
      suggestions.areas = (fact.value as string[]).filter((area) => !areas.has(area.toLowerCase()));
    }
    if (fact.field === "prices") {
      for (const price of fact.value as Array<{ label: string; amount_pence: number }>) {
        const current = prices.get(price.label.toLowerCase()) ?? null;
        if (current !== price.amount_pence) {
          suggestions.prices.push({ label: price.label, amount_pence: price.amount_pence, current_amount_pence: current });
        }
      }
    }
  }
  return { status: "done", suggestions };
}
