import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { handoffLead } from "../../src/receptionist/leads/handoff.js";
import { insertClient, insertLead } from "../../src/receptionist/clients/repo.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

test("a lead is emailed to that school, retried, and posted to DualControl only with consent", { skip: databaseSkip }, async () => {
  const key = testEncryptionKey();
  const posts: { url: string; body: string }[] = [];
  const emails: { to?: string; text?: string }[] = [];
  let emailAttempts = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/email") {
        emailAttempts += 1;
        emails.push(JSON.parse(raw) as { to?: string; text?: string });
        res.writeHead(emailAttempts === 1 ? 500 : 200);
        res.end("ok");
        return;
      }
      posts.push({ url: req.url ?? "", body: raw });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const savedWebhook = process.env.EMAIL_WEBHOOK_URL;
  const savedBase = process.env.DUALCONTROL_API_BASE;
  process.env.EMAIL_WEBHOOK_URL = `http://127.0.0.1:${port}/email`;
  process.env.DUALCONTROL_API_BASE = `http://127.0.0.1:${port}/api`;
  try {
    await withSchema(async (pool) => {
      const alpha = await insertClient(pool, {
        plan: "entry",
        contactEmail: "alpha@school.test",
        schoolName: "Alpha School",
        notifyEmails: ["alpha@school.test", "office@school.test"],
      });
      const beta = await insertClient(pool, {
        plan: "entry",
        contactEmail: "beta@school.test",
        schoolName: "Beta School",
        notifyEmails: ["beta@school.test"],
      });
      await pool.query(
        "update clients set dualcontrol_linked = true, dualcontrol_form_key_enc = $2 where id = $1",
        [alpha, encryptSecret("https://example.test/public/enquiries/AlphaKey1", key)],
      );
      const purge = new Date(Date.now() + 86_400_000);
      const leadId = await insertLead(pool, {
        clientId: alpha,
        type: "lead",
        isTest: false,
        name: "Pat Jones",
        phone: "07700900123",
        details: { consent_to_contact: true },
        purgeAfter: purge,
      });
      const betaLead = await insertLead(pool, {
        clientId: beta,
        type: "lead",
        isTest: false,
        name: "Other",
        phone: "07700900456",
        details: {},
        purgeAfter: purge,
      });
      await handoffLead(pool, {
        leadId,
        clientId: alpha,
        school: "Alpha School",
        recipients: ["alpha@school.test", "office@school.test"],
        subject: "New enquiry for Alpha School: Pat Jones",
        text: "New enquiry for Alpha School.",
        name: "Pat Jones",
        phone: "07700900123",
        consent: true,
        linked: true,
        keyCipher: (await pool.query<{ dualcontrol_form_key_enc: string }>("select dualcontrol_form_key_enc from clients where id = $1", [alpha])).rows[0].dualcontrol_form_key_enc,
        encryptionKey: key,
      });
      const saved = await pool.query<{ emailed_at: Date | null; dualcontrol_status: string }>(
        "select emailed_at, dualcontrol_status from leads where id = $1",
        [leadId],
      );
      assert.ok(saved.rows[0].emailed_at);
      assert.equal(saved.rows[0].dualcontrol_status, "sent");
      assert.deepEqual(
        emails.filter((_, index) => index > 0).map((item) => item.to).sort(),
        ["alpha@school.test", "office@school.test"],
      );
      assert.equal(emails.some((item) => item.text?.includes("Beta")), false);
      assert.equal(emails.some((item) => JSON.stringify(item).includes("AlphaKey1")), false);
      assert.equal(posts.length, 1);
      assert.match(posts[0].url, /AlphaKey1/);
      assert.match(posts[0].body, /Pat Jones/);
      assert.match(posts[0].body, /Happy to be contacted/);
      const untouched = await pool.query<{ dualcontrol_status: string; emailed_at: Date | null }>(
        "select dualcontrol_status, emailed_at from leads where id = $1",
        [betaLead],
      );
      assert.equal(untouched.rows[0].dualcontrol_status, "skipped");
      assert.equal(untouched.rows[0].emailed_at, null);

      const quiet = await insertLead(pool, {
        clientId: alpha,
        type: "lead",
        isTest: false,
        name: "No Consent",
        phone: "07700900789",
        details: {},
        purgeAfter: purge,
      });
      posts.length = 0;
      await handoffLead(pool, {
        leadId: quiet,
        clientId: alpha,
        school: "Alpha School",
        recipients: ["alpha@school.test"],
        subject: "New enquiry for Alpha School: No Consent",
        text: "The caller did not agree.",
        name: "No Consent",
        phone: "07700900789",
        consent: false,
        linked: true,
        keyCipher: (await pool.query<{ dualcontrol_form_key_enc: string }>("select dualcontrol_form_key_enc from clients where id = $1", [alpha])).rows[0].dualcontrol_form_key_enc,
        encryptionKey: key,
      });
      const skipped = await pool.query<{ dualcontrol_status: string; emailed_at: Date | null }>(
        "select dualcontrol_status, emailed_at from leads where id = $1",
        [quiet],
      );
      assert.equal(skipped.rows[0].dualcontrol_status, "skipped");
      assert.ok(skipped.rows[0].emailed_at);
      assert.equal(posts.length, 0);
    });
  } finally {
    if (savedWebhook === undefined) delete process.env.EMAIL_WEBHOOK_URL;
    else process.env.EMAIL_WEBHOOK_URL = savedWebhook;
    if (savedBase === undefined) delete process.env.DUALCONTROL_API_BASE;
    else process.env.DUALCONTROL_API_BASE = savedBase;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
