import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { finishCall, insertCallRow, insertClient, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { checkTestCall, startTestCall } from "../../src/receptionist/provisioning/test-call.js";
import { provisionAndTest, resumeProvisioning } from "../../src/receptionist/provisioning/resume.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import { fakeTelephony, type FakeTelephony } from "../helpers/fake-telephony.js";

const ENV = {
  PROVISIONING_DRY_RUN: "false",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_API_KEY_SID: "SKtest",
  TWILIO_API_KEY_SECRET: "test-secret",
  TWILIO_TEST_CALLER_NUMBER: "+441737999999",
  XAI_API_KEY: "test-key",
  PUBLIC_BASE_URL: "https://amber.test",
};
const PLACED = new Date("2026-06-01T09:00:00Z");
const later = (seconds: number) => new Date(PLACED.getTime() + seconds * 1000);
const GREETING = "Hello, Alpha, I'm Amber, the AI receptionist. Calls are transcribed so we can follow up on your enquiry. How can I help?";

async function placed(
  fn: (ctx: { pool: pg.Pool; fake: FakeTelephony; id: string; deps: any }) => Promise<void>,
  wrapFetch?: (fetchImpl: typeof fetch, pool: pg.Pool) => typeof fetch,
) {
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  try {
    await withSchema(async (pool) => {
      const fake = fakeTelephony();
      const id = await insertClient(pool, { plan: "entry", contactEmail: "t@school.test", schoolName: "Alpha" });
      for (const to of ["details_submitted", "provisioning", "testing"] as const) {
        await transitionClient(pool, { clientId: id, to, actor: "test" });
      }
      // These schools started on the live service, so they may be rung.
      await pool.query("update clients set provisioning_mode = 'live' where id = $1", [id]);
      await insertScriptVersion(pool, { clientId: id, greeting: GREETING, instructions: "i", keyterms: [], facts: {} as never });
      await pool.query(
        `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status)
         values ($1, '+441737000001', 'PN1', 'BUlocal', 'active')`,
        [id],
      );
      const deps = {
        encryptionKey: testEncryptionKey(),
        fetchImpl: wrapFetch ? wrapFetch(fake.fetchImpl, pool) : fake.fetchImpl,
        now: () => PLACED,
        sleep: async () => {},
      };
      await startTestCall(pool, id, deps);
      await fn({ pool, fake, id, deps });
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function answered(pool: pg.Pool, id: string, lines: string[]): Promise<void> {
  await insertCallRow(pool, {
    clientId: id, xaiCallId: "c1", fromE164: "+441737999999", toE164: "+441737000001",
    isTest: true, startedAt: later(5), purgeAfter: later(86_400),
  });
  await finishCall(pool, {
    xaiCallId: "c1", endedAt: later(30), durationSeconds: 25, billableMinutes: 0,
    outcome: "test", summary: "s", transcript: { lines, tools: [] },
  });
}

const status = async (pool: pg.Pool) => (await pool.query<{ status: string }>("select status from clients")).rows[0].status;

test("live test call: rings the new number from the test caller with a spoken enquiry", { skip: databaseSkip }, async () => {
  await placed(async ({ fake, pool }) => {
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].To, "+441737000001");
    assert.equal(fake.calls[0].From, "+441737999999");
    assert.match(fake.calls[0].Twiml, /<Say voice="[^"]+" language="en-GB">[^<]*Test Pupil/);
    assert.equal(await status(pool), "testing");
  });
});

test("live test call: a good transcript asks Grant for approval and links the call", { skip: databaseSkip }, async () => {
  await placed(async ({ pool, id, deps }) => {
    await answered(pool, id, [`Amber: ${GREETING}`, "Caller: I am Test Pupil"]);
    await checkTestCall(pool, id, { ...deps, now: () => later(60) });
    assert.equal(await status(pool), "awaiting_approval");
    const approval = await pool.query("select test_call_id from approvals");
    assert.ok(approval.rows[0].test_call_id);
  });
});

test("live test call: a missing AI disclosure blocks", { skip: databaseSkip }, async () => {
  await placed(async ({ pool, id, deps }) => {
    await answered(pool, id, ["Amber: Hello, Alpha, Amber here.", "Caller: Hi"]);
    await checkTestCall(pool, id, { ...deps, now: () => later(60) });
    assert.equal(await status(pool), "provisioning_blocked");
    const step = await pool.query("select status, error from provisioning_steps where step = 'test_call'");
    assert.equal(step.rows[0].status, "failed");
    assert.match(step.rows[0].error, /AI receptionist/);
  });
});

test("live test call: it waits for the call, then blocks if none arrives in five minutes", { skip: databaseSkip }, async () => {
  await placed(async ({ pool, id, deps }) => {
    await checkTestCall(pool, id, { ...deps, now: () => later(120) });
    assert.equal(await status(pool), "testing");
    await checkTestCall(pool, id, { ...deps, now: () => later(301) });
    assert.equal(await status(pool), "provisioning_blocked");
  });
});

test("live test call: a call whose reply is lost is not placed again by itself", { skip: databaseSkip }, async () => {
  await placed(async ({ pool, fake, id, deps }) => {
    await pool.query("delete from provisioning_steps where step = 'test_call'");
    fake.faults.push({ method: "POST", path: /Calls/, after: true });
    await startTestCall(pool, id, deps);
    await resumeProvisioning(pool, deps);
    assert.equal(fake.calls.length, 2);
    assert.equal(await status(pool), "provisioning_blocked");
  });
});

test("live test call: retrying after a failed check places a new call and buys nothing", { skip: databaseSkip }, async () => {
  await placed(async ({ pool, fake, id, deps }) => {
    await checkTestCall(pool, id, { ...deps, now: () => later(301) });
    await pool.query("update client_numbers set twilio_trunk_sid = 'TK1', xai_phone_id = 'x', xai_webhook_secret_enc = 'e'");
    await transitionClient(pool, { clientId: id, to: "provisioning", actor: "grant" });
    process.env.TWILIO_LOCAL_BUNDLE_SID = "BUlocal";
    await provisionAndTest(pool, id, deps);
    delete process.env.TWILIO_LOCAL_BUNDLE_SID;
    assert.equal(fake.calls.length, 2);
    assert.equal(await status(pool), "testing");
    assert.equal(fake.requests.filter((r) => r.url.pathname.includes("IncomingPhoneNumbers")).length, 0);
  });
});

test("the test call is recorded as running before it is placed, so a lost save cannot ring twice", { skip: databaseSkip }, async () => {
  let during: string | undefined;
  const watch = (inner: typeof fetch, pool: pg.Pool) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/Calls.json")) {
        during = (await pool.query("select status from provisioning_steps where step = 'test_call'")).rows[0]?.status;
      }
      return inner(input, init);
    }) as typeof fetch;
  await placed(async ({ pool, fake, id, deps }) => {
    assert.equal(during, "running");
    assert.equal(fake.calls.length, 1);
    const step = await pool.query("select status, external_id from provisioning_steps where client_id = $1 and step = 'test_call'", [id]);
    assert.equal(step.rows[0].status, "running");
    assert.match(step.rows[0].external_id, /^CA/);
    await startTestCall(pool, id, deps);
    assert.equal(fake.calls.length, 1);
  }, watch);
});
