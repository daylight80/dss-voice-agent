import type pg from "pg";
import { receptionistConfig } from "../config.js";
import { crawlSite, type CrawlDeps, type CrawlResult } from "./crawler.js";
import type { ScanModel } from "./schema.js";
import { EXTRACTION_INSTRUCTION } from "./schema.js";
import { checkModelFacts, proposeFromPages, type PageRecord } from "./rules.js";
import { saveScanFacts } from "./store.js";

export type ScanDeps = CrawlDeps & { model?: ScanModel };

export type ScanStatus = {
  id: string;
  status: string;
  failureReason: string | null;
  pagesFetched: number;
  startUrl: string;
};

const running = new Set<Promise<void>>();
let active = 0;

/** Queue a scan. The request returns before the crawl finishes. At most two run at once. */
export async function enqueueScan(
  pool: pg.Pool,
  input: { clientId: string; startUrl: string; now?: Date; source?: "signup" | "app" },
  deps: ScanDeps = {},
): Promise<{ id: string; started: boolean; reason?: string }> {
  const now = input.now ?? new Date();
  const source = input.source ?? "signup";
  // Sign-up has a lifetime limit; the app has its own, over the last 30 days.
  const count = await pool.query<{ n: number }>(
    `select count(*)::int as n from scan_runs
     where client_id = $1 and source = $2
       and ($2 = 'signup' or started_at > $3::timestamptz - interval '30 days')`,
    [input.clientId, source, now],
  );
  const limit = source === "app" ? 3 : receptionistConfig.scanMaxRunsPerClient;
  if ((count.rows[0]?.n ?? 0) >= limit) {
    return { id: "", started: false, reason: "limit" };
  }
  // App scans are kept for at least 31 days so the 30-day limit can count them.
  const days = Math.max(receptionistConfig.defaultRetentionDays, source === "app" ? 31 : 0);
  const purge = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const created = await pool.query<{ id: string }>(
    `insert into scan_runs (client_id, start_url, status, purge_after, source, started_at)
     values ($1, $2, 'queued', $3, $4, $5) returning id`,
    [input.clientId, input.startUrl, purge, source, now],
  );
  const id = created.rows[0].id;
  // An error here must not go unhandled: Node would stop the server and drop live calls.
  const job = runWhenFree(pool, id, input.startUrl, deps).catch(async (err: unknown) => {
    console.error("[scan] failed", err instanceof Error ? err.message : "error");
    await pool
      .query("update scan_runs set status = 'failed', failure_reason = 'error', finished_at = now() where id = $1", [id])
      .catch(() => console.error("[scan] could not mark the run failed"));
  });
  running.add(job);
  void job.finally(() => running.delete(job));
  return { id, started: true };
}

export async function scanStatus(pool: pg.Pool, clientId: string, scanId: string): Promise<ScanStatus | undefined> {
  const row = await pool.query<{
    id: string;
    status: string;
    failure_reason: string | null;
    pages_fetched: number;
    start_url: string;
  }>(
    `select id, status, failure_reason, pages_fetched, start_url from scan_runs where id = $1 and client_id = $2`,
    [scanId, clientId],
  );
  const found = row.rows[0];
  if (!found) return undefined;
  return {
    id: found.id,
    status: found.status,
    failureReason: found.failure_reason,
    pagesFetched: found.pages_fetched,
    startUrl: found.start_url,
  };
}

/** Wait for scans started in this process. Tests use this instead of sleeping on a timer. */
export async function settleScans(): Promise<void> {
  while (running.size > 0 || active > 0) {
    await Promise.all([...running]);
  }
}

async function runWhenFree(pool: pg.Pool, id: string, startUrl: string, deps: CrawlDeps): Promise<void> {
  while (active >= 2) await new Promise((resolve) => setTimeout(resolve, 10));
  active += 1;
  try {
    await executeScan(pool, id, startUrl, deps);
  } finally {
    active -= 1;
  }
}

export async function executeScan(pool: pg.Pool, id: string, startUrl: string, deps: ScanDeps = {}): Promise<CrawlResult> {
  await pool.query("update scan_runs set status = 'running' where id = $1", [id]);
  const result = await crawlSite(startUrl, deps);
  const client = await pool.query<{ client_id: string }>("select client_id from scan_runs where id = $1", [id]);
  const records: PageRecord[] = [];
  for (const page of result.pages) {
    await pool.query(
      `insert into scan_pages (scan_run_id, url, http_status, content_type, bytes)
       values ($1, $2, $3, $4, $5)
       on conflict (scan_run_id, url) do nothing`,
      [id, page.url, page.status || null, page.contentType || null, page.bytes],
    );
    if (page.extracted && !page.skipped) {
      records.push({ url: page.url, text: page.extracted.text, extracted: page.extracted });
    }
  }
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  if (records.length && client.rows[0]) {
    let raw: unknown = proposeFromPages(records);
    if (deps.model) {
      try {
        const answer = await deps.model.extract({
          instruction: EXTRACTION_INSTRUCTION,
          pages: records.map((page) => ({ url: page.url, text: page.text.slice(0, 8000) })),
        });
        raw = answer.facts;
        inputTokens = answer.inputTokens;
        outputTokens = answer.outputTokens;
      } catch {
        raw = proposeFromPages(records);
      }
    }
    await saveScanFacts(pool, id, client.rows[0].client_id, checkModelFacts(raw, records));
  }
  await pool.query(
    `update scan_runs
     set status = $2, failure_reason = $3, pages_fetched = $4, input_tokens = $5, output_tokens = $6,
         model = $7, finished_at = now()
     where id = $1`,
    [id, result.status, result.failureReason ?? null, result.pages.length, inputTokens, outputTokens, deps.model ? receptionistConfig.scanModel : null],
  );
  return result;
}
