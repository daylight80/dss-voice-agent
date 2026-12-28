import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { scanProgressMessage } from "../../src/receptionist/onboarding/pages.js";
import { newToken } from "../../src/receptionist/tokens.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

test("a finished scan with no saved facts uses the empty-scan message", () => {
  assert.equal(
    scanProgressMessage("done", 0),
    "We couldn't read enough from your website, so please fill in your details below.",
  );
  assert.equal(scanProgressMessage("done", 2), "We read your website. Please check the details.");
  assert.equal(
    scanProgressMessage("partial", 0),
    "We couldn't read enough from your website, so please fill in your details below.",
  );
  assert.equal(scanProgressMessage("running", 0), "This usually takes one to three minutes.");
});

test("the scan page says the website could not be read when a done crawl saved no facts", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const clientId = await insertClient(pool, {
      plan: "entry",
      contactEmail: "sam@alpha.test",
      contactName: "Sam",
    });
    const { token, hash } = newToken();
    await pool.query(
      "insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'onboarding', $2, now() + interval '1 day')",
      [clientId, hash],
    );
    const scan = await pool.query<{ id: string }>(
      `insert into scan_runs (client_id, start_url, status, purge_after, source, started_at, finished_at, pages_fetched)
       values ($1, 'https://school.test/', 'done', now() + interval '7 days', 'signup', now(), now(), 1)
       returning id`,
      [clientId],
    );
    const app = createApp({
      receptionist: {
        enabled: true,
        pool,
        encryptionKey: testEncryptionKey(),
      },
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const opened = await fetch(`${base}/amber/magic?t=${encodeURIComponent(token)}`, { method: "POST", redirect: "manual" });
      assert.equal(opened.status, 302);
      const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
      const page = await fetch(`${base}/amber/onboarding/scan?id=${encodeURIComponent(scan.rows[0].id)}`, { headers: { cookie } });
      const html = await page.text();
      assert.equal(page.status, 200);
      assert.match(html, /We couldn&#39;t read enough from your website, so please fill in your details below\./);
      assert.equal(html.includes("We read your website. Please check the details."), false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
