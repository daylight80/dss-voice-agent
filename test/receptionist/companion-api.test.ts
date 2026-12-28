import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { purgeExpired } from "../../src/receptionist/admin/retention.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import { transcriptExpiry, upsertCallTranscript } from "../../src/receptionist/companion/transcripts.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import type { StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import type pg from "pg";

test("companion migration stores RLS tables and client voice defaults", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test", voice: "sal" });
    const row = await pool.query<{ voice: string; voice_id: string; availability_override: string }>(
      "select voice, voice_id, availability_override from clients where id = $1",
      [id],
    );
    assert.equal(row.rows[0].voice_id, "sal");
    assert.equal(row.rows[0].voice, "sal");
    assert.equal(row.rows[0].availability_override, "answering");
    const rls = await pool.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = current_schema()
         and c.relname in ('call_transcripts', 'client_push_tokens', 'client_app_sessions')`,
    );
    assert.equal(rls.rows.length, 3);
    assert.equal(rls.rows.every((item) => item.relrowsecurity), true);
  });
});

test("request-link is neutral, verify issues a bearer token, and logout revokes it", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const mail: Array<{ to: string; text: string }> = [];
    const id = await seedSchool(pool);
    const { base, close } = await listen(pool, {
      sendMail: async (message) => {
        mail.push({ to: message.to, text: message.text });
      },
    });
    try {
      const unknown = await post(base, "/api/amber/auth/request-link", { email: "nobody@alpha.test" });
      const known = await post(base, "/api/amber/auth/request-link", { email: "sam@alpha.test" });
      assert.equal(unknown.status, 200);
      assert.equal(known.status, 200);
      assert.deepEqual(await unknown.json(), await known.json());
      assert.equal(mail.length, 1);
      assert.equal(mail[0].to, "sam@alpha.test");
      const code = mail[0].text.match(/code in the AI Call Assist app within 15 minutes: (\d{6})/)?.[1];
      assert.ok(code);
      assert.ok(!mail[0].text.includes("http"), "the email carries no link");
      const verified = await post(base, "/api/amber/auth/verify", { email: "sam@alpha.test", code });
      assert.equal(verified.status, 200);
      const body = (await verified.json()) as { token: string };
      assert.ok(body.token);
      const me = await get(base, "/api/amber/me", body.token);
      assert.equal(me.status, 200);
      const profile = (await me.json()) as { school: { id: string }; plan: { key: number }; voice_id: string };
      assert.equal(profile.school.id, id);
      assert.equal(profile.plan.key, 100);
      assert.equal(profile.voice_id, "eve");
      const loggedOut = await post(base, "/api/amber/auth/logout", {}, body.token);
      assert.equal(loggedOut.status, 200);
      const again = await get(base, "/api/amber/me", body.token);
      assert.equal(again.status, 401);
    } finally {
      await close();
    }
  });
});

test("companion calls, settings, push tokens, top-up and billing stay scoped to the signed-in school", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  process.env.PUBLIC_BASE_URL = "https://amber.test";
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    const beta = await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    const started = new Date("2026-01-06T10:00:00.000Z");
    const alphaCall = await upsertCallTranscript(pool, {
      clientId: alpha,
      callSid: "call-alpha",
      callerNumber: "+447700900001",
      callbackNumber: "+447700900001",
      callReason: "New enquiry",
      outcome: "enquiry",
      needsYouHeadline: "Call the pupil back",
      needsYouSummary: "A pupil asked about lessons.",
      summaryHeadline: "Lesson enquiry",
      summaryBody: "A pupil asked about automatic lessons.",
      turns: [{ speaker: "caller", text: "I want automatic lessons." }],
      dualcontrolSynced: false,
      startedAt: started,
      durationSeconds: 90,
    });
    await upsertCallTranscript(pool, {
      clientId: beta,
      callSid: "call-beta",
      callerNumber: "+447700900002",
      callReason: "General",
      outcome: "other",
      needsYouHeadline: "Other school",
      needsYouSummary: "Not yours.",
      summaryHeadline: "Other",
      summaryBody: "Other school call.",
      turns: [],
      dualcontrolSynced: false,
      startedAt: started,
    });
    const stripe = fakeStripe();
    const { base, close } = await listen(pool, { stripe, now: () => new Date("2026-01-07T10:00:00.000Z") });
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const list = await get(base, "/api/amber/calls?outcome=enquiry&q=automatic", token);
      assert.equal(list.status, 200);
      const listed = (await list.json()) as { calls: Array<{ id: string }> };
      assert.equal(listed.calls.length, 1);
      assert.equal(listed.calls[0].id, alphaCall);

      const detail = await get(base, `/api/amber/calls/${alphaCall}`, token);
      assert.equal(detail.status, 200);
      const full = (await detail.json()) as { transcript_turns: Array<{ speaker: string }> };
      assert.equal(full.transcript_turns[0].speaker, "caller");

      const stolen = await get(base, `/api/amber/calls/${alphaCall}`, await signIn(pool, base, "bea@beta.test"));
      assert.equal(stolen.status, 404);

      const badVoice = await patch(base, "/api/amber/settings", { voice_id: "luna" }, token);
      assert.equal(badVoice.status, 400);
      const saved = await patch(
        base,
        "/api/amber/settings",
        {
          voice_id: "sal",
          receptionist_name: "Sam",
          availability_override: "on_lesson",
          overage_spend_limit_gbp: 20,
          push_notifications_enabled: true,
          email_notifications_enabled: false,
        },
        token,
      );
      assert.equal(saved.status, 200);
      const after = (await saved.json()) as { voice_id: string; availability_override: string };
      assert.equal(after.voice_id, "sal");
      assert.equal(after.availability_override, "on_lesson");

      const push = await post(
        base,
        "/api/amber/push-token",
        { expo_push_token: "ExponentPushToken[abc123]", platform: "ios" },
        token,
      );
      assert.equal(push.status, 200);

      const topup = await post(base, "/api/amber/topup", { pack: 50 }, token);
      assert.equal(topup.status, 200);
      assert.equal(((await topup.json()) as { url: string }).url, "https://checkout.stripe.test/topup");

      await pool.query("update clients set stripe_customer_id = 'cus_alpha' where id = $1", [alpha]);
      const portal = await post(base, "/api/amber/billing-portal", {}, token);
      assert.equal(portal.status, 200);
      assert.equal(((await portal.json()) as { url: string }).url, "https://billing.stripe.test/portal");
    } finally {
      await close();
    }
  });
});

test("sign-out and sign-in elsewhere stop this phone's notifications, and only this phone's", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    const beta = await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    const { base, close } = await listen(pool);
    const phone = "ExponentPushToken[phone]";
    const other = "ExponentPushToken[other]";
    const rows = async () =>
      (
        await pool.query<{ client_id: string; expo_push_token: string }>(
          "select client_id, expo_push_token from client_push_tokens",
        )
      ).rows
        .map((row) => `${row.client_id} ${row.expo_push_token}`)
        .sort();
    const register = async (token: string, push: string) => {
      const response = await post(base, "/api/amber/push-token", { expo_push_token: push, platform: "android" }, token);
      assert.equal(response.status, 200);
    };
    try {
      const alphaToken = await signIn(pool, base, "sam@alpha.test");
      await register(alphaToken, phone);
      await register(alphaToken, other);

      const betaToken = await signIn(pool, base, "bea@beta.test");
      await register(betaToken, phone);
      assert.deepEqual(await rows(), [`${alpha} ${other}`, `${beta} ${phone}`].sort());

      const out = await post(base, "/api/amber/auth/logout", { expo_push_token: phone }, betaToken);
      assert.equal(out.status, 200);
      assert.deepEqual(await rows(), [`${alpha} ${other}`]);

      // Older app builds sign out with no token.
      const old = await post(base, "/api/amber/auth/logout", {}, alphaToken);
      assert.equal(old.status, 200);
      assert.deepEqual(await rows(), [`${alpha} ${other}`]);
    } finally {
      await close();
    }
  });
});

test("the profile gives each school its own active receptionist number", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    const add = (e164: string, status: string) =>
      pool.query(
        `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status)
         values ($1, $2, 'PN-test', 'BU-test', $3)`,
        [alpha, e164, status],
      );
    await add("+442079460001", "released");
    await add("+442079460002", "active");
    const { base, close } = await listen(pool);
    const numberFor = async (email: string) => {
      const response = await get(base, "/api/amber/me", await signIn(pool, base, email));
      return ((await response.json()) as { receptionist_number: string | null }).receptionist_number;
    };
    try {
      assert.equal(await numberFor("sam@alpha.test"), "+442079460002");
      assert.equal(await numberFor("bea@beta.test"), null);
    } finally {
      await close();
    }
  });
});

test("the Formula Jon number migration records it once, for that school only", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const jon = await seedSchool(pool, { school: "Formula Jon Driving School" });
    await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    const sql = await readFile(new URL("../../migrations/021_formula_jon_number.sql", import.meta.url), "utf8");
    await pool.query(sql);
    await pool.query(sql);
    const rows = await pool.query("select client_id, e164, status, pool_id from client_numbers");
    assert.deepEqual(rows.rows, [{ client_id: jon, e164: "+441737301674", status: "active", pool_id: null }]);
  });
});

test("companion transcripts expire after 30 days and the purge removes them", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await seedSchool(pool);
    const started = new Date("2025-11-01T10:00:00.000Z");
    await upsertCallTranscript(pool, {
      clientId: id,
      callSid: "old-call",
      callReason: "General",
      outcome: "other",
      needsYouHeadline: "Old",
      needsYouSummary: "Old call.",
      summaryHeadline: "Old",
      summaryBody: "Old call.",
      turns: [{ speaker: "receptionist", text: "Hello." }],
      dualcontrolSynced: false,
      startedAt: started,
    });
    const expiry = transcriptExpiry(started);
    assert.equal(expiry.toISOString(), new Date(started.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString());
    const counts = await purgeExpired(pool, new Date("2025-12-05T10:00:00.000Z"));
    assert.equal(counts.transcripts, 1);
    const left = await pool.query("select 1 from call_transcripts");
    assert.equal(left.rowCount, 0);
  });
});

async function seedSchool(
  pool: pg.Pool,
  input?: { email?: string; school?: string },
): Promise<string> {
  const facts = sampleFacts({
    contact_email: input?.email ?? "sam@alpha.test",
    school_name: input?.school ?? "Alpha Driving School",
    notify_emails: [input?.email ?? "sam@alpha.test"],
  });
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: facts.contact_email,
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    facts,
    notifyEmails: facts.notify_emails,
    transferNumber: facts.transfer_number,
  });
  await pool.query("update clients set status = 'active', facts = $2::jsonb where id = $1", [id, JSON.stringify(facts)]);
  return id;
}

async function signIn(pool: pg.Pool, base: string, email: string): Promise<string> {
  const mail: string[] = [];
  // Issue a link directly so this helper does not depend on the mail capture of another test.
  const { issueCompanionLink } = await import("../../src/receptionist/companion/auth.js");
  const client = await pool.query<{ id: string }>("select id from clients where contact_email = $1", [email]);
  const issued = await issueCompanionLink(pool, client.rows[0].id, new Date("2026-01-07T10:00:00.000Z"));
  void mail;
  const verified = await post(base, "/api/amber/auth/verify", { token: issued.token });
  assert.equal(verified.status, 200);
  return ((await verified.json()) as { token: string }).token;
}

async function listen(
  pool: pg.Pool,
  extra?: Partial<ReceptionistRuntime>,
): Promise<{ base: string; close: () => Promise<void> }> {
  const runtime: ReceptionistRuntime = {
    enabled: true,
    pool,
    encryptionKey: testEncryptionKey(),
    now: extra?.now ?? (() => new Date("2026-01-07T10:00:00.000Z")),
    sendMail: extra?.sendMail,
    stripe: extra?.stripe,
  };
  const app = createApp({ receptionist: runtime });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function fakeStripe(): StripeGateway {
  return {
    async createCheckoutSession() {
      return { id: "cs_topup", url: "https://checkout.stripe.test/topup" };
    },
    async retrieveCheckoutSession() {
      return undefined;
    },
    async retrieveSubscription() {
      return undefined;
    },
    async createPortalSession() {
      return { url: "https://billing.stripe.test/portal" };
    },
    async cancelSubscription() {},
    async cancelAtPeriodEnd() {},
  };
}

async function post(base: string, path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function patch(base: string, path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function get(base: string, path: string, token: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
}
