import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { eraseCaller, purgeExpired, releaseDue, releaseNumber, type ReleaseDeps } from "../../src/receptionist/admin/jobs.js";
import { createMagicLink } from "../../src/receptionist/approval/tokens.js";
import type { SendEmail } from "../../src/receptionist/calls/usage.js";
import * as repo from "../../src/receptionist/clients/repo.js";
import { billingConfig } from "../../src/receptionist/config.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { renderScript } from "../../src/receptionist/script/render.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const NOW = new Date("2027-01-15T12:00:00Z");
const DAY = 86_400_000;
const KEY = crypto.randomBytes(32);
const DSS = "+442081941993";

type Sent = Parameters<SendEmail>[0];

async function addClient(pool: Pool, school: string, number: string, status = "active", sid = "PN1") {
  const facts = { areas: [`${school} town`] };
  const id = (await pool.query(
    `insert into clients (plan, status, school_name, assistant_name, contact_email, facts, stripe_subscription_id,
                          dualcontrol_form_key_enc)
     values ('entry', $1, $2, 'Sam', 'school@example.test', $3, $4, $5) returning id`,
    [status, school, JSON.stringify(facts), `sub_${school}`, encryptSecret("dc-secret-key", KEY)],
  )).rows[0].id as string;
  await pool.query(
    `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, twilio_trunk_sid, xai_phone_id,
                                 xai_webhook_secret_enc, status)
     values ($1, $2, $3, 'bundle', 'TK1', 'phone_1', $4, 'active')`,
    [id, number, sid, encryptSecret("webhook-secret", KEY)],
  );
  await repo.saveScriptVersion(pool, id, renderScript({ schoolName: school, assistantName: "Sam", facts }));
  return id;
}

let calls = 0;
async function addCall(pool: Pool, clientId: string, from: string, at = NOW, leadPhone?: string) {
  const callRowId = (await repo.startCall(pool, {
    clientId, xaiCallId: `call-${++calls}`, from, to: "+447700900001", isTest: false, startedAt: at, retentionDays: 30,
  }))!;
  await repo.saveLead(pool, {
    clientId, callRowId, type: "lead", isTest: false, name: "Jane", phone: leadPhone, details: {}, retentionDays: 30,
  }, at);
  await repo.rememberCaller(pool, clientId, from, "Jane", at);
  return callRowId;
}

const count = async (pool: Pool, table: string, clientId?: string) =>
  (await pool.query(`select count(*)::int as n from ${table} ${clientId ? "where client_id = $1" : ""}`,
    clientId ? [clientId] : [])).rows[0].n as number;

function releaseDeps(pool: Pool, log: string[], sent: Sent[]): ReleaseDeps {
  return {
    pool, dryRun: false, protectedNumbers: [DSS], notifyEmail: "agency@example.test", now: () => NOW,
    sendEmail: async (message) => (sent.push(message), true),
    twilio: { release: async (number: { numberSid: string }) => void log.push(`release ${number.numberSid}`) } as never,
    xai: { remove: async (id: string) => void log.push(`remove ${id}`) } as never,
  };
}

test("only data past its date is purged", { skip }, async () => {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const id = await addClient(pool, "alpha", "+447700900001");
    await addCall(pool, id, "+447700900111", new Date(NOW.getTime() - 31 * DAY));
    const recent = await addCall(pool, id, "+447700900222", new Date(NOW.getTime() - 29 * DAY));
    assert.deepEqual(await purgeExpired(pool, NOW), { calls: 1, leads: 1, callerMemory: 1 });
    assert.deepEqual((await pool.query("select id from calls")).rows, [{ id: recent }]);
    assert.deepEqual([await count(pool, "leads"), await count(pool, "caller_memory")], [1, 1]);
    const entry = (await pool.query("select meta from audit_log where action = 'purge'")).rows[0];
    assert.deepEqual(entry.meta, { calls: 1, leads: 1, callerMemory: 1 });
  });
});

test("erasing a caller touches only that caller at that school", { skip }, async () => {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const alpha = await addClient(pool, "alpha", "+447700900001");
    const bravo = await addClient(pool, "bravo", "+447700900002");
    await addCall(pool, alpha, "+447700900111");
    // Rang from another number but left this one.
    await addCall(pool, alpha, "+447700900333", NOW, "07700 900111");
    await addCall(pool, alpha, "+447700900222");
    await addCall(pool, bravo, "+447700900111");
    assert.deepEqual(await eraseCaller(pool, alpha, "07700 900111"), { calls: 2, leads: 2, callerMemory: 1 });
    assert.deepEqual([await count(pool, "calls", alpha), await count(pool, "leads", alpha)], [1, 1]);
    assert.deepEqual([await count(pool, "calls", bravo), await count(pool, "caller_memory", bravo)], [1, 1]);
    await assert.rejects(eraseCaller(pool, alpha, "Jane"));
  });
});

test("a closed school's number is released after the grace period, and DSS's never", { skip }, async () => {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const log: string[] = [];
    const sent: Sent[] = [];
    const deps = releaseDeps(pool, log, sent);
    const due = await addClient(pool, "alpha", "+447700900001", "closed");
    const waiting = await addClient(pool, "bravo", "+447700900002", "closed", "PN2");
    const live = await addClient(pool, "charlie", "+447700900003", "active", "PN3");
    const ours = await addClient(pool, "delta", DSS, "closed", "PN4");
    await pool.query("update client_numbers set release_after = $1 where client_id <> $2", [new Date(NOW.getTime() - 1), waiting]);

    await releaseDue(deps);
    assert.deepEqual(log, ["remove phone_1", "release PN1"]);
    assert.equal(sent.length, 2);
    const row = (await pool.query("select * from client_numbers where client_id = $1", [due])).rows[0];
    assert.deepEqual([row.status, row.released_at, row.xai_webhook_secret_enc], ["released", NOW, null]);
    assert.equal(await releaseNumber(deps, due), false);
    assert.equal(await releaseNumber(deps, live), false);
    await assert.rejects(releaseNumber(deps, ours), /Driving School Solutions/);
    await assert.rejects(releaseNumber({ ...deps, dryRun: true }, waiting), /real number/);
    assert.equal(log.length, 2);
  });
});

async function withAdmin(
  fn: (world: {
    url: string;
    pool: Pool;
    sent: Sent[];
    provisioned: string[];
    cancelled: string[];
  }) => Promise<void>,
) {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const sent: Sent[] = [];
    const provisioned: string[] = [];
    const cancelled: string[] = [];
    const billing = billingConfig({
      STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "x", STRIPE_PRICE_ENTRY: "a", STRIPE_PRICE_PLAN200: "b",
      STRIPE_PRICE_PLAN300: "c", PUBLIC_BASE_URL: "https://amber.example.test",
      APPROVAL_SIGNING_SECRET: crypto.randomBytes(32).toString("hex"),
      SESSION_SECRET: crypto.randomBytes(32).toString("hex"), ADMIN_EMAIL: "admin@example.test",
    });
    const sendEmail: SendEmail = async (message) => (sent.push(message), true);
    const app = createApp({
      receptionist: {
        pool, encryptionKey: KEY, sendEmail, calls: { capBehaviour: "message_only" },
        billing: {
          pool, sendEmail, billing, now: () => NOW,
          stripe: { cancelAtPeriodEnd: async (id: string) => void cancelled.push(id) },
        },
        admin: {
          provision: (id: string) => void provisioned.push(id),
          release: { ...releaseDeps(pool, [], sent), numberType: "mobile", dryRun: true },
        },
      } as never,
    });
    const server = app.listen(0);
    try {
      await fn({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pool, sent, provisioned, cancelled });
    } finally {
      server.close();
    }
  });
}

const post = (url: string, body: Record<string, string>, cookie = "") =>
  fetch(url, { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams(body) });

async function signIn(url: string, sent: Sent[]) {
  await post(`${url}/amber/admin/login`, {});
  const token = /magic\?t=(\S+)/.exec(sent.at(-1)!.text)![1];
  const res = await post(`${url}/amber/admin/magic`, { t: token });
  return { token, status: res.status, cookie: res.headers.get("set-cookie")!.split(";")[0] };
}

test("only the emailed link to the admin address signs in, once", { skip }, async () => {
  await withAdmin(async ({ url, pool, sent }) => {
    const id = await addClient(pool, "alpha", "+447700900001");
    for (const path of ["/amber/admin", `/amber/admin/client/${id}`]) {
      assert.equal((await fetch(`${url}${path}`)).status, 401);
    }
    assert.equal((await post(`${url}/amber/admin/client/${id}/pause`, {})).status, 401);
    const schoolLink = await createMagicLink(pool, id, "onboarding", new Date(NOW.getTime() + DAY));
    assert.equal((await post(`${url}/amber/admin/magic`, { t: schoolLink })).status, 401);

    const { token, status, cookie } = await signIn(url, sent);
    assert.equal(status, 303);
    assert.equal(sent.at(-1)!.to, "admin@example.test");
    assert.equal((await post(`${url}/amber/admin/magic`, { t: token })).status, 401);
    const list = await (await fetch(`${url}/amber/admin`, { headers: { cookie } })).text();
    assert.ok(list.includes("alpha") && list.includes("STRIPE IS IN TEST MODE") && list.includes("DRY RUN"));
  });
});

test("actions need the CSRF token, are audited, follow the status rules and show no secrets", { skip }, async () => {
  await withAdmin(async ({ url, pool, sent, provisioned, cancelled }) => {
    const id = await addClient(pool, "alpha", "+447700900001");
    await addCall(pool, id, "+447700900111");
    const { cookie } = await signIn(url, sent);
    const base = `${url}/amber/admin/client/${id}`;
    const view = async () => (await fetch(base, { headers: { cookie } })).text();
    const page = await view();
    const csrf = /name="csrf" value="([^"]*)"/.exec(page)![1];
    for (const secret of ["dc-secret-key", "webhook-secret", "v1:"]) assert.ok(!page.includes(secret), secret);
    const act = async (name: string, body: Record<string, string> = {}) =>
      (await post(`${base}/${name}`, { csrf, ...body }, cookie)).text();
    const status = async () => (await pool.query("select status from clients")).rows[0].status;

    assert.equal((await post(`${base}/pause`, { csrf: "wrong" }, cookie)).status, 403);
    assert.equal(await status(), "active");
    await act("pause");
    assert.equal(await status(), "paused");
    await act("resume");
    assert.equal(await status(), "active");
    assert.match(await act("approve"), /nothing waiting/);
    assert.match(await act("test_again"), /only be repeated before/);
    assert.match(await act("erase_client", { confirm: "yes" }), /Only a closed client/);
    assert.match(await act("teardown", { confirm: "yes" }), /Only a closed or rejected/);

    assert.match(await act("facts", { facts: "{" }), /not valid/);
    assert.match(await act("facts", { facts: JSON.stringify({ areas: ["Cheam"] }) }), /Calls now use version 2/);
    assert.match((await repo.latestScript(pool, id, true))!.instructions, /Cheam/);

    await act("dualcontrol", { key: "new-key-9" });
    assert.ok(!(await view()).includes("new-key-9"));
    await act("dualcontrol", { remove: "yes" });
    assert.equal((await pool.query("select dualcontrol_form_key_enc as k from clients")).rows[0].k, null);

    assert.match(await act("cancel"), /confirm/);
    await act("cancel", { confirm: "yes" });
    assert.deepEqual([cancelled, await status()], [["sub_alpha"], "cancelling"]);

    const download = await post(`${base}/export`, { csrf, number: "07700 900111" }, cookie);
    assert.match(download.headers.get("content-disposition")!, /attachment/);
    assert.equal((await download.json() as { enquiries: unknown[] }).enquiries.length, 1);

    await pool.query("update clients set status = 'provisioning_blocked'");
    await pool.query(
      `insert into provisioning_steps (client_id, step, status) values ($1, 'create_trunk', 'done'),
       ($1, 'register_xai', 'failed')`, [id]);
    await act("retry");
    assert.deepEqual(provisioned, [id]);
    assert.equal(await status(), "provisioning");
    assert.deepEqual((await pool.query("select step from provisioning_steps")).rows, [{ step: "create_trunk" }]);

    assert.ok((await pool.query("select 1 from audit_log where actor = 'grant' and action = 'admin_pause'")).rowCount);

    await pool.query("update clients set status = 'closed'");
    await pool.query("update client_numbers set released_at = $1", [NOW]);
    await act("erase_client", { confirm: "yes" });
    const client = (await pool.query("select school_name, contact_email, stripe_subscription_id from clients")).rows[0];
    assert.deepEqual(client, { school_name: null, contact_email: "erased", stripe_subscription_id: "sub_alpha" });
    assert.deepEqual([await count(pool, "calls"), await count(pool, "script_versions")], [0, 0]);
  });
});
