import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type pg from "pg";
import type WebSocket from "ws";
import { createApp } from "../../src/index.js";
import { insertClient, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { resetClientSlotsForTests } from "../../src/receptionist/calls/concurrency.js";
import { resetReceptionistLimitsForTests } from "../../src/receptionist/calls/handle-incoming.js";
import { renderClientScript } from "../../src/receptionist/script/render.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const NUMBER = "+441737000111";
const CALLER = "+447700900001";
const SECRET = "pool-webhook-secret";

test("a pool webhook answers the assigned school and hangs up when the number is free", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const key = testEncryptionKey();
    const facts = sampleFacts({ school_name: "Alpha Driving School", assistant_name: "Amy" });
    const clientId = await seedAssigned(pool, key, facts);
    const poolId = (await pool.query<{ id: string }>("select id from number_pool where e164 = $1", [NUMBER])).rows[0].id;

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
    try {
      const unknown = await post(base, crypto.randomUUID(), incoming("call-unknown", CALLER, NUMBER), SECRET);
      assert.equal(unknown.status, 404);
      const notUuid = await post(base, "not-a-uuid", incoming("call-bad-id", CALLER, NUMBER), SECRET);
      assert.equal(notUuid.status, 404);

      const bad = await post(base, poolId, incoming("call-bad-sig", CALLER, NUMBER), "wrong-secret");
      assert.equal(bad.status, 401);

      const body = incoming("call-pool-live", CALLER, NUMBER);
      const ok = await post(base, poolId, body, SECRET);
      assert.equal(ok.status, 200);
      await settle();
      assert.equal(sockets.length, 1);
      sockets[0].emit("open");
      const messages = sockets[0].sent.map((raw) => JSON.parse(raw) as { type?: string; session?: { instructions?: string } });
      const update = messages.find((message) => message.type === "session.update");
      assert.match(update?.session?.instructions ?? "", /Alpha Driving School/);

      const clientRoute = await fetch(`${base}/webhooks/xai/incoming/${clientId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(clientRoute.status, 401);

      await pool.query("update number_pool set state = 'held', held_until = now() + interval '1 day' where id = $1", [poolId]);
      await pool.query("update client_numbers set status = 'released', released_at = now() where pool_id = $1", [poolId]);
      const held = await post(base, poolId, incoming("call-held", CALLER, NUMBER), SECRET);
      assert.equal(held.status, 200);
      await settle();
      assert.deepEqual(hungup, ["call-held"]);
      assert.equal(sockets.length, 1);

      await pool.query("update number_pool set state = 'available', held_until = null where id = $1", [poolId]);
      const free = await post(base, poolId, incoming("call-free", CALLER, NUMBER), SECRET);
      assert.equal(free.status, 200);
      await settle();
      assert.deepEqual(hungup, ["call-held", "call-free"]);

      const missingSecret = await pool.query<{ id: string }>(
        `insert into number_pool (e164, number_type, state) values ('+441737000222', 'local', 'available') returning id`,
      );
      const noSecret = await post(base, missingSecret.rows[0].id, incoming("call-nosecret", CALLER, "+441737000222"), SECRET);
      assert.equal(noSecret.status, 404);
    } finally {
      await close();
      resetClientSlotsForTests();
      resetReceptionistLimitsForTests();
    }
  });
});

async function seedAssigned(pool: pg.Pool, key: Buffer, facts: ReturnType<typeof sampleFacts>): Promise<string> {
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: facts.contact_email,
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    facts,
  });
  for (const status of ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const) {
    await transitionClient(pool, { clientId: id, to: status, actor: "system" });
  }
  const pooled = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, xai_phone_id, xai_webhook_secret_enc, state, last_client_id)
     values ($1, 'local', 'phone-pool', $2, 'assigned', $3)
     returning id`,
    [NUMBER, encryptSecret(SECRET, key), id],
  );
  await pool.query(
    `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, xai_phone_id, xai_webhook_secret_enc, from_pool, status)
     values ($1, $2, $3, 'PN', 'BU', 'phone-pool', $4, true, 'active')`,
    [id, pooled.rows[0].id, NUMBER, encryptSecret(SECRET, key)],
  );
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

async function post(base: string, poolId: string, body: string, secret: string): Promise<Response> {
  return fetch(`${base}/webhooks/xai/pool/${poolId}`, {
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
