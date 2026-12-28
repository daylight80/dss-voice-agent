import { receptionistConfig } from "../config.js";
import { extractPage, linkScore, type ExtractedPage } from "./extract-text.js";
import { robotsDecision, sitemapUrls } from "./robots.js";
import { checkScanUrl, sameSite, type AddressLookup, type UrlSafety } from "./url-safety.js";

export type FetchedPage = {
  url: string;
  status: number;
  contentType: string;
  bytes: number;
  extracted?: ExtractedPage;
  skipped?: string;
};

export type CrawlResult = {
  status: "done" | "partial" | "failed" | "blocked";
  failureReason?: string;
  pages: FetchedPage[];
  robotsBlocked: boolean;
};

export type CrawlDeps = {
  fetchImpl?: typeof fetch;
  lookup?: AddressLookup;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxPages?: number;
  maxBytes?: number;
  timeoutMs?: number;
  budgetMs?: number;
  userAgent?: string;
};

type ResponseLike = {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
  url?: string;
};

/**
 * Breadth-first crawl of one site. Unsafe addresses are refused before any
 * request. Page text is returned to the caller and is not stored here.
 */
export async function crawlSite(startRaw: string, deps: CrawlDeps = {}): Promise<CrawlResult> {
  const lookup = deps.lookup;
  const checked = await checkScanUrl(startRaw, lookup);
  if (!checked.ok) return { status: "blocked", failureReason: "unsafe_url", pages: [], robotsBlocked: false };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const started = now();
  const maxPages = deps.maxPages ?? receptionistConfig.scanMaxPages;
  const maxBytes = deps.maxBytes ?? receptionistConfig.scanMaxBytesPerPage;
  const timeoutMs = deps.timeoutMs ?? receptionistConfig.scanTimeoutMs;
  const budgetMs = deps.budgetMs ?? receptionistConfig.scanTotalBudgetMs;
  const userAgent = deps.userAgent ?? receptionistConfig.scanUserAgent;
  const origin = checked.url;

  const robotsUrl = new URL("/robots.txt", origin);
  const robots = await getText(fetchImpl, robotsUrl, userAgent, timeoutMs, maxBytes, lookup);
  // A cut-off robots file could lose its Disallow lines, so an oversized one blocks the scan.
  if (robots.blocked || robots.tooLarge) {
    return { status: "blocked", failureReason: "robots_disallowed", pages: [], robotsBlocked: true };
  }
  const robotsBody = robots.status === 404 ? "" : robots.text;
  const homePath = `${origin.pathname || "/"}${origin.search}`;
  const homeRule = robotsDecision(robotsBody, userAgent, homePath);
  if (!homeRule.allowed) {
    return { status: "blocked", failureReason: "robots_disallowed", pages: [], robotsBlocked: true };
  }
  const delayMs = Math.max(1000, Math.round((homeRule.crawlDelaySeconds || 1) * 1000));

  const queue: URL[] = [origin];
  const seen = new Set<string>([normalise(origin)]);
  if (robots.status === 200 || robots.status === 404) {
    const mapUrl = new URL("/sitemap.xml", origin);
    if (robotsDecision(robotsBody, userAgent, "/sitemap.xml").allowed) {
      const map = await getText(fetchImpl, mapUrl, userAgent, timeoutMs, maxBytes, lookup);
      if (map.status === 200) {
        for (const loc of sitemapUrls(map.text)) {
          const target = await checkScanUrl(loc, lookup);
          if (target.ok && sameSite(origin, target.url)) queue.push(target.url);
        }
      }
    }
  }

  const pages: FetchedPage[] = [];
  let failedHome = false;
  while (queue.length > 0 && pages.length < maxPages) {
    if (now() - started > budgetMs) {
      return { status: pages.length ? "partial" : "failed", failureReason: "timeout", pages, robotsBlocked: false };
    }
    const next = queue.shift();
    if (!next) break;
    if (pages.length > 0) await sleep(delayMs);
    const path = `${next.pathname || "/"}${next.search}`;
    if (!robotsDecision(robotsBody, userAgent, path).allowed) continue;
    const response = await getDocument(fetchImpl, next, userAgent, timeoutMs, maxBytes, lookup);
    if (response.refused) {
      if (pages.length === 0) failedHome = true;
      continue;
    }
    pages.push(response.page);
    if (response.page.extracted) {
      const ranked = [...response.page.extracted.links].sort((a, b) => linkScore(a) - linkScore(b));
      for (const link of ranked) {
        const target = await checkScanUrl(link.href, lookup);
        if (!target.ok || !sameSite(origin, target.url)) continue;
        const key = normalise(target.url);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push(target.url);
      }
    }
  }
  if (pages.length === 0) {
    return {
      status: "failed",
      failureReason: failedHome ? "unreachable" : "no_content",
      pages,
      robotsBlocked: false,
    };
  }
  const partial = pages.some((page) => page.skipped) || queue.length > 0 && pages.length >= maxPages;
  return { status: partial && pages.every((page) => page.skipped) ? "partial" : "done", pages, robotsBlocked: false };
}

async function getText(
  fetchImpl: typeof fetch,
  url: URL,
  userAgent: string,
  timeoutMs: number,
  maxBytes: number,
  lookup: AddressLookup | undefined,
): Promise<{ status: number; text: string; blocked: boolean; tooLarge?: boolean }> {
  const safe = await checkScanUrl(url.href, lookup);
  if (!safe.ok) return { status: 0, text: "", blocked: true };
  try {
    const response = await fetchImpl(safe.url.href, {
      method: "GET",
      redirect: "manual",
      headers: { "user-agent": userAgent, accept: "text/plain,text/html,*/*" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      return { status: response.status, text: "", blocked: false };
    }
    if (response.status >= 500) return { status: response.status, text: "", blocked: true };
    const body = response.status === 404 ? { text: "", tooLarge: false } : await readCapped(response, maxBytes);
    return { status: response.status, text: body.text, tooLarge: body.tooLarge, blocked: false };
  } catch {
    return { status: 0, text: "", blocked: true };
  }
}

async function getDocument(
  fetchImpl: typeof fetch,
  url: URL,
  userAgent: string,
  timeoutMs: number,
  maxBytes: number,
  lookup: AddressLookup | undefined,
  hops = 0,
): Promise<{ refused: true } | { refused: false; page: FetchedPage }> {
  const safe = await checkScanUrl(url.href, lookup);
  if (!safe.ok) return { refused: true };
  let response: ResponseLike;
  try {
    response = (await fetchImpl(safe.url.href, {
      method: "GET",
      redirect: "manual",
      headers: { "user-agent": userAgent, accept: "text/html,text/plain" },
      signal: AbortSignal.timeout(timeoutMs),
    })) as ResponseLike;
  } catch {
    return {
      refused: false,
      page: { url: safe.url.href, status: 0, contentType: "", bytes: 0, skipped: "timeout" },
    };
  }
  if (response.status >= 300 && response.status < 400) {
    if (hops >= 3) return { refused: true };
    const location = response.headers.get("location");
    if (!location) return { refused: true };
    let next: URL;
    try {
      next = new URL(location, safe.url);
    } catch {
      return { refused: true };
    }
    return getDocument(fetchImpl, next, userAgent, timeoutMs, maxBytes, lookup, hops + 1);
  }
  const contentType = response.headers.get("content-type") ?? "";
  let body: { text: string; bytes: number; tooLarge: boolean };
  try {
    body = await readCapped(response, maxBytes);
  } catch {
    return {
      refused: false,
      page: { url: safe.url.href, status: response.status, contentType, bytes: 0, skipped: "timeout" },
    };
  }
  const { text: html, bytes, tooLarge } = body;
  if (tooLarge) {
    return { refused: false, page: { url: safe.url.href, status: response.status, contentType, bytes, skipped: "too_large" } };
  }
  const type = contentType.toLowerCase();
  if (response.status >= 200 && response.status < 300 && !type.includes("html") && !type.includes("text/plain") && type !== "") {
    return { refused: false, page: { url: safe.url.href, status: response.status, contentType, bytes, skipped: "not_html" } };
  }
  const extracted = extractPage(html, safe.url.href);
  return { refused: false, page: { url: safe.url.href, status: response.status, contentType: contentType || "text/html", bytes, extracted } };
}

/** Reads no further than the limit, so a huge file cannot use up the server's memory. */
async function readCapped(response: ResponseLike, maxBytes: number): Promise<{ text: string; bytes: number; tooLarge: boolean }> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } else {
    const whole = Buffer.from(await response.text());
    chunks.push(whole);
    bytes = whole.byteLength;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), bytes, tooLarge: bytes > maxBytes };
}

function normalise(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = "";
  if (copy.pathname.endsWith("/") && copy.pathname !== "/") copy.pathname = copy.pathname.slice(0, -1);
  return copy.href;
}

export type { UrlSafety };
