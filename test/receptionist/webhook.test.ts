import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type WebSocket from "ws";
import { createApp } from "../../src/index.js";
import { insertClient, insertClientNumber, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import type { ClientStatus } from "../../src/receptionist/clients/state.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { renderClientScript } from "../../src/receptionist/script/render.js";
import { resetClientSlotsForTests } from "../../src/receptionist/calls/concurrency.js";
import { resetReceptionistLimitsForTests } from "../../src/receptionist/calls/handle-incoming.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import type pg from "pg";

const ALPHA = "+441737000111";
const BETA = "+441737000222";
const CALLER = "+447700900001";
const TEST_CALLER = "+447700900999";
const TRANSFER = "+447700900123";

test("a signed webhook uses that school's script and rejects the wrong secret, id or number", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const key = testEncryptionKey();
    const alphaSecret = "alpha-webhook-secret";
    const betaSecret = "beta-webhook-secret";
    const alphaFacts = sampleFacts({ school_name: "Alpha Driving School", assistant_name: "Amy" });
    const betaFacts = sampleFacts({
      school_name: "Beta Motors School",
      assistant_name: "Bea",
      contact_email: "bea@beta.test",
      notify_emails: ["bea@beta.test"],
    });
    const alpha = await seed(pool, key, { facts: alphaFacts, e164: ALPHA, secret: alphaSecret, status: "active" });
    await seed(pool, key, { facts: betaFacts, e164: BETA, secret: betaSecret, status: "active" });

    const sockets: FakeSocket[] = [];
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
      now: () => new Date("2026-01-06T10:00:00.000Z"),
      summarise: async () => ({ summary: "A pupil asked about lessons.", source: "fallback" }),
      hangup: async (callId) => {
        hungup.push(callId);
      },
    };
    const { base, close } = await listen(runtime);
    const seen: string[] = [];
    const original = pool.query.bind(pool);
    pool.query = ((text: string, values?: unknown[]) => {
      if (values) seen.push(...values.map(String));
      return original(text, values);
    }) as typeof pool.query;

    try {
      const legacy = await fetch(`${base}/webhooks/xai/incoming`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(legacy.status, 401);

      const unknown = await post(base, crypto.randomUUID(), "{}", alphaSecret);
      assert.equal(unknown.status, 404);
      const notUuid = await post(base, "not-a-uuid", "{}", alphaSecret);
      assert.equal(notUuid.status, 404);

      const betaId = (
        await pool.query<{ id: string }>("select id from clients where school_name = $1", ["Beta Motors School"])
      ).rows[0].id;
      const crossed = await post(base, betaId, incoming("call-beta-secret", CALLER, BETA), alphaSecret);
      assert.equal(crossed.status, 401);

      const mismatchBody = incoming("call-mismatch", CALLER, BETA);
      const mismatch = await post(base, alpha, mismatchBody, alphaSecret);
      assert.equal(mismatch.status, 400);
      const mismatchJson = (await mismatch.json()) as { error: string };
      assert.equal(mismatchJson.error, "number mismatch");

      const ignoredBody = JSON.stringify({ type: "realtime.call.ended", data: {} });
      const ignored = await post(base, alpha, ignoredBody, alphaSecret);
      assert.equal(ignored.status, 200);
      assert.deepEqual(await ignored.json(), { ignored: true });

      const before = seen.length;
      const body = incoming("call-alpha-live", CALLER, ALPHA);
      const ok = await post(base, alpha, body, alphaSecret);
      assert.equal(ok.status, 200);
      await settle();
      assert.equal(sockets.length, 1);
      sockets[0].emit("open");
      const messages = sockets[0].sent.map((raw) => JSON.parse(raw) as { type?: string; session?: { instructions?: string; voice?: string } });
      const update = messages.find((message) => message.type === "session.update");
      assert.ok(update?.session?.instructions);
      assert.match(update.session.instructions, /Alpha Driving School/);
      assert.match(update.session.instructions, /Amy/);
      assert.equal(update.session.instructions.includes("Beta Motors School"), false);
      assert.equal(update.session.voice, "eve");
      const greeting = messages.find((message) => message.type === "response.create");
      assert.match(JSON.stringify(greeting), /AI receptionist/);
      assert.equal(seen.slice(before).includes(betaId), false);

      const again = await post(base, alpha, body, alphaSecret);
      assert.equal(again.status, 200);
      await settle();
      assert.equal(sockets.length, 1);
    } finally {
      pool.query = original;
      await close();
      resetClientSlotsForTests();
      resetReceptionistLimitsForTests();
    }
  });
});

test("forged notices do not use up a school's rate limit", { skip: databaseSkip }, async () => {
  const previous = process.env.CLIENT_WEBHOOK_RATE_PER_MINUTE;
  process.env.CLIENT_WEBHOOK_RATE_PER_MINUTE = "2";
  resetReceptionistLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const id = await seed(pool, key, { facts: sampleFacts(), e164: ALPHA, secret: "right-secret", status: "active" });
      const { base, close } = await listen({ enabled: true, pool, encryptionKey: key });
      try {
        const body = JSON.stringify({ type: "realtime.call.ended", data: {} });
        for (let i = 0; i < 3; i += 1) assert.equal((await post(base, id, body, "wrong-secret")).status, 401);
        assert.equal((await post(base, id, body, "right-secret")).status, 200);
      } finally {
        await close();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.CLIENT_WEBHOOK_RATE_PER_MINUTE;
    else process.env.CLIENT_WEBHOOK_RATE_PER_MINUTE = previous;
    resetReceptionistLimitsForTests();
  }
});

test("a test caller is answered before go-live, and everyone else is hung up", { skip: databaseSkip }, async () => {
  const previousCaller = process.env.TWILIO_TEST_CALLER_NUMBER;
  const previousMax = process.env.MAX_CONCURRENT_CALLS_PER_CLIENT;
  process.env.TWILIO_TEST_CALLER_NUMBER = TEST_CALLER;
  delete process.env.MAX_CONCURRENT_CALLS_PER_CLIENT;
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const secret = "testing-webhook-secret";
      const facts = sampleFacts();
      const id = await seed(pool, key, { facts, e164: ALPHA, secret, status: "testing" });
      const sockets: FakeSocket[] = [];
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
        hangup: async (callId) => {
          hungup.push(callId);
        },
        summarise: async () => ({ summary: "Test call.", source: "fallback" }),
      };
      const { base, close } = await listen(runtime);
      try {
        const stranger = await post(base, id, incoming("call-stranger", CALLER, ALPHA), secret);
        assert.equal(stranger.status, 200);
        await settle();
        assert.deepEqual(hungup, ["call-stranger"]);
        assert.equal(sockets.length, 0);

        const allowed = await post(base, id, incoming("call-test-pupil", TEST_CALLER, ALPHA), secret);
        assert.equal(allowed.status, 200);
        await settle();
        assert.equal(sockets.length, 1);

        process.env.MAX_CONCURRENT_CALLS_PER_CLIENT = "1";
        const blocked = await post(base, id, incoming("call-second", TEST_CALLER, ALPHA), secret);
        assert.equal(blocked.status, 200);
        await settle();
        assert.equal(hungup.includes("call-second"), true);
        assert.equal(sockets.length, 1);
        sockets[0].emit("close", 1000, Buffer.from(""));
        await waitFor(async () => {
          const row = await pool.query(
            "select billable_minutes from calls where xai_call_id = $1 and ended_at is not null",
            ["call-test-pupil"],
          );
          return (row.rowCount ?? 0) > 0;
        });
        const stored = await pool.query<{ is_test: boolean; billable_minutes: number }>(
          "select is_test, billable_minutes from calls where xai_call_id = $1",
          ["call-test-pupil"],
        );
        assert.equal(stored.rows[0].is_test, true);
        assert.equal(stored.rows[0].billable_minutes, 0);
      } finally {
        await close();
        resetClientSlotsForTests();
        resetReceptionistLimitsForTests();
      }
    });
  } finally {
    restore("TWILIO_TEST_CALLER_NUMBER", previousCaller);
    restore("MAX_CONCURRENT_CALLS_PER_CLIENT", previousMax);
  }
});

test("a finished call is stored for that school, unknown prices are removed, and transfer uses the school's number", { skip: databaseSkip }, async () => {
  const previousEmail = process.env.EMAIL_WEBHOOK_URL;
  const previousKey = process.env.XAI_API_KEY;
  const previousFrom = process.env.NOTIFY_FROM_EMAIL;
  const previousMax = process.env.MAX_CONCURRENT_CALLS_PER_CLIENT;
  process.env.EMAIL_WEBHOOK_URL = "https://example.test/email";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.NOTIFY_FROM_EMAIL = "amber@example.test";
  process.env.MAX_CONCURRENT_CALLS_PER_CLIENT = "8";
  const originalFetch = globalThis.fetch;
  const httpCalls: Array<{ url: string; body: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    httpCalls.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response("{}", { status: 200 });
  };
  const realFetch = originalFetch.bind(globalThis);
  globalThis.fetch = fetchImpl;
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const secret = "active-webhook-secret";
      const facts = sampleFacts({ prices: [] });
      const id = await seed(pool, key, { facts, e164: ALPHA, secret, status: "active" });
      let current = new Date("2026-01-06T10:00:00.000Z");
      const sockets: FakeSocket[] = [];
      const runtime: ReceptionistRuntime = {
        enabled: true,
        pool,
        encryptionKey: key,
        connect: () => {
          const socket = fakeSocket();
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
        now: () => current,
        fetchImpl,
        summarise: async () => ({ summary: "The caller was quoted £99.", source: "fallback" }),
      };
      const { base, close } = await listen(runtime);
      try {
        const response = await post(base, id, incoming("call-billed", CALLER, ALPHA), secret, realFetch);
        assert.equal(response.status, 200);
        await settle();
        const socket = sockets[0];
        socket.emit("open");
        current = new Date("2026-01-06T10:01:01.000Z");
        socket.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "response.output_audio_transcript.done",
              item_id: "item-price",
              transcript: "Lessons are £99 an hour.",
            }),
          ),
        );
        socket.emit("close", 1000, Buffer.from(""));
        await waitFor(async () => {
          const row = await pool.query<{ billable_minutes: number; summary: string | null }>(
            "select billable_minutes, summary from calls where xai_call_id = $1 and ended_at is not null",
            ["call-billed"],
          );
          return (row.rowCount ?? 0) > 0 && Boolean(row.rows[0].summary);
        });
        const stored = await pool.query<{
          billable_minutes: number;
          summary: string;
          transcript: { lines?: string[] };
          client_id: string;
        }>("select billable_minutes, summary, transcript, client_id from calls where xai_call_id = $1", ["call-billed"]);
        assert.equal(stored.rows[0].billable_minutes, 2);
        assert.equal(stored.rows[0].client_id, id);
        assert.equal(JSON.stringify(stored.rows[0]).includes("£99"), false);
        const email = httpCalls.find((call) => call.url === "https://example.test/email");
        assert.ok(email);
        assert.match(email.body, /Alpha Driving School/);
        assert.equal(email.body.includes("Grant"), false);
        assert.equal(email.body.includes(secret), false);

        current = new Date("2026-01-06T11:00:00.000Z");
        const leadResponse = await post(base, id, incoming("call-lead", CALLER, ALPHA), secret, realFetch);
        assert.equal(leadResponse.status, 200);
        await settle();
        const leadSocket = sockets[1];
        leadSocket.emit("open");
        leadSocket.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              call_id: "tool-lead",
              name: "save_lead",
              arguments: JSON.stringify({
                name: "Pat Jones",
                phone: "07700 900555",
                consent_to_contact: true,
                area: "Reigate",
              }),
            }),
          ),
        );
        await settle(300);
        leadSocket.emit("close", 1000, Buffer.from(""));
        await waitFor(async () => {
          const leads = await pool.query("select emailed_at from leads where client_id = $1 and name = $2", [id, "Pat Jones"]);
          return Boolean(leads.rows[0]?.emailed_at);
        });
        const lead = await pool.query<{ emailed_at: Date | null; dualcontrol_status: string }>(
          "select emailed_at, dualcontrol_status from leads where client_id = $1 and name = $2",
          [id, "Pat Jones"],
        );
        assert.equal(lead.rows[0].dualcontrol_status, "skipped");
        assert.ok(lead.rows[0].emailed_at);
        assert.match(httpCalls.map((call) => call.body).join("\n"), /Pat Jones/);

        current = new Date("2026-01-04T12:00:00.000Z");
        const closed = await post(base, id, incoming("call-closed", CALLER, ALPHA), secret, realFetch);
        assert.equal(closed.status, 200);
        await settle();
        const closedSocket = sockets[2];
        const beforeRefer = httpCalls.filter((call) => call.url.includes("/refer")).length;
        closedSocket.emit("open");
        closedSocket.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              call_id: "tool-transfer-closed",
              name: "transfer_call",
              arguments: JSON.stringify({ phone: "+447911111111", reason: "speak to someone" }),
            }),
          ),
        );
        await settle();
        assert.equal(httpCalls.filter((call) => call.url.includes("/refer")).length, beforeRefer);

        current = new Date("2026-01-06T10:30:00.000Z");
        const openCall = await post(base, id, incoming("call-transfer", CALLER, ALPHA), secret, realFetch);
        assert.equal(openCall.status, 200);
        await settle();
        const openSocket = sockets[3];
        openSocket.emit("open");
        openSocket.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              call_id: "tool-transfer-open",
              name: "transfer_call",
              arguments: JSON.stringify({ phone: "+447911111111", reason: "speak to someone" }),
            }),
          ),
        );
        await waitFor(async () => httpCalls.some((call) => call.url.includes("/refer")));
        const refer = httpCalls.find((call) => call.url.includes("/refer"));
        assert.ok(refer);
        assert.match(refer.body, new RegExp(`tel:${TRANSFER.replace("+", "\\+")}`));
        assert.equal(refer.body.includes("+447911111111"), false);
      } finally {
        await close();
        resetClientSlotsForTests();
        resetReceptionistLimitsForTests();
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    restore("EMAIL_WEBHOOK_URL", previousEmail);
    restore("XAI_API_KEY", previousKey);
    restore("NOTIFY_FROM_EMAIL", previousFrom);
    restore("MAX_CONCURRENT_CALLS_PER_CLIENT", previousMax);
  }
});

async function seed(
  pool: pg.Pool,
  key: Buffer,
  input: { facts: ReturnType<typeof sampleFacts>; e164: string; secret: string; status: ClientStatus },
): Promise<string> {
  const facts = input.facts;
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: facts.contact_email,
    contactName: facts.contact_name,
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    transferNumber: facts.transfer_number,
    notifyEmails: facts.notify_emails,
    facts,
  });
  const order = ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const;
  const target = order.indexOf(input.status as (typeof order)[number]);
  if (target >= 0) {
    for (let index = 0; index <= target; index += 1) {
      await transitionClient(pool, { clientId: id, to: order[index], actor: "system" });
    }
  }
  await insertClientNumber(pool, { clientId: id, e164: input.e164, webhookSecret: input.secret, encryptionKey: key });
  const script = renderClientScript(facts, new Date("2026-01-06T10:00:00.000Z"));
  await insertScriptVersion(pool, {
    clientId: id,
    greeting: script.greeting,
    instructions: script.instructions,
    keyterms: script.keyterms,
    facts,
    approvedAt: new Date("2026-01-06T09:00:00.000Z"),
  });
  return id;
}

function incoming(callId: string, from: string, to: string): string {
  return JSON.stringify({
    type: "realtime.call.incoming",
    data: {
      call_id: callId,
      sip_headers: [
        { name: "From", value: `sip:${from}@example;transport=tls` },
        { name: "To", value: `sip:${to}@sip.voice.x.ai` },
      ],
    },
  });
}

async function post(
  base: string,
  clientId: string,
  body: string,
  secret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return fetchImpl(`${base}/webhooks/xai/incoming/${clientId}`, {
    method: "POST",
    headers: sign(body, secret),
    body,
  });
}

function sign(body: string, secret: string): Record<string, string> {
  const id = `msg_${crypto.randomBytes(3).toString("hex")}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac("sha256", Buffer.from(secret, "binary"))
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
    "content-type": "application/json",
  };
}

async function listen(runtime: ReceptionistRuntime): Promise<{ base: string; close: () => Promise<void> }> {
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

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

async function waitFor(pred: () => Promise<boolean>): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > 2000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

type FakeSocket = {
  readyState: number;
  sent: string[];
  send: (data: string) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => FakeSocket;
  emit: (event: string, ...args: unknown[]) => void;
  close: () => void;
};

function fakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    send(data: string) {
      socket.sent.push(data);
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return socket;
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    close() {
      socket.emit("close", 1000, Buffer.from(""));
    },
  };
  return socket;
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
