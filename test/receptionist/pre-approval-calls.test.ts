import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type pg from "pg";
import type WebSocket from "ws";
import { createApp } from "../../src/index.js";
import { decideApproval, requestApproval } from "../../src/receptionist/approval/flow.js";
import { resetClientSlotsForTests } from "../../src/receptionist/calls/concurrency.js";
import { resetReceptionistLimitsForTests } from "../../src/receptionist/calls/handle-incoming.js";
import { insertClient, insertClientNumber, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient, type ClientStatus } from "../../src/receptionist/clients/state.js";
import { sendDueNudges } from "../../src/receptionist/companion/nudges.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import type { ReceptionistMail, ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { renderClientScript } from "../../src/receptionist/script/render.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const ALLOWED = "+447700900999";
const TWILIO_CALLER = "+447700900998";
const STRANGER = "+447700900001";
const SECRET = "pre-approval-secret";
const NOW = new Date("2026-01-06T10:00:00.000Z");

type Socket = ReturnType<typeof fakeSocket>;
function fakeSocket() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const socket = {
    readyState: 1,
    sent: [] as string[],
    send: (data: string) => void socket.sent.push(data),
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return socket;
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    close: () => socket.emit("close", 1000, Buffer.from("")),
  };
  return socket;
}

type School = { id: string; e164: string; poolId: string; name: string };
let seq = 0;

/** A school with a number on both webhooks and scripts that nobody has approved. */
async function school(pool: pg.Pool, key: Buffer, status: ClientStatus, drafts = ["Draft one.", "Draft two."]): Promise<School> {
  seq += 1;
  const name = `School ${seq} Driving`;
  const e164 = `+4417370${String(10000 + seq)}`;
  const facts = sampleFacts({ school_name: name, contact_email: `s${seq}@school.test`, notify_emails: [`s${seq}@school.test`] });
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: facts.contact_email,
    schoolName: name,
    assistantName: facts.assistant_name,
    transferNumber: facts.transfer_number,
    notifyEmails: facts.notify_emails,
    facts,
  });
  await pool.query("update clients set status = $2 where id = $1", [id, status]);
  await insertClientNumber(pool, { clientId: id, e164, webhookSecret: SECRET, encryptionKey: key });
  const made = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, xai_webhook_secret_enc, state, last_client_id) values ($1, 'local', $2, 'assigned', $3) returning id`,
    [e164, encryptSecret(SECRET, key), id],
  );
  await pool.query("update client_numbers set pool_id = $2 where client_id = $1", [id, made.rows[0].id]);
  const script = renderClientScript(facts, NOW);
  for (const draft of drafts) {
    await insertScriptVersion(pool, {
      clientId: id,
      greeting: script.greeting,
      instructions: `${draft} For ${name}. ${script.instructions}`,
      keyterms: script.keyterms,
      facts,
    });
  }
  return { id, e164, poolId: made.rows[0].id, name };
}

type Ctx = {
  pool: pg.Pool;
  key: Buffer;
  mail: ReceptionistMail[];
  fetched: string[];
  /** Rings the school and returns the session the receptionist was given, or undefined if hung up. */
  ring: (to: School, from: string | undefined, via?: "client" | "pool") => Promise<{ socket: Socket; instructions: string; tools: string[] } | undefined>;
};

async function withCalls(fn: (ctx: Ctx) => Promise<void>, env: Record<string, string | undefined> = {}): Promise<void> {
  const values: Record<string, string | undefined> = {
    TEST_ALLOWED_NUMBERS: ALLOWED,
    TWILIO_TEST_CALLER_NUMBER: TWILIO_CALLER,
    MAX_CONCURRENT_CALLS_PER_CLIENT: "20",
    CLIENT_WEBHOOK_RATE_PER_MINUTE: "600",
    ...env,
  };
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const set = (all: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(all)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  set(values);
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const sockets: Socket[] = [];
      const mail: ReceptionistMail[] = [];
      const fetched: string[] = [];
      const hungup: string[] = [];
      const runtime: ReceptionistRuntime = {
        enabled: true,
        pool,
        encryptionKey: key,
        connect: () => {
          const socket = fakeSocket();
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
        hangup: async (callId) => void hungup.push(callId),
        now: () => NOW,
        summarise: async () => ({ summary: "A test call.", source: "fallback" }),
        sendMail: async (message) => void mail.push(message),
        fetchImpl: (async (url: any) => {
          fetched.push(String(url));
          return Response.json({ data: [] });
        }) as typeof fetch,
      };
      const app = createApp({ receptionist: runtime });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const ring: Ctx["ring"] = async (to, from, via = "client") => {
        const callId = `call-${crypto.randomBytes(4).toString("hex")}`;
        const body = JSON.stringify({
          type: "realtime.call.incoming",
          data: {
            call_id: callId,
            sip_headers: [
              { name: "From", value: from ? `sip:${from}@example;transport=tls` : "sip:anonymous@example" },
              { name: "To", value: `sip:${to.e164}@sip.voice.x.ai` },
            ],
          },
        });
        const id = `msg_${callId}`;
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = crypto.createHmac("sha256", Buffer.from(SECRET, "binary")).update(`${id}.${timestamp}.${body}`).digest("base64");
        const before = sockets.length;
        const res = await fetch(`${base}/webhooks/xai/${via === "pool" ? `pool/${to.poolId}` : `incoming/${to.id}`}`, {
          method: "POST",
          headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` },
          body,
        });
        assert.equal(res.status, 200);
        for (let i = 0; i < 100 && sockets.length === before && !hungup.includes(callId); i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (sockets.length === before) {
          assert.ok(hungup.includes(callId), "the call was neither joined nor hung up");
          return undefined;
        }
        const socket = sockets[before];
        socket.emit("open");
        const session = socket.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === "session.update").session;
        return { socket, instructions: session.instructions, tools: (session.tools ?? []).map((t: any) => t.name) };
      };
      try {
        await fn({ pool, key, mail, fetched, ring });
      } finally {
        server.close();
        resetClientSlotsForTests();
        resetReceptionistLimitsForTests();
      }
    });
  } finally {
    set(saved);
  }
}

async function waitFor(pred: () => Promise<boolean>): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > 3000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const count = async (pool: pg.Pool, table: string) => Number((await pool.query(`select count(*) from ${table}`)).rows[0].count);

test("a test caller hears the latest draft of that school on both webhooks", { skip: databaseSkip }, async () => {
  await withCalls(async (ctx) => {
    const mine = await school(ctx.pool, ctx.key, "awaiting_approval");
    const other = await school(ctx.pool, ctx.key, "awaiting_approval", ["A", "B", "Draft nine."]);
    for (const via of ["client", "pool"] as const) {
      for (const from of [ALLOWED, TWILIO_CALLER]) {
        const call = await ctx.ring(mine, from, via);
        assert.ok(call, `${via} ${from}`);
        assert.match(call.instructions, /Draft two\. For School \d+ Driving/);
        assert.equal(call.instructions.includes("Draft one."), false);
        assert.equal(call.instructions.includes(other.name), false);
      }
    }
  });
});

test("nobody else is answered, and nobody at all with neither setting", { skip: databaseSkip }, async () => {
  await withCalls(async (ctx) => {
    const mine = await school(ctx.pool, ctx.key, "awaiting_approval");
    assert.equal(await ctx.ring(mine, STRANGER), undefined);
    assert.equal(await ctx.ring(mine, undefined), undefined);
    assert.equal(await ctx.ring(mine, STRANGER, "pool"), undefined);
  });
  await withCalls(
    async (ctx) => {
      const mine = await school(ctx.pool, ctx.key, "awaiting_approval");
      assert.equal(await ctx.ring(mine, ALLOWED), undefined);
      assert.equal(await ctx.ring(mine, TWILIO_CALLER, "pool"), undefined);
    },
    { TEST_ALLOWED_NUMBERS: undefined, TWILIO_TEST_CALLER_NUMBER: undefined },
  );
});

test("drafts are not served without a script, after a lapsed trial or in any other state", { skip: databaseSkip }, async () => {
  await withCalls(async (ctx) => {
    assert.equal(await ctx.ring(await school(ctx.pool, ctx.key, "awaiting_approval", []), ALLOWED), undefined);
    const lapsed = await school(ctx.pool, ctx.key, "awaiting_approval");
    await ctx.pool.query("update clients set trial_lapsed_at = $2 where id = $1", [lapsed.id, new Date(NOW.getTime() - 1000)]);
    assert.equal(await ctx.ring(lapsed, ALLOWED), undefined);
    const states: ClientStatus[] = ["paused", "closed", "rejected", "onboarding", "details_submitted", "provisioning", "provisioning_blocked", "testing", "active", "payment_failed", "cancelling"];
    for (const status of states) {
      assert.equal(await ctx.ring(await school(ctx.pool, ctx.key, status), ALLOWED), undefined, status);
    }
    for (const status of ["paused", "closed", "rejected"] as ClientStatus[]) {
      const approved = await school(ctx.pool, ctx.key, status);
      await ctx.pool.query("update script_versions set approved_at = now() where client_id = $1", [approved.id]);
      assert.equal(await ctx.ring(approved, ALLOWED), undefined, `${status} with an approved script`);
    }
    // Approved once, then sent back: not a pre-approval call.
    const before = await school(ctx.pool, ctx.key, "awaiting_approval");
    await ctx.pool.query("update clients set approved_at = now() where id = $1", [before.id]);
    assert.equal(await ctx.ring(before, ALLOWED), undefined);
  });
});

test("a live school keeps its approved script, even for a test caller", { skip: databaseSkip }, async () => {
  await withCalls(async (ctx) => {
    const live = await school(ctx.pool, ctx.key, "active", ["Approved words.", "Newer draft."]);
    await ctx.pool.query("update script_versions set approved_at = now() where client_id = $1 and version = 1", [live.id]);
    const call = await ctx.ring(live, ALLOWED);
    assert.ok(call);
    assert.match(call.instructions, /Approved words\./);
    assert.ok(call.tools.includes("transfer_call"));
  });
});

test("a draft call is a free, private test that cannot transfer, and approves nothing", { skip: databaseSkip }, async () => {
  await withCalls(async (ctx) => {
    const mine = await school(ctx.pool, ctx.key, "awaiting_approval");
    await ctx.pool.query(
      `update clients set live_view_enabled = true, takeover_enabled = true, dualcontrol_linked = true,
              callback_nudges_enabled_at = $2, push_notifications_enabled = true where id = $1`,
      [mine.id, new Date(NOW.getTime() - 86_400_000)],
    );
    await ctx.pool.query("insert into client_push_tokens (client_id, expo_push_token, platform) values ($1, 'ExponentPushToken[t]', 'android')", [mine.id]);
    const records = async () =>
      JSON.stringify([
        (await ctx.pool.query("select status, approved_at, trial_started_at, trial_ends_at, subscription_status from clients where id = $1", [mine.id])).rows,
        (await ctx.pool.query("select approved_at from script_versions where client_id = $1", [mine.id])).rows,
        (await ctx.pool.query("select * from approvals")).rows,
        (await ctx.pool.query("select * from client_numbers order by e164")).rows,
        (await ctx.pool.query("select * from number_pool order by e164")).rows,
      ]);
    const before = await records();

    const call = await ctx.ring(mine, ALLOWED);
    assert.ok(call);
    assert.equal(call.tools.includes("transfer_call"), false);
    assert.ok(call.tools.includes("leave_message"));
    const tool = (name: string, args: unknown, id: string) =>
      call.socket.emit("message", JSON.stringify({ type: "response.function_call_arguments.done", name, call_id: id, arguments: JSON.stringify(args) }));
    tool("transfer_call", { reason: "wants the office" }, "t1");
    await waitFor(async () => call.socket.sent.some((raw) => raw.includes("function_call_output") && raw.includes("take a message")));
    tool("leave_message", { name: "Pat", phone: "07700900123", message: "Ring me", consent_to_contact: true }, "t2");
    await waitFor(async () => (await count(ctx.pool, "leads")) === 1);
    call.socket.emit("close", 1000, Buffer.from(""));
    await waitFor(async () => (await ctx.pool.query("select 1 from calls where ended_at is not null")).rows.length > 0);

    const stored = (await ctx.pool.query("select is_test, billable_minutes, transcript from calls")).rows;
    assert.deepEqual([stored[0].is_test, stored[0].billable_minutes], [true, 0]);
    assert.ok(stored[0].transcript);
    assert.equal((await ctx.pool.query("select is_test from leads")).rows[0].is_test, true);
    await sendDueNudges(ctx.pool, new Date(NOW.getTime() + 3 * 60 * 60 * 1000), (async (url: any) => {
      ctx.fetched.push(String(url));
      return Response.json({ data: [] });
    }) as typeof fetch);
    assert.equal(await count(ctx.pool, "usage_periods"), 0);
    assert.equal(await count(ctx.pool, "live_calls"), 0);
    assert.deepEqual(ctx.mail, []);
    assert.deepEqual(ctx.fetched, [], "no push, DualControl or transfer request");
    assert.equal(await records(), before);
  });
});

test("after Grant approves, a normal caller hears the approved script and is billed", { skip: databaseSkip }, async () => {
  await withCalls(async (ctx) => {
    const mine = await school(ctx.pool, ctx.key, "testing");
    const { token } = await requestApproval(ctx.pool, mine.id, NOW);
    assert.ok(await ctx.ring(mine, ALLOWED));
    const decided = await decideApproval(ctx.pool, { token, decision: "approved", note: "", key: ctx.key, now: NOW });
    assert.equal(decided.ok, true);
    const call = await ctx.ring(mine, STRANGER, "pool");
    assert.ok(call);
    assert.match(call.instructions, /Draft two\./);
    assert.ok(call.tools.includes("transfer_call"));
    call.socket.emit("close", 1000, Buffer.from(""));
    await waitFor(async () => (await ctx.pool.query("select 1 from calls where ended_at is not null and not is_test")).rows.length > 0);
  });
});
