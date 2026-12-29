import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { joinClientCall } from "../../src/receptionist/calls/session.js";
import { getClient, insertClient, type ApprovedScript } from "../../src/receptionist/clients/repo.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import {
  registerLiveControls,
  startLiveCall,
  publishLiveTurns,
  unregisterLiveControls,
} from "../../src/receptionist/companion/live.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

// Tuesday 10:00 London in winter: inside the sample opening hours.
const OPEN = new Date("2026-01-06T10:00:00.000Z");
// Saturday: the sample facts close on Saturdays.
const CLOSED = new Date("2026-01-10T10:00:00.000Z");

test("live view and take-over are off by default, and a call from such a school writes nothing", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await seedSchool(pool);
    const flags = await pool.query<{ live_view_enabled: boolean; takeover_enabled: boolean }>(
      "select live_view_enabled, takeover_enabled from clients where id = $1",
      [id],
    );
    assert.deepEqual(flags.rows[0], { live_view_enabled: false, takeover_enabled: false });

    const { socket } = await startCall(pool, id, "call-off");
    socket.emit("message", callerEvent("item-1", "Hello, I want lessons."));
    await settle();
    const rows = await pool.query("select 1 from live_calls");
    assert.equal(rows.rows.length, 0);
    socket.emit("close", 1000, Buffer.from(""));
    await settle(60);
  });
});

test("a live call shows the caller at once, each turn with prices redacted, and is gone when the call ends", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await seedSchool(pool);
    await pool.query("update clients set live_view_enabled = true where id = $1", [id]);
    const { socket } = await startCall(pool, id, "call-live");

    const started = await pool.query<{ caller_number: string; turns: unknown[] }>(
      "select caller_number, turns from live_calls where call_sid = 'call-live'",
    );
    assert.equal(started.rows[0].caller_number, "+447700900001");
    assert.deepEqual(started.rows[0].turns, []);

    socket.emit("message", callerEvent("item-1", "How much are lessons?"));
    socket.emit("message", amberEvent("item-2", "They cost £45 an hour."));
    await settle();
    const live = await pool.query<{ turns: Array<{ speaker: string; text: string }> }>(
      "select turns from live_calls where call_sid = 'call-live'",
    );
    assert.deepEqual(live.rows[0].turns, [
      { speaker: "caller", text: "How much are lessons?" },
      { speaker: "receptionist", text: "They cost [price removed] an hour." },
    ]);

    socket.emit("close", 1000, Buffer.from(""));
    await settle(80);
    const after = await pool.query("select 1 from live_calls");
    assert.equal(after.rows.length, 0);

    const saved = await pool.query<{ transcript_turns: unknown }>(
      "select transcript_turns from call_transcripts where call_sid = 'call-live'",
    );
    assert.deepEqual(saved.rows[0].transcript_turns, live.rows[0].turns);
  });
});

test("a call taken over from the app is marked on the saved call", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await seedSchool(pool);
    await pool.query("update clients set live_view_enabled = true where id = $1", [id]);
    const { socket } = await startCall(pool, id, "call-taken");
    await pool.query("update live_calls set take_state = 'done', taken_over_at = $1 where call_sid = 'call-taken'", [OPEN]);
    socket.emit("message", callerEvent("item-1", "Put me through please."));
    socket.emit("close", 1000, Buffer.from(""));
    await settle(80);
    const saved = await pool.query<{ taken_over_at: Date | null }>(
      "select taken_over_at from call_transcripts where call_sid = 'call-taken'",
    );
    assert.equal(new Date(saved.rows[0].taken_over_at as Date).toISOString(), OPEN.toISOString());
  });
});

test("a failure in live view never affects the call or its saved transcript", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await seedSchool(pool);
    await pool.query("update clients set live_view_enabled = true where id = $1", [id]);
    const { socket } = await startCall(pool, id, "call-broken");
    // Every live write now fails.
    await pool.query("drop table live_calls");
    socket.emit("message", callerEvent("item-1", "Can I book a lesson?"));
    socket.emit("message", amberEvent("item-2", "Of course, may I take your name?"));
    socket.emit("close", 1000, Buffer.from(""));
    await settle(100);
    const saved = await pool.query<{ transcript_turns: Array<{ text: string }> }>(
      "select transcript_turns from call_transcripts where call_sid = 'call-broken'",
    );
    assert.equal(saved.rows.length, 1);
    assert.equal(saved.rows[0].transcript_turns.length, 2);
  });
});

test("a school sees only its own live calls, and only recent ones", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    const beta = await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    await startLiveCall(pool, { clientId: alpha, callSid: "live-alpha", callerNumber: "+447700900001", startedAt: OPEN });
    await startLiveCall(pool, { clientId: beta, callSid: "live-beta", callerNumber: "+447700900002", startedAt: OPEN });
    await publishLiveTurns(pool, {
      clientId: alpha,
      callSid: "live-alpha",
      turns: [
        { speaker: "caller", text: "One" },
        { speaker: "receptionist", text: "Two" },
        { speaker: "caller", text: "Three" },
      ],
      now: OPEN,
    });
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const list = (await (await get(base, "/api/amber/live", token)).json()) as { calls: Array<{ call_sid: string; turn_count: number }> };
      assert.deepEqual(list.calls.map((call) => call.call_sid), ["live-alpha"]);
      assert.equal(list.calls[0].turn_count, 3);

      const detail = (await (await get(base, "/api/amber/live/live-alpha?since=1", token)).json()) as {
        turn_count: number;
        turns: Array<{ text: string }>;
      };
      assert.equal(detail.turn_count, 3);
      assert.deepEqual(detail.turns.map((turn) => turn.text), ["Two", "Three"]);

      assert.equal((await get(base, "/api/amber/live/live-beta", token)).status, 404);
      assert.equal((await get(base, "/api/amber/live", "not-a-token")).status, 401);

      // 31 minutes without a turn: treated as over.
      await pool.query("update live_calls set updated_at = $1 where call_sid = 'live-alpha'", [
        new Date(OPEN.getTime() - 31 * 60_000),
      ]);
      const stale = (await (await get(base, "/api/amber/live", token)).json()) as { calls: unknown[] };
      assert.equal(stale.calls.length, 0);
    } finally {
      await close();
    }
  });
});

test("take this call sends the live call to the saved number only, once, and records it", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    await pool.query("update clients set live_view_enabled = true, takeover_enabled = true where id = $1", [alpha]);
    await startLiveCall(pool, { clientId: alpha, callSid: "live-take", callerNumber: "+447700900001", startedAt: OPEN });
    const said: string[] = [];
    registerLiveControls("live-take", { say: (text) => said.push(text) });
    const refers: Array<{ url: string; body: unknown }> = [];
    const { base, close } = await listen(pool, {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        refers.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    try {
      process.env.XAI_API_KEY = "test-key";
      const token = await signIn(pool, base, "sam@alpha.test");
      const before = (await (await get(base, "/api/amber/live/live-take", token)).json()) as { can_take: boolean };
      assert.equal(before.can_take, true);

      // The body is ignored: the target is always the saved number.
      const taken = await post(base, "/api/amber/live/live-take/take", { target_uri: "tel:+447700900999" }, token);
      assert.equal(taken.status, 200);
      assert.equal(refers.length, 1);
      assert.match(refers[0].url, /\/realtime\/calls\/live-take\/refer$/);
      assert.deepEqual(refers[0].body, { target_uri: "tel:+447700900123" });
      assert.equal(said.length, 1);
      assert.match(said[0], /connecting them to the school/);

      const second = await post(base, "/api/amber/live/live-take/take", {}, token);
      assert.equal(second.status, 409);
      assert.equal(refers.length, 1);

      const row = await pool.query<{ take_state: string; taken_over_at: Date | null }>(
        "select take_state, taken_over_at from live_calls where call_sid = 'live-take'",
      );
      assert.equal(row.rows[0].take_state, "done");
      assert.ok(row.rows[0].taken_over_at);
      const audit = await pool.query<{ actor: string; meta: { call_sid: string } }>(
        "select actor, meta from audit_log where action = 'takeover'",
      );
      assert.equal(audit.rows.length, 1);
      assert.equal(audit.rows[0].meta.call_sid, "live-take");
    } finally {
      unregisterLiveControls("live-take");
      await close();
    }
  });
});

test("take this call is refused when it is switched off, there is no number, the office is closed, or the call is another school's", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    const beta = await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    await startLiveCall(pool, { clientId: alpha, callSid: "live-a", startedAt: OPEN });
    await startLiveCall(pool, { clientId: beta, callSid: "live-b", startedAt: OPEN });
    registerLiveControls("live-a", { say: () => {} });
    registerLiveControls("live-b", { say: () => {} });
    let refers = 0;
    let now = OPEN;
    const { base, close } = await listen(pool, {
      now: () => now,
      fetchImpl: (async () => {
        refers += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    try {
      const token = await signIn(pool, base, "sam@alpha.test");

      const off = await post(base, "/api/amber/live/live-a/take", {}, token);
      assert.equal(off.status, 409);
      assert.match(((await off.json()) as { error: string }).error, /switched off/);

      await pool.query("update clients set takeover_enabled = true where id = $1", [alpha]);
      await pool.query("update clients set transfer_number = null where id = $1", [alpha]);
      const none = await post(base, "/api/amber/live/live-a/take", {}, token);
      assert.equal(none.status, 409);
      assert.match(((await none.json()) as { error: string }).error, /transfer number/);
      await pool.query("update clients set transfer_number = '+447700900123' where id = $1", [alpha]);

      now = CLOSED;
      // Keep the row fresh, so only the office hours can refuse this.
      await pool.query("update live_calls set updated_at = $1", [CLOSED]);
      const closed = await post(base, "/api/amber/live/live-a/take", {}, token);
      assert.equal(closed.status, 409);
      assert.match(((await closed.json()) as { error: string }).error, /office is closed/);
      now = OPEN;

      const other = await post(base, "/api/amber/live/live-b/take", {}, token);
      assert.equal(other.status, 404);
      assert.equal(refers, 0);
      const state = await pool.query<{ take_state: string }>("select take_state from live_calls order by call_sid");
      assert.deepEqual(state.rows.map((row) => row.take_state), ["none", "none"]);
    } finally {
      unregisterLiveControls("live-a");
      unregisterLiveControls("live-b");
      await close();
    }
  });
});

test("a failed take-over tells the caller, leaves the receptionist on the call, and can be tried again", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    await pool.query("update clients set takeover_enabled = true where id = $1", [alpha]);
    await startLiveCall(pool, { clientId: alpha, callSid: "live-fail", startedAt: OPEN });
    const said: string[] = [];
    registerLiveControls("live-fail", { say: (text) => said.push(text) });
    let status = 500;
    const { base, close } = await listen(pool, {
      fetchImpl: (async () => new Response("{}", { status })) as typeof fetch,
    });
    try {
      process.env.XAI_API_KEY = "test-key";
      const token = await signIn(pool, base, "sam@alpha.test");
      const failed = await post(base, "/api/amber/live/live-fail/take", {}, token);
      assert.equal(failed.status, 502);
      assert.equal(said.length, 2);
      assert.match(said[1], /did not go through/);
      const row = await pool.query<{ take_state: string; taken_over_at: Date | null }>(
        "select take_state, taken_over_at from live_calls where call_sid = 'live-fail'",
      );
      assert.equal(row.rows[0].take_state, "failed");
      assert.equal(row.rows[0].taken_over_at, null);

      status = 200;
      const retry = await post(base, "/api/amber/live/live-fail/take", {}, token);
      assert.equal(retry.status, 200);
    } finally {
      unregisterLiveControls("live-fail");
      await close();
    }
  });
});

test("take this call fails closed when this server has no handle on the call", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    await pool.query("update clients set takeover_enabled = true where id = $1", [alpha]);
    await startLiveCall(pool, { clientId: alpha, callSid: "live-lost", startedAt: OPEN });
    let refers = 0;
    const { base, close } = await listen(pool, {
      fetchImpl: (async () => {
        refers += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const result = await post(base, "/api/amber/live/live-lost/take", {}, token);
      assert.equal(result.status, 409);
      assert.equal(refers, 0);
    } finally {
      await close();
    }
  });
});

test("the live switches are saved from settings and returned with the profile", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const bad = await patch(base, "/api/amber/settings", { live_view_enabled: "yes" }, token);
      assert.equal(bad.status, 400);
      const ok = await patch(base, "/api/amber/settings", { live_view_enabled: true, takeover_enabled: true }, token);
      assert.equal(ok.status, 200);
      const profile = (await ok.json()) as { live_calls: { live_view_enabled: boolean; takeover_enabled: boolean } };
      assert.deepEqual(profile.live_calls, { live_view_enabled: true, takeover_enabled: true });
    } finally {
      await close();
    }
  });
});

// ---- helpers

type FakeSocket = {
  readyState: number;
  sent: string[];
  send: (data: string) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  emit: (event: string, ...args: unknown[]) => void;
};

function fakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    send(data) {
      socket.sent.push(data);
    },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
  return socket;
}

function callerEvent(itemId: string, text: string): Buffer {
  return Buffer.from(
    JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript: text }),
  );
}

function amberEvent(itemId: string, text: string): Buffer {
  return Buffer.from(
    JSON.stringify({ type: "response.output_audio_transcript.done", item_id: itemId, transcript: text }),
  );
}

async function settle(ms = 30): Promise<void> {
  // shortcut: a fixed wait, scaled for slow databases. Poll for the row if this still flakes.
  await new Promise((resolve) => setTimeout(resolve, ms * 10));
}

async function startCall(pool: pg.Pool, clientId: string, callId: string) {
  const client = await getClient(pool, clientId);
  assert.ok(client);
  const facts = sampleFacts();
  const script: ApprovedScript = {
    version: 1,
    greeting: "Hello",
    instructions: "You are a receptionist.",
    keyterms: [],
    facts,
  };
  const socket = fakeSocket();
  const joined = joinClientCall(
    { callId, from: "sip:+447700900001@example.test", to: "sip:+441737000111@sip.voice.x.ai" },
    {
      pool,
      client,
      facts,
      script,
      toE164: "+441737000111",
      isTest: true,
      now: () => OPEN,
      connect: (() => socket) as unknown as NonNullable<Parameters<typeof joinClientCall>[1]["connect"]>,
      summarise: async () => ({ summary: "A short call.", source: "fallback" }),
    },
  );
  assert.equal(joined, true);
  socket.emit("open");
  await settle();
  return { socket };
}

async function seedSchool(pool: pg.Pool, input?: { email?: string; school?: string }): Promise<string> {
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
  const client = await pool.query<{ id: string }>("select id from clients where contact_email = $1", [email]);
  const issued = await issueCompanionLink(pool, client.rows[0].id, OPEN);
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
    now: extra?.now ?? (() => OPEN),
    fetchImpl: extra?.fetchImpl,
    liveAnnounceDelayMs: 0,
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

async function post(base: string, path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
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
