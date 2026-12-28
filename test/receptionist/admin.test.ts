import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { issueAdminLink } from "../../src/receptionist/admin/pages.js";
import { eraseCaller, purgeExpired, startRetentionJob } from "../../src/receptionist/admin/retention.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { insertClient, insertLead } from "../../src/receptionist/clients/repo.js";
import { newToken } from "../../src/receptionist/tokens.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

test("only an admin link opens the admin pages, and secrets are not shown", { skip: databaseSkip }, async () => {
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      assert.equal(await issueAdminLink(pool, "someone@else.test", new Date()), undefined);
      const token = await issueAdminLink(pool, "grant@dss.test", new Date());
      assert.ok(token);
      const id = await insertClient(pool, {
        plan: "entry",
        contactEmail: "sam@alpha.test",
        schoolName: "<script>alert(1)</script>",
        assistantName: "Amber",
      });
      await pool.query("update clients set status = 'active', stripe_subscription_id = 'sub_test', dualcontrol_linked = true, dualcontrol_form_key_enc = $2 where id = $1", [
        id,
        encryptSecret("AlphaKey1", key),
      ]);
      await pool.query(
        `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, xai_webhook_secret_enc, status)
         values ($1, '+441737555777', 'PN', 'B', $2, 'active')`,
        [id, encryptSecret("webhook-secret-value", key)],
      );
      const { token: sessionToken } = newToken();
      await pool.query(
        `insert into sessions (client_id, role, csrf_secret, expires_at) values ($1, 'client', $2, now() + interval '1 day')`,
        [id, sessionToken],
      );
      const cancelled: string[] = [];
      const app = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: key,
          stripe: {
            createCheckout: async () => ({ url: "https://example.test", id: "cs" }),
            createPortal: async () => ({ url: "https://example.test" }),
            cancelAtPeriodEnd: async (subscriptionId: string) => {
              cancelled.push(subscriptionId);
            },
            retrieveCheckout: async () => {
              throw new Error("not used");
            },
          } as never,
        },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      try {
        const clientCookie = `amber_session=${encodeURIComponent(
          (await pool.query<{ id: string }>("select id from sessions where role = 'client'")).rows[0].id,
        )}`;
        const denied = await fetch(`${base}/amber/admin`, { headers: { cookie: clientCookie } });
        const deniedHtml = await denied.text();
        assert.equal(denied.status, 200);
        assert.match(deniedHtml, /Send sign-in link/);
        assert.equal(deniedHtml.includes("Schools"), false);
        assert.equal(deniedHtml.includes("webhook-secret-value"), false);

        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
        assert.equal(opened.status, 302);
        const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
        const page = await fetch(`${base}/amber/admin`, { headers: { cookie } });
        const list = await page.text();
        assert.match(list, /Dry-run is on/);
        assert.match(list, /&lt;script&gt;/);
        assert.equal(list.includes("<script>alert"), false);
        assert.equal(list.includes("webhook-secret-value"), false);
        assert.equal(list.includes("AlphaKey1"), false);
        const csrf = list.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

        const detail = await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } });
        const detailHtml = await detail.text();
        assert.match(detailHtml, /Scan results/);
        assert.equal(detailHtml.includes("webhook-secret-value"), false);
        assert.equal(detailHtml.includes("AlphaKey1"), false);
        const detailCsrf = detailHtml.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

        const pause = await fetch(`${base}/amber/admin/clients/${id}`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf: detailCsrf, action: "pause" }),
          redirect: "manual",
        });
        assert.equal(pause.status, 303);
        const paused = await pool.query<{ status: string }>("select status from clients where id = $1", [id]);
        assert.equal(paused.rows[0].status, "paused");

        await fetch(`${base}/amber/admin/clients/${id}`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf: detailCsrf, action: "resume" }),
          redirect: "manual",
        });
        await fetch(`${base}/amber/admin/clients/${id}`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf: detailCsrf, action: "cancel" }),
          redirect: "manual",
        });
        const cancelling = await pool.query<{ status: string }>("select status from clients where id = $1", [id]);
        assert.equal(cancelling.rows[0].status, "cancelling");
        assert.deepEqual(cancelled, ["sub_test"]);
        const audit = await pool.query("select 1 from audit_log where client_id = $1 and action = 'admin_action'", [id]);
        assert.ok((audit.rowCount ?? 0) > 0);
        assert.ok(csrf);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    if (saved === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = saved;
  }
});

test("admin can add a pre-wired pool number and the secret is not shown again", { skip: databaseSkip }, async () => {
  const savedAdmin = process.env.ADMIN_EMAIL;
  const savedBase = process.env.PUBLIC_BASE_URL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  process.env.PUBLIC_BASE_URL = "https://amber.test";
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const token = await issueAdminLink(pool, "grant@dss.test", new Date());
      assert.ok(token);
      const app = createApp({
        receptionist: { enabled: true, pool, encryptionKey: key },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      try {
        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
        const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
        const page = await fetch(`${base}/amber/admin`, { headers: { cookie } });
        const html = await page.text();
        assert.match(html, /Number pool/);
        const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
        const added = await fetch(`${base}/amber/admin`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            csrf,
            action: "add_pool",
            e164: "+441737555888",
            number_type: "local",
            twilio_number_sid: "PNpool",
            xai_phone_id: "phone-pool",
            webhook_secret: "plain-pool-secret",
          }),
          redirect: "manual",
        });
        assert.equal(added.status, 303);
        const stored = await pool.query<{ id: string; xai_webhook_secret_enc: string; state: string }>(
          "select id, xai_webhook_secret_enc, state from number_pool where e164 = $1",
          ["+441737555888"],
        );
        assert.equal(stored.rows[0].state, "available");
        assert.equal(stored.rows[0].xai_webhook_secret_enc.includes("plain-pool-secret"), false);
        const listed = await fetch(`${base}/amber/admin`, { headers: { cookie } });
        const listedHtml = await listed.text();
        assert.match(listedHtml, /\+441737555888/);
        assert.match(listedHtml, /available/);
        assert.match(listedHtml, new RegExp(`/webhooks/xai/pool/${stored.rows[0].id}`));
        assert.equal(listedHtml.includes("plain-pool-secret"), false);
        const listedCsrf = listedHtml.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
        const updated = await fetch(`${base}/amber/admin`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            csrf: listedCsrf,
            action: "update_pool_secret",
            pool_id: stored.rows[0].id,
            webhook_secret: "rotated-pool-secret",
          }),
          redirect: "manual",
        });
        assert.equal(updated.status, 303);
        const after = await pool.query<{ xai_webhook_secret_enc: string }>(
          "select xai_webhook_secret_enc from number_pool where id = $1",
          [stored.rows[0].id],
        );
        assert.notEqual(after.rows[0].xai_webhook_secret_enc, stored.rows[0].xai_webhook_secret_enc);
        const held = await fetch(`${base}/amber/admin`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf: listedCsrf, action: "mark_pool_available", pool_id: stored.rows[0].id }),
          redirect: "manual",
        });
        assert.equal(held.status, 303);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    if (savedAdmin === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = savedAdmin;
    if (savedBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = savedBase;
  }
});

test("purge deletes expired rows and erasure removes one caller", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test", schoolName: "Alpha" });
    const other = await insertClient(pool, { plan: "entry", contactEmail: "other@alpha.test", schoolName: "Other" });
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    await pool.query(
      `insert into calls (client_id, xai_call_id, from_e164, is_test, started_at, purge_after) values
       ($1, 'old-call', '+447700900001', false, $2, $2),
       ($1, 'new-call', '+447700900002', false, now(), $3)`,
      [id, past, future],
    );
    await insertLead(pool, { clientId: id, type: "lead", isTest: false, name: "Old", phone: "+447700900001", details: {}, purgeAfter: past });
    await insertLead(pool, { clientId: other, type: "lead", isTest: false, name: "Kept", phone: "+447700900001", details: {}, purgeAfter: future });
    await pool.query("insert into caller_memory (client_id, caller_e164, name, last_call_at) values ($1, '+447700900001', 'Old', $2)", [id, past]);
    const counts = await purgeExpired(pool, new Date());
    assert.equal(counts.calls, 1);
    assert.equal(counts.leads, 1);
    const remaining = await pool.query("select xai_call_id from calls");
    assert.equal(remaining.rows[0].xai_call_id, "new-call");
    const erased = await eraseCaller(pool, id, "+447700900002", "grant");
    assert.equal(erased.calls, 1);
    const otherLead = await pool.query("select 1 from leads where client_id = $1", [other]);
    assert.equal(otherLead.rowCount, 1);
    const audit = await pool.query<{ meta: { calls: number } }>("select meta from audit_log where action = 'erasure'");
    assert.equal(audit.rows[0].meta.calls, 1);
    assert.equal(JSON.stringify(audit.rows[0].meta).includes("+447700900002"), false);
  });
});

test("purge and erasure still work when a lead or an approval points at the call", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test", schoolName: "Alpha" });
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    const calls = await pool.query<{ id: string; xai_call_id: string }>(
      `insert into calls (client_id, xai_call_id, from_e164, is_test, started_at, purge_after) values
       ($1, 'test-call', null, true, $2, $2),
       ($1, 'old-call', '+447700900001', false, $2, $2),
       ($1, 'new-call', '+447700900002', false, now(), $3)
       returning id, xai_call_id`,
      [id, past, future],
    );
    const callId = (name: string) => calls.rows.find((row) => row.xai_call_id === name)!.id;
    await pool.query("insert into approvals (client_id, script_version, test_call_id) values ($1, 1, $2)", [id, callId("test-call")]);
    // A lead is written during the call, so it can outlive the call row.
    await insertLead(pool, { clientId: id, callRowId: callId("old-call"), type: "lead", isTest: false, name: "Later", phone: "+447700900001", details: {}, purgeAfter: future });
    await insertLead(pool, { clientId: id, callRowId: callId("new-call"), type: "lead", isTest: false, name: "New", phone: "+447700900003", details: {}, purgeAfter: future });

    const counts = await purgeExpired(pool, new Date());
    assert.equal(counts.calls, 2);
    assert.equal(counts.leads, 0);

    // The lead's number differs from the caller's, so erasure by caller must unlink it.
    const erased = await eraseCaller(pool, id, "+447700900002", "grant");
    assert.equal(erased.calls, 1);
    assert.equal((await pool.query("select 1 from leads")).rowCount, 2);
    assert.equal((await pool.query("select 1 from approvals where test_call_id is null")).rowCount, 1);
  });
});

test("the retention job purges at start without an admin action", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test", schoolName: "Alpha" });
    await pool.query(
      "insert into calls (client_id, xai_call_id, is_test, started_at, purge_after) values ($1, 'old-call', false, now(), now() - interval '1 day')",
      [id],
    );
    const stop = startRetentionJob(pool);
    try {
      let remaining = 1;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        remaining = (await pool.query("select 1 from calls")).rowCount ?? 0;
        const logged = await pool.query("select 1 from audit_log where action = 'purge'");
        if (!remaining && logged.rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(remaining, 0);
    } finally {
      stop();
    }
  });
});

test("cancelling a paused school is refused before Stripe is told", { skip: databaseSkip }, async () => {
  const savedAdmin = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  try {
    await withSchema(async (pool) => {
      const inserted = await pool.query<{ id: string }>(
        "insert into clients (plan, contact_email, status, stripe_subscription_id) values ('entry', 'sam@paused.test', 'paused', 'sub_paused') returning id",
      );
      const id = inserted.rows[0].id;
      let told = 0;
      const stripe = { cancelAtPeriodEnd: async () => void (told += 1) };
      const token = await issueAdminLink(pool, "grant@dss.test", new Date());
      const app = createApp({
        receptionist: { enabled: true, pool, encryptionKey: testEncryptionKey(), stripe: stripe as never },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      try {
        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
        const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
        const html = await (await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } })).text();
        const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
        const refused = await fetch(`${base}/amber/admin/clients/${id}`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, action: "cancel" }),
          redirect: "manual",
        });
        assert.equal(refused.status, 400);
        assert.equal(told, 0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  } finally {
    if (savedAdmin === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = savedAdmin;
  }
});
