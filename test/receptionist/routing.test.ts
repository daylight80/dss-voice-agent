/**
 * Per-client webhook and call, against a real Postgres. xAI and the socket are
 * fakes, so nothing leaves the machine.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { Webhook } from "svix";
import type WebSocket from "ws";
import { createApp } from "../../src/index.js";
import { saveScriptVersion } from "../../src/receptionist/clients/repo.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { openPeriod } from "../../src/receptionist/calls/usage.js";
import type { CapBehaviour } from "../../src/receptionist/config.js";
import { renderScript } from "../../src/receptionist/script/render.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const key = crypto.randomBytes(32);
const newSecret = () => `whsec_${crypto.randomBytes(24).toString("base64")}`;
const CALLER = "+447700900111";
const TESTER = "+447700900999";
const openAllWeek = Object.fromEntries(
  ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((d) => [d, { open: "00:00", close: "23:59" }]),
);

type Seeded = { id: string; number: string; secret: string; school: string };

async function seed(pool: Pool, school: string, number: string, status = "active", approved = true): Promise<Seeded> {
  const facts = { areas: [`${school} town`], hours: openAllWeek };
  const client = await pool.query(
    `insert into clients (status, plan, school_name, assistant_name, contact_email, transfer_number, facts)
     values ($1, 'entry', $2, 'Sam', 'test@example.test', '+447700900222', $3) returning id`,
    [status, school, JSON.stringify(facts)],
  );
  const id: string = client.rows[0].id;
  const secret = newSecret();
  await pool.query(
    `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status, xai_webhook_secret_enc)
     values ($1, $2, 'fake', 'fake', 'registered', $3)`,
    [id, number, encryptSecret(secret, key)],
  );
  await saveScriptVersion(pool, id, renderScript({ schoolName: school, assistantName: "Sam", facts }));
  if (approved) await pool.query("update script_versions set approved_at = now() where client_id = $1", [id]);
  await openPeriod(pool, id, "entry", new Date(Date.now() - 86_400_000), new Date(Date.now() + 86_400_000));
  return { id, number, secret, school };
}

function fakeSocket() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    readyState: 1,
    sent: [] as Array<Record<string, any>>,
    send(data: string) {
      this.sent.push(JSON.parse(data));
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    close() {
      this.emit("close", 1000, Buffer.from(""));
    },
  };
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > 3000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withService(
  fn: (service: {
    pool: Pool;
    sockets: Array<ReturnType<typeof fakeSocket>>;
    hangups: string[];
    refers: string[];
    emails: Array<{ to: string; subject: string; text: string }>;
    post: (to: Seeded, options?: Partial<{ url: string; secret: string; from: string; number: string; callId: string; type: string }>) => Promise<number>;
  }) => Promise<void>,
  maxCallSeconds = 900,
  capBehaviour: CapBehaviour = "message_only",
  referStatus = 200,
): Promise<void> {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const sockets: Array<ReturnType<typeof fakeSocket>> = [];
    const hangups: string[] = [];
    const refers: string[] = [];
    const emails: Array<{ to: string; subject: string; text: string }> = [];
    const server = createApp({
      receptionist: {
        pool,
        encryptionKey: key,
        calls: { testNumbers: new Set([TESTER]), maxConcurrentCalls: 2, maxCallSeconds, capBehaviour },
        sendEmail: async (message) => (emails.push(message), true),
        xai: {
          hangup: async (callId) => void hangups.push(callId),
          refer: async (_callId, uri) => (refers.push(uri), referStatus),
        },
        connect: () => {
          const socket = fakeSocket();
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
      },
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
      await fn({
        pool,
        sockets,
        hangups,
        refers,
        emails,
        post: async (to, options = {}) => {
          const body = JSON.stringify({
            type: options.type ?? "realtime.call.incoming",
            data: {
              call_id: options.callId ?? crypto.randomUUID(),
              sip_headers: [
                { name: "From", value: `<sip:${options.from ?? CALLER}@pstn.twilio.com>` },
                { name: "To", value: `<sip:${options.number ?? to.number}@sip.voice.x.ai>` },
              ],
            },
          });
          const id = `msg_${crypto.randomUUID()}`;
          const at = new Date();
          const res = await fetch(`http://127.0.0.1:${port}/webhooks/xai/incoming/${options.url ?? to.id}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "webhook-id": id,
              "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
              "webhook-signature": new Webhook(options.secret ?? to.secret).sign(id, at, body),
            },
            body,
          });
          return res.status;
        },
      });
      // Let call endings finish writing before the schema is dropped.
      for (const socket of sockets) socket.close();
      await until(async () => (await pool.query("select 1 from calls where ended_at is null")).rowCount === 0);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}

const instructionsOf = (socket: ReturnType<typeof fakeSocket>): string => socket.sent[0].session.instructions;

test("each number gets its own script, and wrong callers of the webhook are refused", { skip }, async () => {
  await withService(async ({ pool, sockets, hangups, post }) => {
    const a = await seed(pool, "Alpha School", "+447700900001");
    const b = await seed(pool, "Bravo School", "+447700900002");

    assert.equal(await post(a, { callId: "one" }), 200);
    await until(() => sockets.length === 1);
    sockets[0].emit("open");
    assert.match(instructionsOf(sockets[0]), /Alpha School/);
    assert.equal(instructionsOf(sockets[0]).includes("Bravo"), false);
    assert.match(sockets[0].sent[1].response.instructions, /Thank you for calling Alpha School\. I'm Sam, the AI receptionist/);

    assert.equal(await post(a, { callId: "one" }), 200); // delivered twice
    assert.equal(sockets.length, 1);

    assert.equal(await post(a, { secret: newSecret() }), 401);
    assert.equal(await post(b, { secret: a.secret }), 401);
    assert.equal(await post(a, { url: crypto.randomUUID() }), 404);
    assert.equal(await post(a, { url: "not-a-client" }), 404);
    assert.equal(await post(a, { number: b.number }), 400);
    assert.equal(await post(a, { type: "something.else" }), 200);
    assert.equal(sockets.length, 1);
    assert.deepEqual(hangups, []);
  });
});

test("a client that is not live answers the test caller only, and the call is marked as a test", { skip }, async () => {
  await withService(async ({ pool, sockets, hangups, post }) => {
    const testing = await seed(pool, "Charlie School", "+447700900003", "testing", false);
    const paused = await seed(pool, "Delta School", "+447700900004", "paused");
    const unapproved = await seed(pool, "Echo School", "+447700900005", "active", false);

    await post(testing, { callId: "public" });
    await post(paused, { callId: "paused", from: TESTER });
    await post(unapproved, { callId: "no-script" });
    await until(() => hangups.length === 3);
    assert.equal(sockets.length, 0);

    await post(testing, { callId: "tester", from: TESTER });
    await until(() => sockets.length === 1);
    const row = await pool.query("select is_test from calls where xai_call_id = 'tester'");
    assert.equal(row.rows[0].is_test, true);
  });
});

test("only two calls at once for a client, and the place is freed when one ends", { skip }, async () => {
  await withService(async ({ pool, sockets, hangups, post }) => {
    const a = await seed(pool, "Foxtrot School", "+447700900006");
    await post(a, { callId: "c1" });
    await post(a, { callId: "c2" });
    await post(a, { callId: "c3" });
    await until(() => hangups.length === 1 && sockets.length === 2);
    assert.deepEqual(hangups, ["c3"]);
    sockets[0].close();
    await post(a, { callId: "c4" });
    await until(() => sockets.length === 3);
  });
});

test("a call saves its enquiry, transfers only to the client's number and is written up", { skip }, async () => {
  await withService(async ({ pool, sockets, refers, post }) => {
    const a = await seed(pool, "Golf School", "+447700900007");
    const b = await seed(pool, "Hotel School", "+447700900008");
    await post(a, { callId: "full" });
    await until(() => sockets.length === 1);
    const socket = sockets[0];
    socket.emit("open");
    const tool = (name: string, args: object) =>
      socket.emit("message", Buffer.from(JSON.stringify({
        type: "response.function_call_arguments.done", call_id: name, name, arguments: JSON.stringify(args),
      })));
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "response.output_audio_transcript.done", item_id: "a1", transcript: "Good morning.",
    })));
    tool("book_callback", { name: "Jane Smith", consent_to_contact: true, preferred_time: "Monday" });
    tool("transfer_call", { target_uri: "tel:+449001234567", number: "+449001234567" });
    await until(() => socket.sent.filter((m) => m.type === "conversation.item.create").length === 2);
    assert.deepEqual(refers, ["tel:+447700900222"]);
    await until(async () => (await pool.query("select 1 from leads where emailed_at is not null")).rowCount === 1);
    socket.close();
    await until(async () => (await pool.query("select 1 from caller_memory")).rowCount === 1);

    const call = (await pool.query("select * from calls where xai_call_id = 'full'")).rows[0];
    assert.equal(call.client_id, a.id);
    assert.equal(call.outcome, "Callback booked; Transferred");
    assert.deepEqual(call.transcript, ["Sam: Good morning."]);
    const lead = (await pool.query("select * from leads")).rows[0];
    assert.deepEqual(
      [lead.client_id, lead.call_id, lead.type, lead.name, lead.phone, lead.details.consent_to_contact],
      [a.id, call.id, "callback", "Jane Smith", CALLER, true],
    );

    // The same person ringing another school is a stranger there.
    await post(b, { callId: "other-school" });
    await until(() => sockets.length === 2);
    sockets[1].emit("open");
    assert.equal(instructionsOf(sockets[1]).includes("Jane"), false);

    await post(a, { callId: "again" });
    await until(() => sockets.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 200));
    sockets[2].emit("open");
    assert.match(instructionsOf(sockets[2]), /Jane Smith/);
  });
});

test("a call is hung up at the longest allowed length", { skip }, async () => {
  await withService(async ({ pool, sockets, hangups, post }) => {
    const a = await seed(pool, "India School", "+447700900009");
    await post(a, { callId: "long" });
    await until(() => hangups.length === 1 && sockets.length === 1);
    assert.deepEqual(hangups, ["long"]);
  }, 1);
});

const useUpMinutes = (pool: Pool, clientId: string) =>
  pool.query("update usage_periods set used_minutes = allowance_minutes where client_id = $1", [clientId]);

const say = (socket: ReturnType<typeof fakeSocket>, event: object) =>
  socket.emit("message", Buffer.from(JSON.stringify(event)));

test("past the cap, a message-only call takes a message and nothing else", { skip }, async () => {
  await withService(async ({ pool, sockets, refers, emails, post }) => {
    const a = await seed(pool, "Juliet School", "+447700900010");
    await useUpMinutes(pool, a.id);
    await post(a, { callId: "capped" });
    await until(() => sockets.length === 1);
    const socket = sockets[0];
    socket.emit("open");
    assert.equal(instructionsOf(socket).includes("Juliet School town"), false);
    assert.deepEqual(socket.sent[0].session.tools.map((t: { name: string }) => t.name), ["leave_message"]);
    const greeting = socket.sent[1].response.instructions;
    assert.match(greeting, /the AI receptionist\. Just so you know, calls are recorded/);
    assert.match(greeting, /I cannot take full enquiries just now/);

    say(socket, { type: "response.function_call_arguments.done", call_id: "t", name: "transfer_call", arguments: "{}" });
    await until(() => socket.sent.some((m) => m.type === "conversation.item.create"));
    assert.deepEqual(refers, []);
    socket.close();
    await until(() => emails.length === 1);
    const call = (await pool.query("select outcome from calls")).rows[0];
    assert.match(call.outcome, /^At the minute cap;/);
    assert.equal(emails[0].subject, "Your AI receptionist minutes are used up");
  });
});

test("past the cap with transfer set, the call is put through after the opening line", { skip }, async () => {
  await withService(async ({ pool, sockets, refers, post }) => {
    const a = await seed(pool, "Kilo School", "+447700900011");
    await useUpMinutes(pool, a.id);
    await post(a, { callId: "capped-transfer" });
    await until(() => sockets.length === 1);
    sockets[0].emit("open");
    assert.match(sockets[0].sent[1].response.instructions, /I am putting you through now/);
    say(sockets[0], { type: "response.done" });
    say(sockets[0], { type: "response.done" });
    await until(() => refers.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(refers, ["tel:+447700900222"]);
  }, 900, "transfer");
});

test("a refused transfer at the cap falls back to taking a message", { skip }, async () => {
  await withService(async ({ pool, sockets, post }) => {
    const a = await seed(pool, "Lima School", "+447700900012");
    await useUpMinutes(pool, a.id);
    await post(a, { callId: "capped-refused" });
    await until(() => sockets.length === 1);
    sockets[0].emit("open");
    say(sockets[0], { type: "response.done" });
    await until(() => sockets[0].sent.length === 4);
    assert.match(sockets[0].sent[2].session.instructions, /You can only take a message/);
    assert.equal(sockets[0].sent[2].session.tools[0].name, "leave_message");
    assert.equal(sockets[0].sent[3].type, "response.create");
  }, 900, "transfer", 502);
});

test("past the cap with hang up set, one line is said with no tools", { skip }, async () => {
  await withService(async ({ pool, sockets, post }) => {
    const a = await seed(pool, "Mike School", "+447700900013");
    await useUpMinutes(pool, a.id);
    await post(a, { callId: "capped-bye" });
    await until(() => sockets.length === 1);
    sockets[0].emit("open");
    assert.deepEqual(sockets[0].sent[0].session.tools, []);
    assert.match(sockets[0].sent[1].response.instructions, /I cannot take your call just now/);
  }, 900, "voicemail_hangup");
});

test("one school's webhook takes only so many calls a minute", { skip }, async () => {
  await withService(async ({ pool, post }) => {
    const paused = await seed(pool, "Busy School", "+447700900020", "paused");
    const other = await seed(pool, "Quiet School", "+447700900021", "paused");
    const statuses = [];
    for (let i = 0; i < 31; i++) statuses.push(await post(paused, { callId: `burst-${i}` }));
    assert.deepEqual([statuses[29], statuses[30], await post(other, { callId: "own" })], [200, 429, 200]);
  });
});
