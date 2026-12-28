import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { issueAdminLink } from "../../src/receptionist/admin/pages.js";
import { purgeExpired } from "../../src/receptionist/admin/retention.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { returnNumberToPool } from "../../src/receptionist/provisioning/run.js";
import { fakeTelephony } from "../helpers/fake-telephony.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const LIVE_DSS = "+442081941993";
const LIVE_JON = "+441737301674";

async function listen(pool: pg.Pool, extra: Record<string, unknown> = {}) {
  const app = createApp({
    receptionist: { enabled: true, pool, encryptionKey: testEncryptionKey(), ...extra },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function signIn(pool: pg.Pool, base: string): Promise<string> {
  const token = await issueAdminLink(pool, "grant@dss.test", new Date());
  assert.ok(token);
  const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
  assert.equal(opened.status, 302);
  return (opened.headers.get("set-cookie") ?? "").split(";")[0];
}

async function withAdminEnv(fn: () => Promise<void>, extra: Record<string, string | undefined> = {}): Promise<void> {
  const keys = ["ADMIN_EMAIL", ...Object.keys(extra)];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.ADMIN_EMAIL = "grant@dss.test";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function insertPool(
  pool: pg.Pool,
  row: {
    e164: string;
    state?: string;
    sid?: string | null;
    trunk?: string | null;
    phoneId?: string | null;
    secret?: string | null;
  },
): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, twilio_trunk_sid, xai_phone_id, xai_webhook_secret_enc, state)
     values ($1, 'local', $2, 'BUlocal', $3, $4, $5, $6)
     returning id`,
    [row.e164, row.sid === undefined ? "PN-retire" : row.sid, row.trunk ?? null, row.phoneId ?? null, row.secret ?? null, row.state ?? "available"],
  );
  return inserted.rows[0].id;
}

test("admin client page shows the test transcript for an authenticated session only", { skip: databaseSkip }, async () => {
  await withAdminEnv(async () => {
    await withSchema(async (pool) => {
      const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test", schoolName: "Alpha" });
      const other = await insertClient(pool, { plan: "entry", contactEmail: "other@alpha.test", schoolName: "Other" });
      const started = new Date("2026-06-01T09:00:00.000Z");
      const liveCall = await pool.query<{ id: string }>(
        `insert into calls (client_id, xai_call_id, is_test, started_at, ended_at, transcript, purge_after)
         values ($1, 'live-test', true, $2, $2, $3::jsonb, $2::timestamptz + interval '30 days')
         returning id`,
        [id, started, JSON.stringify({ lines: ["Amber: Hello <script>alert(1)</script>", "Caller: I need lessons"] })],
      );
      await pool.query(
        `insert into calls (client_id, xai_call_id, is_test, started_at, transcript, purge_after)
         values ($1, 'other-test', true, $2, $3::jsonb, $2::timestamptz + interval '30 days')`,
        [other, started, JSON.stringify({ lines: ["Amber: Other school secret transcript"] })],
      );
      await pool.query("insert into approvals (client_id, script_version, test_call_id) values ($1, 1, $2)", [id, liveCall.rows[0].id]);
      await pool.query(
        `insert into provisioning_steps (client_id, step, status, error) values ($1, 'test_call', 'failed', 'Test call checks failed: greeting.')`,
        [id],
      );

      const logged: string[] = [];
      const original = { log: console.log, error: console.error, warn: console.warn };
      console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
      console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
      console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
      const { base, close } = await listen(pool);
      try {
        const denied = await fetch(`${base}/amber/admin/clients/${id}`);
        const deniedHtml = await denied.text();
        assert.equal(denied.status, 200);
        assert.match(deniedHtml, /Send sign-in link/);
        assert.equal(deniedHtml.includes("Test call"), false);
        assert.equal(deniedHtml.includes("I need lessons"), false);

        const cookie = await signIn(pool, base);
        const page = await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } });
        const html = await page.text();
        assert.match(html, /<h2>Test call<\/h2>/);
        assert.match(html, /Test call step: failed Test call checks failed: greeting/);
        assert.match(html, /2026-06-01T09:00:00.000Z/);
        assert.match(html, /Amber: Hello &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
        assert.match(html, /Caller: I need lessons/);
        assert.equal(html.includes("<script>alert(1)</script>"), false);
        assert.equal(html.includes("Other school secret transcript"), false);

        const otherPage = await fetch(`${base}/amber/admin/clients/${other}`, { headers: { cookie } });
        const otherHtml = await otherPage.text();
        assert.match(otherHtml, /Other school secret transcript/);
        assert.equal(otherHtml.includes("I need lessons"), false);
        assert.equal(logged.join("\n").includes("I need lessons"), false);
        assert.equal(logged.join("\n").includes("Other school secret transcript"), false);
      } finally {
        console.log = original.log;
        console.error = original.error;
        console.warn = original.warn;
        await close();
      }
    });
  });
});

test("admin renders a dry-run transcript, falls back to the newest test call, and survives a purge", { skip: databaseSkip }, async () => {
  await withAdminEnv(async () => {
    await withSchema(async (pool) => {
      const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test", schoolName: "Alpha" });
      const older = new Date("2026-06-01T09:00:00.000Z");
      const newer = new Date("2026-06-02T09:00:00.000Z");
      await pool.query(
        `insert into calls (client_id, xai_call_id, is_test, started_at, transcript, purge_after) values
         ($1, 'old-dry', true, $2, $3::jsonb, $2::timestamptz + interval '30 days'),
         ($1, 'new-dry', true, $4, $5::jsonb, now() + interval '30 days')`,
        [
          id,
          older,
          JSON.stringify({ lines: [{ role: "assistant", text: "Old greeting" }] }),
          newer,
          JSON.stringify({
            lines: [
              { role: "assistant", text: "Good morning, Alpha" },
              { role: "caller", text: "Can someone call me back?" },
            ],
          }),
        ],
      );
      await pool.query(
        `insert into provisioning_steps (client_id, step, status, error) values ($1, 'test_call', 'done', null)`,
        [id],
      );
      const newest = await pool.query<{ id: string }>("select id from calls where xai_call_id = 'new-dry'");
      await pool.query("insert into approvals (client_id, script_version, test_call_id) values ($1, 1, $2)", [id, newest.rows[0].id]);

      const { base, close } = await listen(pool);
      try {
        const cookie = await signIn(pool, base);
        const page = await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } });
        const html = await page.text();
        assert.match(html, /Test call step: done/);
        assert.match(html, /2026-06-02T09:00:00.000Z/);
        assert.match(html, /assistant: Good morning, Alpha/);
        assert.match(html, /caller: Can someone call me back\?/);
        assert.equal(html.includes("Old greeting"), false);

        await pool.query("update calls set purge_after = now() - interval '1 day' where client_id = $1", [id]);
        await purgeExpired(pool, new Date());
        const purged = await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } });
        const purgedHtml = await purged.text();
        assert.match(purgedHtml, /No test transcript stored/);
        assert.equal(purgedHtml.includes("Good morning, Alpha"), false);

        const empty = await insertClient(pool, { plan: "entry", contactEmail: "empty@alpha.test", schoolName: "Empty" });
        const emptyPage = await fetch(`${base}/amber/admin/clients/${empty}`, { headers: { cookie } });
        assert.match(await emptyPage.text(), /No test transcript stored/);
      } finally {
        await close();
      }
    });
  });
});

test("retire refuses reserved, pre-wired, pooled, assigned, held and SID-less numbers, and checks CSRF and confirmation", { skip: databaseSkip }, async () => {
  await withAdminEnv(async () => {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const reservedDss = await insertPool(pool, { e164: LIVE_DSS, sid: "PNdss" });
      const reservedJon = await insertPool(pool, { e164: LIVE_JON, sid: "PNjon" });
      const wired = await insertPool(pool, { e164: "+441737555101", sid: "PNwired", secret: encryptSecret("pool-secret", key) });
      const pooled = await insertPool(pool, { e164: "+441737555102", sid: "PNpooled" });
      const assigned = await insertPool(pool, { e164: "+441737555103", sid: "PNassigned", state: "assigned" });
      const held = await insertPool(pool, { e164: "+441737555104", sid: "PNheld", state: "held" });
      const noSid = await insertPool(pool, { e164: "+441737555105", sid: null });
      const eligible = await insertPool(pool, { e164: "+441737555106", sid: "PNok" });
      const school = await insertClient(pool, { plan: "entry", contactEmail: "pool@alpha.test", schoolName: "Pool School" });
      await pool.query(
        `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, from_pool, status, released_at)
         values ($1, $2, '+441737555102', 'PNpooled', 'BUlocal', true, 'released', now())`,
        [school, pooled],
      );

      const fake = fakeTelephony();
      const { base, close } = await listen(pool, { fetchImpl: fake.fetchImpl });
      try {
        const cookie = await signIn(pool, base);
        const page = await fetch(`${base}/amber/admin`, { headers: { cookie } });
        const html = await page.text();
        const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
        assert.match(html, /Retire \(release to Twilio\)/);
        assert.equal(html.includes(`Type ${LIVE_DSS}`), false);

        const post = (body: Record<string, string>) =>
          fetch(`${base}/amber/admin`, {
            method: "POST",
            headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(body),
            redirect: "manual",
          });

        const badCsrf = await post({ csrf: "nope", action: "retire_pool", pool_id: eligible, confirm: "+441737555106" });
        assert.equal(badCsrf.status, 400);
        const badConfirm = await post({ csrf, action: "retire_pool", pool_id: eligible, confirm: "+441737555000" });
        assert.equal(badConfirm.status, 400);
        assert.match(await badConfirm.text(), /Type the number exactly/);

        const refusals: Array<[string, string, RegExp]> = [
          [reservedDss, LIVE_DSS, /reserved/],
          [reservedJon, LIVE_JON, /reserved/],
          [wired, "+441737555101", /pre-wired/],
          [pooled, "+441737555102", /pool/],
          [assigned, "+441737555103", /assigned or held/],
          [held, "+441737555104", /assigned or held/],
          [noSid, "+441737555105", /SID/],
        ];
        for (const [poolId, e164, pattern] of refusals) {
          const refused = await post({ csrf, action: "retire_pool", pool_id: poolId, confirm: e164 });
          assert.equal(refused.status, 400);
          assert.match(await refused.text(), pattern);
        }

        const states = await pool.query<{ e164: string; state: string }>("select e164, state from number_pool order by e164");
        assert.deepEqual(
          states.rows.map((row) => row.state),
          ["available", "available", "available", "assigned", "held", "available", "available", "available"],
        );
        assert.equal(fake.requests.length, 0);
        const audits = await pool.query("select 1 from audit_log where action like 'pool_number_retire%'");
        assert.equal(audits.rowCount, 0);

        const unauth = await fetch(`${base}/amber/admin`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: eligible, confirm: "+441737555106" }),
        });
        assert.equal(unauth.status, 404);
        const still = await pool.query<{ state: string }>("select state from number_pool where id = $1", [eligible]);
        assert.equal(still.rows[0].state, "available");
      } finally {
        await close();
      }
    });
  });
});

test("dry-run retire updates the database only and reports that no Twilio or xAI call was made", { skip: databaseSkip }, async () => {
  await withAdminEnv(async () => {
    await withSchema(async (pool) => {
      const school = await insertClient(pool, { plan: "entry", contactEmail: "dry@alpha.test", schoolName: "Dry School" });
      const poolId = await insertPool(pool, { e164: "+441737555201", sid: "PNdry", phoneId: "xai-dry", trunk: "TKdry" });
      await pool.query(
        `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, from_pool, status, released_at)
         values ($1, $2, '+441737555201', 'PNdry', 'BUlocal', false, 'released', null)`,
        [school, poolId],
      );
      const fake = fakeTelephony();
      const { base, close } = await listen(pool, { fetchImpl: fake.fetchImpl });
      try {
        const cookie = await signIn(pool, base);
        const page = await fetch(`${base}/amber/admin`, { headers: { cookie } });
        const csrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
        const retired = await fetch(`${base}/amber/admin`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: poolId, confirm: "+441737555201" }),
          redirect: "manual",
        });
        assert.equal(retired.status, 303);
        assert.match(retired.headers.get("location") ?? "", /notice=retired-dry-run/);
        const shown = await fetch(`${base}/amber/admin?notice=retired-dry-run`, { headers: { cookie } });
        assert.match(await shown.text(), /dry-run mode. No Twilio or xAI call was made/);
        const row = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
        assert.equal(row.rows[0].state, "retired");
        const released = await pool.query<{ released_at: Date | null }>(
          "select released_at from client_numbers where e164 = '+441737555201'",
        );
        assert.ok(released.rows[0].released_at);
        const audit = await pool.query<{ actor: string; meta: { dry_run: boolean } }>(
          "select actor, meta from audit_log where action = 'pool_number_retired'",
        );
        assert.equal(audit.rows[0].actor, "grant");
        assert.equal(audit.rows[0].meta.dry_run, true);
        assert.equal(fake.requests.length, 0);

        const again = await fetch(`${base}/amber/admin`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: poolId, confirm: "+441737555201" }),
          redirect: "manual",
        });
        assert.equal(again.status, 303);
        assert.match(again.headers.get("location") ?? "", /already-retired/);
        assert.equal(fake.requests.length, 0);
      } finally {
        await close();
      }
    });
  }, { PROVISIONING_DRY_RUN: "true" });
});

test("live-mode retire releases through fake Twilio and xAI, leaves state on error, and retries safely", { skip: databaseSkip }, async () => {
  await withAdminEnv(
    async () => {
      await withSchema(async (pool) => {
        const school = await insertClient(pool, { plan: "entry", contactEmail: "live@alpha.test", schoolName: "Live School" });
        const poolId = await insertPool(pool, {
          e164: "+441737555301",
          sid: "PN301",
          trunk: "TK301",
          phoneId: "xai-301",
          state: "quarantine",
        });
        await pool.query(
          `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, twilio_trunk_sid, xai_phone_id, from_pool, status)
           values ($1, $2, '+441737555301', 'PN301', 'BUlocal', 'TK301', 'xai-301', false, 'released')`,
          [school, poolId],
        );
        const fake = fakeTelephony();
        fake.numbers.push({ sid: "PN301", phone_number: "+441737555301", friendly_name: "amber", trunk_sid: "TK301" });
        fake.trunks.push({
          sid: "TK301",
          friendly_name: "amber-client",
          secure: true,
          transfer_mode: "enable-all",
          urls: [],
          numbers: ["PN301"],
        });
        fake.registrations.push({
          phone_number_id: "xai-301",
          phone_number: "+441737555301",
          name: "amber",
          url: "https://amber.test/hook",
        });

        const { base, close } = await listen(pool, {
          fetchImpl: fake.fetchImpl,
          provisioning: { encryptionKey: testEncryptionKey(), fetchImpl: fake.fetchImpl, sleep: async () => {} },
        });
        try {
          const cookie = await signIn(pool, base);
          const csrf = ((await (await fetch(`${base}/amber/admin`, { headers: { cookie } })).text()).match(/name="csrf" value="([^"]+)"/) ?? [])[1] ?? "";

          fake.faults.push(
            { method: "DELETE", path: /IncomingPhoneNumbers\/PN301/, status: 500 },
            { method: "DELETE", path: /IncomingPhoneNumbers\/PN301/, status: 500 },
            { method: "DELETE", path: /IncomingPhoneNumbers\/PN301/, status: 500 },
          );
          const failed = await fetch(`${base}/amber/admin`, {
            method: "POST",
            headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: poolId, confirm: "+441737555301" }),
            redirect: "manual",
          });
          assert.equal(failed.status, 400);
          const failedHtml = await failed.text();
          assert.match(failedHtml, /Twilio number release failed/);
          assert.equal(failedHtml.includes("secret-response-detail"), false);
          const unchanged = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
          assert.equal(unchanged.rows[0].state, "quarantine");
          const failAudit = await pool.query<{ actor: string; meta: { error: string } }>(
            "select actor, meta from audit_log where action = 'pool_number_retire_failed'",
          );
          assert.equal(failAudit.rows[0].actor, "grant");
          assert.match(failAudit.rows[0].meta.error, /Twilio number release failed/);
          assert.equal(JSON.stringify(failAudit.rows[0].meta).includes("test-secret"), false);
          assert.equal(JSON.stringify(failAudit.rows[0].meta).includes("secret-response-detail"), false);

          const retried = await fetch(`${base}/amber/admin`, {
            method: "POST",
            headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: poolId, confirm: "+441737555301" }),
            redirect: "manual",
          });
          assert.equal(retried.status, 303);
          const done = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
          assert.equal(done.rows[0].state, "retired");
          assert.equal(fake.numbers.some((n) => n.sid === "PN301"), false);
          assert.equal(fake.registrations.length, 0);
          const released = await pool.query<{ released_at: Date | null }>(
            "select released_at from client_numbers where e164 = '+441737555301'",
          );
          assert.ok(released.rows[0].released_at);
          const deletes = fake.requests.filter((r) => r.method === "DELETE").length;

          const again = await fetch(`${base}/amber/admin`, {
            method: "POST",
            headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: poolId, confirm: "+441737555301" }),
            redirect: "manual",
          });
          assert.equal(again.status, 303);
          assert.equal(fake.requests.filter((r) => r.method === "DELETE").length, deletes);
        } finally {
          await close();
        }
      });
    },
    {
      PROVISIONING_DRY_RUN: "false",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_API_KEY_SID: "SKtest",
      TWILIO_API_KEY_SECRET: "test-secret",
      XAI_API_KEY: "test-key",
      PUBLIC_BASE_URL: "https://amber.test",
    },
  );
});

test("live-mode retire with missing Twilio credentials changes nothing and makes no external call", { skip: databaseSkip }, async () => {
  await withAdminEnv(
    async () => {
      await withSchema(async (pool) => {
        const poolId = await insertPool(pool, { e164: "+441737555401", sid: "PN401" });
        const fake = fakeTelephony();
        const { base, close } = await listen(pool, { fetchImpl: fake.fetchImpl });
        try {
          const cookie = await signIn(pool, base);
          const csrf = ((await (await fetch(`${base}/amber/admin`, { headers: { cookie } })).text()).match(/name="csrf" value="([^"]+)"/) ?? [])[1] ?? "";
          const failed = await fetch(`${base}/amber/admin`, {
            method: "POST",
            headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, action: "retire_pool", pool_id: poolId, confirm: "+441737555401" }),
            redirect: "manual",
          });
          assert.equal(failed.status, 400);
          assert.match(await failed.text(), /Missing: TWILIO_ACCOUNT_SID/);
          const row = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
          assert.equal(row.rows[0].state, "available");
          assert.equal(fake.requests.length, 0);
          const audit = await pool.query("select 1 from audit_log where action = 'pool_number_retire_failed'");
          assert.equal(audit.rowCount, 1);
        } finally {
          await close();
        }
      });
    },
    {
      PROVISIONING_DRY_RUN: "false",
      TWILIO_ACCOUNT_SID: undefined,
      TWILIO_API_KEY_SID: undefined,
      TWILIO_API_KEY_SECRET: undefined,
      XAI_API_KEY: "test-key",
      PUBLIC_BASE_URL: "https://amber.test",
    },
  );
});

test("pool recycling still returns a number to the pool rather than retiring it", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "recycle@alpha.test", schoolName: "Recycle" });
    const poolId = await insertPool(pool, { e164: "+441737555501", sid: "PN501", state: "assigned" });
    await pool.query("update number_pool set last_client_id = $2 where id = $1", [poolId, id]);
    await pool.query(
      `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, from_pool, status)
       values ($1, $2, '+441737555501', 'PN501', 'BUlocal', true, 'active')`,
      [id, poolId],
    );
    await returnNumberToPool(pool, id);
    const row = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
    assert.equal(row.rows[0].state, "available");
  });
});
