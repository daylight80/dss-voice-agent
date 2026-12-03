import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { runChecks, testCallTwiml } from "../../src/receptionist/approval/test-call.js";
import { signApprovalToken } from "../../src/receptionist/approval/tokens.js";
import type { SendEmail } from "../../src/receptionist/calls/usage.js";
import { billingConfig, provisioningConfig } from "../../src/receptionist/config.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { createProvisioner, type ProvisionDeps } from "../../src/receptionist/provisioning/run.js";
import type { TwilioApi } from "../../src/receptionist/provisioning/twilio.js";
import type { XaiPhones } from "../../src/receptionist/provisioning/xai.js";
import { greetingBody } from "../../src/receptionist/script/render.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const NOW = new Date("2027-01-15T12:00:00Z");
const KEY = crypto.randomBytes(32);
const SECRET = crypto.randomBytes(32).toString("hex");
const CALLER = "+447700900999";
const GREETING = `Good afternoon. ${greetingBody("Oak Driving School", "Poppy")}`;
const TRANSCRIPT = [`Poppy: ${GREETING}`, "Caller: Hello, my name is Test Pupil."];

const call = { transcript: TRANSCRIPT, schoolName: "Oak Driving School", assistantName: "Poppy", connectedAfterSeconds: 5, leadSaved: false };
const failed = (over: Partial<typeof call>) => runChecks({ ...call, ...over }).filter((c) => c.required && !c.ok).map((c) => c.name);

test("the test call must connect, greet properly and hear the caller", () => {
  assert.deepEqual(failed({}), []);
  assert.deepEqual(failed({ transcript: [`Poppy: ${GREETING.replace("AI receptionist", "receptionist")}`, "Caller: Hi"] }),
    ['The greeting says "AI receptionist"']);
  assert.deepEqual(failed({ assistantName: "Daisy" }), ["The greeting gives the receptionist's name"]);
  assert.deepEqual(failed({ transcript: [TRANSCRIPT[0]] }), ["The caller was heard"]);
  assert.deepEqual(failed({ connectedAfterSeconds: 25 }), ["Connected within 20 seconds"]);
  assert.match(testCallTwiml('Sutton </Say><Dial>1</Dial>'), /Sutton &#60;\/Say&#62;&#60;Dial&#62;/);
});

type World = {
  url: string;
  pool: Pool;
  id: string;
  deps: ProvisionDeps;
  sent: Parameters<SendEmail>[0][];
  placed: Parameters<TwilioApi["placeCall"]>[0][];
  run: () => Promise<void>;
  /** The new number answers and the call ends. */
  answer: (transcript?: string[]) => Promise<void>;
  status: () => Promise<string>;
  approvalLink: () => string;
};

async function withWorld(fn: (world: World) => Promise<void>) {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const sent: Parameters<SendEmail>[0][] = [];
    const placed: World["placed"] = [];
    const sendEmail: SendEmail = async (message) => (sent.push(message), true);
    const billing = billingConfig({
      STRIPE_SECRET_KEY: "x", STRIPE_WEBHOOK_SECRET: "x", STRIPE_PRICE_ENTRY: "a",
      STRIPE_PRICE_PLAN200: "b", STRIPE_PRICE_PLAN300: "c", PUBLIC_BASE_URL: "https://amber.example.test",
      APPROVAL_SIGNING_SECRET: SECRET, SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
      NOTIFY_TO_EMAIL: "agency@example.test", ADMIN_APPROVAL_EMAIL: "approve@example.test",
      PRIVACY_URL: "https://site.example.test/privacy/",
    });
    const deps: ProvisionDeps = {
      pool,
      twilio: {
        bundleStatus: async () => "twilio-approved",
        findOwned: async () => undefined,
        findAvailable: async () => "+447700900100",
        buy: async (order) => ({ sid: "PN1", e164: order.e164, status: "in-use" }),
        getNumber: async (sid) => ({ sid, e164: "", status: "in-use" }),
        placeCall: async (placedCall) => (placed.push(placedCall), "CA1"),
        release: async () => {},
        ensureTrunk: async () => "TK1",
      },
      xai: { findByNumber: async () => undefined, create: async () => ({ id: "phone_1", secret: "s" }), remove: async () => {} } as XaiPhones,
      config: { ...provisioningConfig({}), dryRun: false, testCaller: CALLER },
      encryptionKey: KEY, publicBaseUrl: billing.publicBaseUrl, protectedNumbers: [], sendEmail,
      notifyEmail: billing.notifyEmail, approvalEmail: billing.approvalEmail, approvalSecret: billing.signingSecret,
      now: () => NOW,
    };
    const provisioner = createProvisioner(deps);
    const id = (await pool.query(
      `insert into clients (plan, contact_email, notify_emails, status, school_name, assistant_name, facts)
       values ('entry', 'school@example.test', '{school@example.test}', 'details_submitted', 'Oak Driving School', 'Poppy',
               '{"areas":["Sutton"]}') returning id`,
    )).rows[0].id as string;
    const app = createApp({
      receptionist: {
        pool, encryptionKey: KEY, sendEmail, calls: { capBehaviour: "message_only" },
        billing: { pool, stripe: {} as never, sendEmail, billing, now: () => NOW },
      } as never,
    });
    const server = app.listen(0);
    let calls = 0;
    try {
      await fn({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        pool, id, deps, sent, placed,
        run: () => provisioner.provision(id),
        answer: async (transcript = TRANSCRIPT) => {
          await pool.query(
            `insert into calls (client_id, xai_call_id, from_e164, is_test, started_at, ended_at, transcript, purge_after)
             values ($1, $2, $3, true, $4, $4, $5, $4)`,
            [id, `call-${++calls}`, CALLER, NOW, JSON.stringify(transcript)],
          );
        },
        status: async () => (await pool.query("select status from clients")).rows[0].status,
        approvalLink: () => /\/amber\/approve\/\S+/.exec(sent.filter((m) => m.to === "approve@example.test").at(-1)!.text)![0],
      });
    } finally {
      server.close();
    }
  });
}

async function open(url: string) {
  const res = await fetch(url);
  const page = await res.text();
  return {
    status: res.status,
    page,
    cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "",
    csrf: /name="csrf" value="([^"]*)"/.exec(page)?.[1] ?? "",
  };
}

const post = (url: string, body: Record<string, string>, cookie = "") =>
  fetch(url, { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams(body) });

test("a passed test call asks Grant, and only his button makes the school live", { skip }, async () => {
  await withWorld(async ({ url, pool, id, sent, placed, run, answer, status, approvalLink }) => {
    await run();
    await run();
    assert.equal(await status(), "testing");
    assert.deepEqual([placed.length, placed[0].to, placed[0].from], [1, "+447700900100", CALLER]);
    await answer();
    await run();
    await run();
    assert.equal(await status(), "awaiting_approval");
    assert.equal(sent.length, 1);
    for (const shown of ["Oak Driving School", "+447700900100", "Test Pupil", "PASS", "WARNING", "## How you speak"]) {
      assert.ok(sent[0].text.includes(shown), shown);
    }

    const link = `${url}${approvalLink()}`;
    await open(link);
    const { cookie, csrf } = await open(link);
    assert.equal(await status(), "awaiting_approval");
    assert.equal((await pool.query("select decision from approvals")).rows[0].decision, null);

    assert.equal((await post(link, { csrf: "wrong", decision: "approved" }, cookie)).status, 403);
    assert.equal((await post(link, { csrf, decision: "approved" })).status, 403);
    assert.equal((await open(`${link.slice(0, -2)}xx`)).status, 400);
    const claim = { approvalId: (await pool.query("select id from approvals")).rows[0].id, clientId: id, version: 1 };
    const expired = signApprovalToken(claim, new Date(NOW.getTime() - 1000), SECRET);
    assert.equal((await open(`${url}/amber/approve/${expired}`)).status, 400);
    assert.equal(await status(), "awaiting_approval");

    assert.equal((await post(link, { csrf, decision: "approved" }, cookie)).status, 200);
    assert.equal((await post(link, { csrf, decision: "approved" }, cookie)).status, 400);
    assert.equal((await open(link)).status, 400);

    const client = (await pool.query("select status, approved_at, approved_by from clients")).rows[0];
    assert.deepEqual([client.status, client.approved_at, client.approved_by], ["active", NOW, "grant"]);
    assert.deepEqual((await pool.query("select approved_at from script_versions")).rows[0].approved_at, NOW);
    assert.equal((await pool.query("select decided_by from approvals")).rows[0].decided_by, "grant");
    assert.equal((await pool.query(
      "select 1 from audit_log where actor = 'grant' and meta->>'to' = 'active'")).rowCount, 1);
    const welcomes = sent.filter((m) => m.to === "school@example.test");
    assert.equal(welcomes.length, 1);
    for (const shown of ["07700 900100", "Poppy", "100 minutes", "recorded and transcribed", "/privacy/"]) {
      assert.ok(welcomes[0].text.includes(shown), shown);
    }
    // Top-up prices are not confirmed, and no terms link was supplied.
    assert.doesNotMatch(welcomes[0].text, /buy more|Terms:/);
  });
});

test("a failed or missing test call blocks the school", { skip }, async () => {
  await withWorld(async ({ deps, sent, run, answer, status }) => {
    await run();
    await answer(["Poppy: Hello there.", "Caller: Hi"]);
    await run();
    assert.equal(await status(), "provisioning_blocked");
    assert.match(sent[0].text, /FAIL {2}The greeting says "AI receptionist"/);
    await createProvisioner(deps).sweep();
    assert.equal(sent.length, 1);
  });
  await withWorld(async ({ deps, run, status }) => {
    await run();
    deps.now = () => new Date(NOW.getTime() + 11 * 60_000);
    await run();
    assert.equal(await status(), "provisioning_blocked");
  });
});

test("rejecting leaves the school not live", { skip }, async () => {
  await withWorld(async ({ url, sent, run, answer, status, approvalLink }) => {
    await run();
    await answer();
    await run();
    const link = `${url}${approvalLink()}`;
    const { cookie, csrf } = await open(link);
    assert.equal((await post(link, { csrf, decision: "rejected" }, cookie)).status, 200);
    assert.equal(await status(), "rejected");
    assert.equal(sent.length, 1);
  });
});

test("requested changes go to the school, then the script, test and approval are done again", { skip }, async () => {
  await withWorld(async ({ url, pool, deps, sent, placed, run, answer, status, approvalLink }) => {
    await run();
    await answer();
    await run();
    const link = `${url}${approvalLink()}`;
    const { cookie, csrf } = await open(link);
    assert.equal((await post(link, { csrf, decision: "changes_requested" }, cookie)).status, 400);
    await post(link, { csrf, decision: "changes_requested", note: "Please add Cheam." }, cookie);
    assert.equal(await status(), "provisioning");
    await createProvisioner(deps).sweep();
    assert.equal(placed.length, 1);

    const mail = sent.at(-1)!;
    assert.equal(mail.to, "school@example.test");
    assert.match(mail.text, /Please add Cheam/);
    const opened = await post(`${url}/amber/magic`, { t: /magic\?t=(\S+)/.exec(mail.text)![1] });
    const session = opened.headers.get("set-cookie")!.split(";")[0];
    const form = await (await fetch(`${url}/amber/onboarding`, { headers: { cookie: session } })).text();
    const token = /name="csrf" value="([^"]*)"/.exec(form)![1];
    await post(`${url}/amber/onboarding`, {
      csrf: token, school_name: "Oak Driving School", contact_name: "Sam", contact_email: "school@example.test",
      assistant_name: "Poppy", areas: "Sutton\nCheam", lesson_manual: "yes", price_label_0: "Single lesson",
      price_amount_0: "38", open_monday: "09:00", close_monday: "17:00", terms: "yes",
    }, session);
    const review = await (await fetch(`${url}/amber/onboarding/review`, { headers: { cookie: session } })).text();
    const submitted = await post(`${url}/amber/onboarding/submit`,
      { csrf: token, seen: /name="seen" value="([^"]*)"/.exec(review)![1] }, session);
    assert.equal(submitted.status, 303);

    await run();
    assert.equal(await status(), "testing");
    assert.equal(placed.length, 2);
    await answer();
    await run();
    assert.equal(await status(), "awaiting_approval");
    const versions = await pool.query("select facts_snapshot->'areas' as areas from script_versions order by version desc");
    assert.deepEqual([versions.rowCount, versions.rows[0].areas], [2, ["Sutton", "Cheam"]]);
    assert.equal((await open(link)).status, 400);
    assert.equal((await open(`${url}${approvalLink()}`)).status, 200);
  });
});
