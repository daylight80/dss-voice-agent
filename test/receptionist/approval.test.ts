import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { automatedChecks, checksPass, decideApproval, requestApproval, runDryRunTestCall } from "../../src/receptionist/approval/flow.js";
import { insertClient, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

let serial = 5000;

async function ready(pool: Parameters<typeof insertClient>[0], school = "Alpha School"): Promise<string> {
  serial += 1;
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: `sam-${serial}@alpha.test`,
    contactName: "Sam",
    schoolName: school,
    assistantName: "Amber",
  });
  await transitionClient(pool, { clientId: id, to: "details_submitted", actor: "test" });
  await transitionClient(pool, { clientId: id, to: "provisioning", actor: "test" });
  await transitionClient(pool, { clientId: id, to: "testing", actor: "test" });
  await pool.query(
    `update clients set contact_mobile = $2, website_url = $3, gbp_url = $4 where id = $1`,
    [id, "+447700900123", "https://alpha.test/", "https://maps.example/alpha"],
  );
  await pool.query(
    `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status) values ($1, $2, 'PN', 'B', 'active')`,
    [id, `+441737${serial}`],
  );
  await insertScriptVersion(pool, {
    clientId: id,
    greeting: "Good morning. Thank you for calling Alpha School. I'm Amber, the AI receptionist.",
    instructions: "fixed",
    keyterms: [],
    facts: {} as never,
  });
  const run = await pool.query<{ id: string }>(
    `insert into scan_runs (client_id, start_url, status, purge_after) values ($1, 'https://alpha.test/', 'done', now() + interval '30 days') returning id`,
    [id],
  );
  await pool.query(
    `insert into scan_facts (scan_run_id, client_id, field, value, source_url, confidence) values ($1, $2, 'areas', '"Reigate"'::jsonb, 'https://alpha.test/areas', 'high')`,
    [run.rows[0].id, id],
  );
  return id;
}

test("a greeting without the required phrase fails the check", () => {
  const checks = automatedChecks({
    greeting: "Hello, this is the school.",
    school: "Alpha School",
    assistant: "Amber",
    callerText: "hello",
    connectedSeconds: 2,
  });
  assert.equal(checksPass(checks), false);
});

test("the dry-run test call is not billed and approval only happens on POST", { skip: databaseSkip }, async () => {
  const savedAdmin = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@example.test";
  try {
  await withSchema(async (pool) => {
    const key = testEncryptionKey();
    const id = await ready(pool);
    const tested = await runDryRunTestCall(pool, id, new Date("2026-06-01T09:00:00Z"));
    assert.equal(tested.ok, true);
    const call = await pool.query<{ is_test: boolean; billable_minutes: number }>(
      "select is_test, billable_minutes from calls where client_id = $1",
      [id],
    );
    assert.equal(call.rows[0].is_test, true);
    assert.equal(call.rows[0].billable_minutes, 0);
    const leads = await pool.query("select 1 from leads where client_id = $1", [id]);
    assert.equal(leads.rowCount, 0);

    const sent: Array<{ to: string; subject: string; text: string }> = [];
    const { token } = await requestApproval(pool, id, new Date(), async (message) => {
      sent.push(message);
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "grant@example.test");
    assert.equal(sent[0].subject, "Please approve a new receptionist");
    assert.match(sent[0].text, /Client's name: Sam/);
    assert.match(sent[0].text, /Driving school name: Alpha School/);
    assert.match(sent[0].text, /Mobile number: \+447700900123/);
    assert.match(sent[0].text, /Email address: sam-/);
    assert.match(sent[0].text, /Website: https:\/\/alpha.test\//);
    assert.match(sent[0].text, /Google Business Profile: https:\/\/maps.example\/alpha/);
    const app = createApp({ receptionist: { enabled: true, pool, encryptionKey: key } });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const first = await fetch(`${base}/amber/approval?t=${encodeURIComponent(token)}`);
      const html = await first.text();
      await fetch(`${base}/amber/approval?t=${encodeURIComponent(token)}`);
      const unused = await pool.query<{ used_at: Date | null; status: string }>(
        `select m.used_at, c.status from magic_links m join clients c on c.id = m.client_id where m.purpose = 'approval'`,
      );
      assert.equal(unused.rows[0].used_at, null);
      assert.equal(unused.rows[0].status, "awaiting_approval");
      assert.match(html, /Reigate/);
      assert.match(html, /https:\/\/alpha.test\/areas/);
      assert.match(html, /font-src 'self'|amber.css/);
      const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

      const refused = await fetch(`${base}/amber/approval`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t: token, csrf: "nope", decision: "approved" }),
      });
      assert.equal(refused.status, 400);
      const still = await pool.query<{ status: string }>("select status from clients where id = $1", [id]);
      assert.equal(still.rows[0].status, "awaiting_approval");

      const welcome: string[] = [];
      const live = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: key,
          sendMail: async (message) => {
            welcome.push(message.subject);
          },
        },
      });
      const liveServer = live.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => liveServer.once("listening", () => resolve()));
      const liveAddress = liveServer.address();
      const livePort = typeof liveAddress === "object" && liveAddress ? liveAddress.port : 0;
      try {
        const approved = await fetch(`http://127.0.0.1:${livePort}/amber/approval`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ t: token, csrf, decision: "approved" }),
        });
        assert.equal(approved.status, 200);
        const active = await pool.query<{ status: string; approved_at: Date | null }>(
          "select status, approved_at from clients where id = $1",
          [id],
        );
        assert.equal(active.rows[0].status, "active");
        assert.ok(active.rows[0].approved_at);
        assert.equal(welcome.filter((subject) => subject.includes("ready")).length, 1);
        const again = await fetch(`http://127.0.0.1:${livePort}/amber/approval`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ t: token, csrf, decision: "approved" }),
        });
        assert.equal(again.status, 400);
        assert.equal(welcome.filter((subject) => subject.includes("ready")).length, 1);
      } finally {
        await new Promise<void>((resolve, reject) => liveServer.close((err) => (err ? reject(err) : resolve())));
      }

      const tampered = await decideApproval(pool, {
        token: "not-a-real-token",
        decision: "approved",
        note: "",
        key,
        now: new Date(),
      });
      assert.equal(tampered.ok, false);
      assert.equal(sent.length, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
  } finally {
    if (savedAdmin === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = savedAdmin;
  }
});

test("request changes and reject leave the school not live", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const key = testEncryptionKey();
    const changes = await ready(pool, "Changes School");
    await runDryRunTestCall(pool, changes, new Date());
    const changeToken = (await requestApproval(pool, changes, new Date())).token;
    const changed = await decideApproval(pool, { token: changeToken, decision: "changes_requested", note: "Hours", key, now: new Date() });
    assert.equal(changed.ok, true);
    const changeStatus = await pool.query<{ status: string }>("select status from clients where id = $1", [changes]);
    assert.equal(changeStatus.rows[0].status, "provisioning");

    const rejected = await ready(pool, "Reject School");
    await pool.query("update clients set contact_email = 'other@school.test' where id = $1", [rejected]);
    await runDryRunTestCall(pool, rejected, new Date());
    const rejectToken = (await requestApproval(pool, rejected, new Date())).token;
    await decideApproval(pool, { token: rejectToken, decision: "rejected", note: "", key, now: new Date() });
    const rejectStatus = await pool.query<{ status: string }>("select status from clients where id = $1", [rejected]);
    assert.equal(rejectStatus.rows[0].status, "rejected");
  });
});
