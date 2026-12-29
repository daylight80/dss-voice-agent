import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import type WebSocket from "ws";
import { joinCall, callsInProgress, type ClientCallProfile } from "../src/call-session.js";
import { hangupWithoutSession, hangupXaiCall, type Hangup } from "../src/hangup.js";

process.env.XAI_API_KEY ??= "xai-test";

class Socket extends EventEmitter {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closeCalls = 0;
  terminated = 0;
  /** What our own close() does. */
  local: "emits" | "silent" | "throws" = "emits";
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.closeCalls += 1;
    if (this.local === "throws") throw new Error("close failed");
    if (this.local === "emits") this.remoteClose();
  }
  terminate(): void {
    this.terminated += 1;
  }
  remoteClose(): void {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from("call ended"));
  }
  tool(name = "save_lead", id = "tool-1"): void {
    this.emit("message", Buffer.from(JSON.stringify({ type: "response.function_call_arguments.done", call_id: id, name, arguments: "{}" })));
  }
  responses(): number {
    return this.sent.filter((message) => message.type === "response.create").length;
  }
}

/** Fake timers, moved in small steps so promises settle in between. */
function clockFor(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async (ms: number) => {
    for (let done = 0; done <= ms; done += 500) {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
      if (done < ms) t.mock.timers.tick(500);
    }
  };
}

function quiet(t: TestContext): string[] {
  const lines: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  }
  return lines;
}

function session(callId: string, options: { hangup?: Hangup; maxCallSeconds?: number; flag?: boolean } = {}) {
  const ws = new Socket();
  const closes: Array<{ endedAt: Date; tools: Array<{ name: string; result: Record<string, unknown> }> }> = [];
  let ended = 0;
  let now = new Date("2026-12-29T16:00:00.000Z");
  const profile: ClientCallProfile = {
    speakerLabel: "Amber",
    voice: "eve",
    tools: [],
    keyterms: [],
    replace: {},
    buildInstructions: () => "instructions",
    buildGreeting: () => "hello",
    lookupMemory: async () => undefined,
    handleTool: async () => (options.flag ? { ok: true, hangup: true } : { ok: true }),
    onClose: async ({ endedAt, tools }) => void closes.push({ endedAt, tools }),
    onEnded: () => void (ended += 1),
    maxCallSeconds: options.maxCallSeconds,
    hangup: options.hangup,
  };
  joinCall({ callId }, { connect: () => ws as unknown as WebSocket, now: () => now, profile });
  ws.emit("open");
  return { ws, closes, ended: () => ended, setNow: (value: string) => void (now = new Date(value)) };
}

const recorder = () => {
  const calls: Array<{ reason?: string; attempt?: number }> = [];
  const hangup: Hangup = async (_id, info) => void calls.push({ ...info });
  return { calls, hangup };
};

test("the remote socket closing after the first request means no retry", async (t) => {
  const advance = clockFor(t);
  quiet(t);
  const { calls, hangup } = recorder();
  const call = session("h-remote", { hangup, flag: true });
  call.ws.tool();
  await advance(1000);
  call.ws.remoteClose();
  await advance(20_000);
  assert.equal(calls.length, 1);
  assert.equal(call.closes.length, 1);
  assert.equal(call.ended(), 1);
  assert.equal(call.ws.closeCalls, 0);
  // Closing while the request is still in flight.
  let attempts = 0;
  const slow = session("h-during", { flag: true, hangup: () => ((attempts += 1), new Promise<void>(() => undefined)) });
  slow.ws.tool();
  await advance(1000);
  slow.ws.remoteClose();
  await advance(20_000);
  assert.equal(attempts, 1);
  assert.equal(slow.closes.length, 1);
});

test("a socket that stays open gets one retry, then our own close, and one summary", async (t) => {
  const advance = clockFor(t);
  const logs = quiet(t);
  const { calls, hangup } = recorder();
  const call = session("h-fallback", { hangup, flag: true });
  const before = call.ws.responses();
  call.ws.tool("save_lead", "one");
  call.ws.tool("save_lead", "two");
  await advance(2500);
  assert.equal(calls.length, 1);
  await advance(1000);
  assert.deepEqual(calls.map((item) => item.attempt), [1, 2]);
  call.setNow("2026-12-29T16:00:07.000Z");
  await advance(3000);
  assert.equal(call.ws.closeCalls, 1);
  assert.equal(call.closes.length, 1);
  call.setNow("2026-12-29T16:30:00.000Z");
  call.ws.remoteClose();
  await advance(20_000);
  assert.equal(call.closes.length, 1);
  assert.equal(call.ended(), 1);
  assert.equal(call.closes[0]!.endedAt.toISOString(), "2026-12-29T16:00:07.000Z");
  assert.equal(call.closes[0]!.tools[0]!.result.call_closed, "local_fallback");
  assert.equal(calls.length, 2);
  assert.equal(call.ws.responses(), before);
  assert.ok(logs.some((line) => line.includes("local fallback")));
  // Fallback then a late remote close: still one reply timing summary.
  assert.equal(logs.filter((line) => line.includes("reply timing summary")).length, 1);
  assert.equal(callsInProgress(), 0);
});

for (const local of ["silent", "throws"] as const) {
  test(`a local close that ${local === "silent" ? "emits nothing" : "throws"} still finalises once`, async (t) => {
    const advance = clockFor(t);
    quiet(t);
    const call = session(`h-${local}`, { hangup: recorder().hangup, flag: true });
    call.ws.local = local;
    call.ws.tool();
    await advance(10_000);
    assert.equal(call.closes.length, 1);
    assert.ok(call.ws.terminated >= 1);
    call.ws.remoteClose();
    await advance(1000);
    assert.equal(call.closes.length, 1);
  });
}

test("requests that fail or never settle are retried once and finalise within the limit", async (t) => {
  const advance = clockFor(t);
  quiet(t);
  const cases: Array<[string, Hangup]> = [
    ["rejects", async () => Promise.reject(new Error("network down"))],
    ["hangs", () => new Promise<void>(() => undefined)],
  ];
  for (const [name, send] of cases) {
    let attempts = 0;
    const call = session(`h-${name}`, { flag: true, hangup: (id, info) => ((attempts += 1), send(id, info)) });
    call.ws.tool();
    await advance(19_000);
    assert.equal(attempts, 2, name);
    assert.equal(call.closes.length, 1, name);
  }
});

test("maximum call length uses the whole sequence and a later tool flag adds nothing", async (t) => {
  const advance = clockFor(t);
  quiet(t);
  for (const seconds of [900, 90]) {
    const { calls, hangup } = recorder();
    const call = session(`h-max-${seconds}`, { hangup, maxCallSeconds: seconds, flag: true });
    await advance(seconds * 1000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.reason, "max_length");
    assert.equal(call.ws.closeCalls, 0, "the socket is not closed straight away");
    call.ws.tool();
    await advance(8000);
    assert.equal(calls.length, 2);
    assert.equal(call.closes.length, 1);
  }
});

test("a caller hanging up normally sends no hang-up, and the tool flag without a function still ends", async (t) => {
  const advance = clockFor(t);
  quiet(t);
  const { calls, hangup } = recorder();
  const normal = session("h-normal", { hangup, maxCallSeconds: 90 });
  normal.ws.remoteClose();
  await advance(120_000);
  assert.equal(calls.length, 0);
  const none = session("h-none", { flag: true });
  none.ws.tool();
  await advance(8000);
  assert.equal(none.closes.length, 1);
});

test("each request is logged with a short redacted body and no key", async (t) => {
  const logs = quiet(t);
  let url = "";
  await hangupXaiCall("abc", (async (input: unknown) => {
    url = String(input);
    return new Response(null, { status: 204 });
  }) as typeof fetch, { reason: "end_call", attempt: 1 });
  assert.equal(url, "https://api.x.ai/v1/realtime/calls/abc/hangup");
  assert.ok(logs.some((line) => /\[call abc\] hangup reason=end_call attempt=1 status=204 ms=\d+ body=\(empty\)/.test(line)));
  const body = `sam@example.com\n+44 7700 900123 Bearer abc.def xai-shortkey ${"z".repeat(30)} ${"word ".repeat(100)}`;
  await assert.rejects(hangupXaiCall("abc", (async () => new Response(body, { status: 500 })) as typeof fetch, { reason: "end_call", attempt: 2 }));
  const line = logs.find((item) => item.includes("status=500"))!;
  assert.doesNotMatch(line, /sam@|7700|abc\.def|shortkey|zzzz|xai-test|Authorization|\n/i);
  assert.ok(line.split("body=")[1]!.length <= 200);
});

test("a stalled body keeps its status, and a redirect is not treated as success", async (t) => {
  const advance = clockFor(t);
  const logs = quiet(t);
  const stalled = (async () => ({ status: 200, ok: true, redirected: false, text: () => new Promise<string>(() => undefined) })) as unknown as typeof fetch;
  const failed = assert.rejects(hangupXaiCall("stall", stalled));
  await advance(5500);
  await failed;
  assert.ok(logs.some((line) => line.includes("status=200") && line.includes("no usable response: timed out")));
  const moved = (async () => ({ status: 200, ok: true, redirected: true, url: "https://elsewhere.test/a?key=1", text: async () => "" })) as unknown as typeof fetch;
  await assert.rejects(hangupXaiCall("moved", moved));
  assert.ok(logs.some((line) => line.includes("redirected=https://elsewhere.test ") && !line.includes("key=1")));
});

test("a call with no session is tried twice, once per call id, without holding the caller", async (t) => {
  const advance = clockFor(t);
  const logs = quiet(t);
  const { calls, hangup } = recorder();
  void hangupWithoutSession("pool-1", hangup);
  void hangupWithoutSession("pool-1", hangup);
  await advance(2500);
  assert.equal(calls.length, 1);
  await advance(1000);
  assert.deepEqual(calls.map((item) => item.attempt), [1, 2]);
  void hangupWithoutSession("pool-2", async () => Promise.reject(new Error("no")));
  await advance(4000);
  assert.ok(logs.some((line) => line.includes("[call pool-2]") && line.includes("may still be connected")));
});
