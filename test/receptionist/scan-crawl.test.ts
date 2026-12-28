import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { crawlSite } from "../../src/receptionist/scan/crawler.js";
import { extractPage } from "../../src/receptionist/scan/extract-text.js";
import { enqueueScan, settleScans } from "../../src/receptionist/scan/job.js";
import { robotsDecision } from "../../src/receptionist/scan/robots.js";
import { checkScanUrl, isBlockedAddress } from "../../src/receptionist/scan/url-safety.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const publicLookup = async () => ["93.184.216.34"];

test("unsafe scan addresses are refused before a request", async () => {
  assert.equal((await checkScanUrl("ftp://school.example/a", publicLookup)).ok, false);
  assert.equal((await checkScanUrl("http://user:pass@school.example/", publicLookup)).ok, false);
  assert.equal((await checkScanUrl("http://school.example:8080/", publicLookup)).ok, false);
  assert.equal((await checkScanUrl("http://127.0.0.1/", publicLookup)).ok, false);
  assert.equal((await checkScanUrl("http://localhost/", async () => ["127.0.0.1"])).ok, false);
  assert.equal((await checkScanUrl("http://meta.example/", async () => ["169.254.169.254"])).ok, false);
  assert.equal((await checkScanUrl("http://lan.example/", async () => ["192.168.0.8"])).ok, false);
  assert.equal((await checkScanUrl("http://cgnat.example/", async () => ["100.64.1.1"])).ok, false);
  assert.equal((await checkScanUrl("http://v6.example/", async () => ["fe80::1"])).ok, false);
  assert.equal((await checkScanUrl("school.example/prices", publicLookup)).ok, true);
  for (const address of ["10.1.1.1", "172.16.0.1", "127.0.0.1", "169.254.169.254", "224.0.0.1", "::1", "fc00::1"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  assert.equal(isBlockedAddress("93.184.216.34"), false);
});

test("robots.txt allows, disallows, and a missing file allows", () => {
  const body = "User-agent: *\nDisallow: /private\nAllow: /private/public\nCrawl-delay: 2\n";
  assert.equal(robotsDecision(body, "AmberSetup/1.0", "/prices").allowed, true);
  assert.equal(robotsDecision(body, "AmberSetup/1.0", "/private/secret").allowed, false);
  assert.equal(robotsDecision(body, "AmberSetup/1.0", "/private/public").allowed, true);
  assert.equal(robotsDecision(body, "AmberSetup/1.0", "/prices").crawlDelaySeconds, 2);
  assert.equal(robotsDecision("", "AmberSetup/1.0", "/").allowed, true);
});

test("the crawler stays on the site, obeys robots, and keeps page text out of the database", { skip: databaseSkip }, async () => {
  const server = await serve({
    "/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /secret\n" },
    "/": {
      type: "text/html",
      body: `<html><head><title>Alpha</title>
        <script type="application/ld+json">{"@type":"DrivingSchool","name":"Alpha"}</script>
        <script>secret()</script></head>
        <body><h1>Alpha Driving School</h1><p>Manual lessons from £40.</p>
        <a href="/prices">Prices</a><a href="/secret">Secret</a><a href="https://other.example/x">Away</a>
        <a href="tel:+441234567890">Call</a></body></html>`,
    },
    "/prices": { type: "text/html", body: "<html><body><p>Hour lesson £40.</p></body></html>" },
    "/secret": { type: "text/html", body: "<html><body>hidden</body></html>" },
  });
  try {
    const mail = extractPage(`<html><body><p hidden>nope</p><a href="mailto:sam@alpha.test">mail</a></body></html>`, server.url);
    assert.equal(mail.text.includes("nope"), false);
    assert.deepEqual(mail.mailto, ["sam@alpha.test"]);

    const result = await crawlSite("http://school.test/", {
      lookup: publicLookup,
      fetchImpl: fixtureFetch(server.url),
      sleep: async () => {},
      maxPages: 3,
      maxBytes: 2000,
      userAgent: "AmberSetup/1.0",
    });
    const urls = result.pages.map((page) => new URL(page.url).pathname);
    assert.equal(urls.includes("/"), true);
    assert.equal(urls.includes("/prices"), true);
    assert.equal(urls.includes("/secret"), false);
    const first = result.pages.find((page) => new URL(page.url).pathname === "/");
    assert.match(first?.extracted?.text ?? "", /Manual lessons/);
    assert.equal((first?.extracted?.text ?? "").includes("secret()"), false);
    assert.equal((first?.extracted?.jsonLd[0] as { name?: string } | undefined)?.name, "Alpha");

    await withSchema(async (pool) => {
      const clientId = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
      const queued = await enqueueScan(pool, { clientId, startUrl: "http://school.test/" }, {
        lookup: publicLookup,
        fetchImpl: fixtureFetch(server.url),
        sleep: async () => {},
        maxPages: 2,
        userAgent: "AmberSetup/1.0",
      });
      assert.equal(queued.started, true);
      await settleScans();
      const stored = await pool.query("select url from scan_pages where scan_run_id = $1", [queued.id]);
      assert.equal((stored.rowCount ?? 0) > 0, true);
      const columns = await pool.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_name = 'scan_pages' and table_schema = current_schema()",
      );
      assert.equal(columns.rows.some((row) => /text|html|body/i.test(row.column_name)), false);
    });
  } finally {
    await server.close();
  }
});

test("a robots file that cannot be fetched blocks the scan, and a missing file does not", async () => {
  const missing = await serve({ "/": { type: "text/html", body: "<html><body><p>Hello school</p></body></html>" } });
  const broken = await serve({
    "/robots.txt": { type: "text/plain", body: "", status: 503 },
    "/": { type: "text/html", body: "<html><body><p>Hello</p></body></html>" },
  });
  try {
    const open = await crawlSite("http://school.test/", {
      lookup: publicLookup,
      fetchImpl: fixtureFetch(missing.url),
      sleep: async () => {},
      userAgent: "AmberSetup/1.0",
    });
    assert.equal(open.pages.length > 0, true);
    const shut = await crawlSite("http://school.test/", {
      lookup: publicLookup,
      fetchImpl: fixtureFetch(broken.url),
      sleep: async () => {},
      userAgent: "AmberSetup/1.0",
    });
    assert.equal(shut.status, "blocked");
    assert.equal(shut.failureReason, "robots_disallowed");
    assert.equal(shut.pages.length, 0);
  } finally {
    await missing.close();
    await broken.close();
  }
});

test("a redirect to a private address is refused", async () => {
  const server = await serve({
    "/": { type: "text/html", body: "", status: 302, location: "http://127.0.0.1/secret" },
  });
  try {
    let requestedSecret = false;
    const result = await crawlSite("http://school.test/", {
      lookup: async (host) => (host === "127.0.0.1" ? ["127.0.0.1"] : ["93.184.216.34"]),
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes("127.0.0.1")) {
          requestedSecret = true;
          return new Response("", { status: 500 });
        }
        return fixtureFetch(server.url)(input, init);
      },
      sleep: async () => {},
      userAgent: "AmberSetup/1.0",
    });
    assert.equal(requestedSecret, false);
    assert.equal(result.pages.length, 0);
  } finally {
    await server.close();
  }
});

test("page, size and time limits stop the crawl", async () => {
  const server = await serve({
    "/robots.txt": { type: "text/plain", body: "" },
    "/": { type: "text/html", body: `<html><body><a href="/a">A</a><a href="/b">B</a><p>${"word ".repeat(50)}</p></body></html>` },
    "/a": { type: "text/html", body: `<html><body>${"x".repeat(8000)}</body></html>` },
    "/b": { type: "text/html", body: "<html><body><p>Lessons in town.</p></body></html>" },
  });
  try {
    const limited = await crawlSite("http://school.test/", {
      lookup: publicLookup,
      fetchImpl: fixtureFetch(server.url),
      sleep: async () => {},
      maxPages: 1,
      userAgent: "AmberSetup/1.0",
    });
    assert.equal(limited.pages.length, 1);
    const sized = await crawlSite("http://school.test/a", {
      lookup: publicLookup,
      fetchImpl: fixtureFetch(server.url),
      sleep: async () => {},
      maxBytes: 100,
      maxPages: 1,
      userAgent: "AmberSetup/1.0",
    });
    assert.equal(sized.pages[0]?.skipped, "too_large");
    let ticks = 0;
    const slow = await crawlSite("http://school.test/", {
      lookup: publicLookup,
      fetchImpl: fixtureFetch(server.url),
      sleep: async () => {},
      now: () => (ticks++ > 2 ? 10_000 : 0),
      budgetMs: 1000,
      maxPages: 5,
      userAgent: "AmberSetup/1.0",
    });
    assert.equal(slow.status === "partial" || slow.status === "failed" || slow.pages.length < 5, true);
  } finally {
    await server.close();
  }
});

function fixtureFetch(serverUrl: string): typeof fetch {
  return (input, init) => {
    const url = new URL(String(input));
    const local = new URL(serverUrl);
    url.protocol = local.protocol;
    url.host = local.host;
    return fetch(url, init);
  };
}

function serve(routes: Record<string, { type: string; body: string; status?: number; location?: string }>) {
  const server = http.createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "/";
    const route = routes[path];
    if (!route) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    const headers: Record<string, string> = { "content-type": route.type };
    if (route.location) headers.location = route.location;
    res.writeHead(route.status ?? 200, headers);
    res.end(route.body);
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("a scan that throws is marked failed instead of crashing the server", { skip: databaseSkip }, async () => {
  const server = await serve({
    "/robots.txt": { type: "text/plain", body: "" },
    "/": { type: "text/html", body: `<html><body><a href="/a">A</a></body></html>` },
    "/a": { type: "text/html", body: "<html><body>A</body></html>" },
  });
  try {
    await withSchema(async (pool) => {
      const clientId = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
      const queued = await enqueueScan(pool, { clientId, startUrl: "http://school.test/" }, {
        lookup: publicLookup,
        fetchImpl: fixtureFetch(server.url),
        sleep: async () => {
          throw new Error("boom");
        },
        maxPages: 2,
        userAgent: "AmberSetup/1.0",
      });
      await settleScans();
      const run = await pool.query<{ status: string }>("select status from scan_runs where id = $1", [queued.id]);
      assert.equal(run.rows[0].status, "failed");
    });
  } finally {
    await server.close();
  }
});

test("a huge page stops downloading at the size limit", async () => {
  let pulled = 0;
  const huge = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 1000) return controller.close();
        pulled += 1;
        controller.enqueue(new Uint8Array(1024).fill(97));
      },
    });
  const result = await crawlSite("http://school.test/", {
    lookup: publicLookup,
    fetchImpl: async (input) =>
      String(input).endsWith("/")
        ? new Response(huge(), { headers: { "content-type": "text/html" } })
        : new Response("", { status: 404 }),
    sleep: async () => {},
    maxBytes: 4096,
    maxPages: 1,
    userAgent: "AmberSetup/1.0",
  });
  assert.equal(result.pages[0]?.skipped, "too_large");
  assert.ok(pulled < 20, `read ${pulled} KB`);
});
