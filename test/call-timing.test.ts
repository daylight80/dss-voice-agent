import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import type WebSocket from "ws";
import { joinCall, type ClientCallProfile } from "../src/call-session.js";
import { logVoiceReasoning } from "../src/voice-reasoning.js";

process.env.XAI_API_KEY ??= "xai-test";
const FJ = "+441737301674";

class Socket extends EventEmitter {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.emit("close", 1000, Buffer.from(""));
  }
}

type Line = "dss" | "formula_jon" | "multi_school";
let count = 0;

function setup(t: TestContext, line: Line = "dss", env: Record<string, string | undefined> = {}, clock?: () => number) {
  const logs: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")));
  }
  const keys = ["DSS_VOICE_REASONING_EFFORT", "FORMULA_JON_VOICE_REASONING_EFFORT", "MULTI_SCHOOL_VOICE_REASONING_EFFORT"];
  const before = [...keys, "FORMULA_JON_TWILIO_NUMBER"].map((key) => [key, process.env[key]] as const);
  for (const key of keys) delete process.env[key];
  process.env.FORMULA_JON_TWILIO_NUMBER = FJ;
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let ms = 1000;
  const ws = new Socket();
  const closes: unknown[] = [];
  const profile: ClientCallProfile = {
    speakerLabel: "Amber",
    voice: "eve",
    tools: [],
    keyterms: [],
    replace: {},
    buildInstructions: () => "instructions",
    buildGreeting: () => "hello",
    lookupMemory: async () => undefined,
    handleTool: async () => ({ ok: true }),
    onClose: async (input) => void closes.push(input),
  };
  const callId = `timing-${(count += 1)}`;
  const join = () =>
    joinCall(
      { callId, to: line === "formula_jon" ? FJ : "+442081941993" },
      {
        connect: () => ws as unknown as WebSocket,
        monotonic: clock ?? (() => ms),
        lookupMemory: async () => undefined,
        ...(line === "multi_school" ? { profile } : {}),
      },
    );
  join();
  ws.emit("open");
  const send = (type: string, extra: Record<string, unknown> = {}) =>
    ws.emit("message", Buffer.from(JSON.stringify({ type, ...extra })));
  return {
    ws,
    logs,
    closes,
    join,
    send,
    /** Sends an event this many milliseconds after the previous one. */
    at(wait: number, type: string, extra: Record<string, unknown> = {}) {
      ms += wait;
      send(type, extra);
    },
    close: () => ws.emit("close", 1000, Buffer.from("")),
    turns: () => logs.filter((l) => l.includes("reply timing line=")),
    summaries: () => logs.filter((l) => l.includes("reply timing summary")),
  };
}

const STOPPED = "input_audio_buffer.speech_stopped";
const STARTED = "input_audio_buffer.speech_started";
const PLAYING = "output_audio_buffer.started";
const PLAYED = "output_audio_buffer.stopped";
const CREATED = "response.created";
const AUDIO = "response.output_audio.delta";
const TEXT = "response.output_audio_transcript.delta";
const TOOL = "response.function_call_arguments.done";
const HEARD = "conversation.item.input_audio_transcription.completed";
const created = (id: string) => ({ response: { id } });

test("each line logs a playback measurement, and greeting is kept apart", (t) => {
  for (const line of ["dss", "formula_jon", "multi_school"] as const) {
    const call = setup(t, line);
    call.at(300, PLAYING);
    call.at(100, PLAYED);
    call.at(1000, STOPPED, { item_id: "a" });
    call.at(400, CREATED, created("r1"));
    call.at(200, AUDIO, { response_id: "r1" });
    call.at(50, HEARD, { item_id: "a" });
    call.at(192, PLAYING, { response_id: "r1" });
    call.close();
    call.close();
    assert.equal(call.turns().length, 1);
    assert.match(call.turns()[0]!, new RegExp(`line=${line} turn=1 reasoning=null reasoning_source=default start=speech_stopped signal=sip_playback proxy=false latency_ms=842 response_created_ms=400 first_audio_delta_ms=600 first_transcript_ms=null had_tool=false barge_in=false`));
    assert.equal(call.summaries().length, 1);
    assert.match(call.summaries()[0]!, /greeting_ms=300 greeting_signal=sip_playback/);
    assert.match(call.summaries()[0]!, /measured=1 unmeasured=0/);
    assert.equal(call.join(), false);
    assert.equal(call.summaries().length, 1);
  }
});

test("fallbacks are used in order, labelled, and never mixed into playback figures", (t) => {
  const call = setup(t);
  call.at(10, STOPPED);
  call.at(100, CREATED, created("r1"));
  call.at(100, TEXT, { response_id: "r1" });
  call.at(100, AUDIO, { response_id: "r1" });
  call.at(10, STARTED);
  call.at(10, STOPPED);
  call.at(100, CREATED, created("r2"));
  call.at(100, TEXT, { response_id: "r2" });
  call.at(10, STARTED);
  call.at(10, STOPPED);
  call.at(100, CREATED, created("r3"));
  call.close();
  const [one, two, three] = call.turns();
  assert.match(one!, /signal=audio_delta_proxy proxy=true latency_ms=300/);
  assert.match(two!, /signal=transcript_proxy proxy=true latency_ms=200/);
  assert.match(three!, /signal=response_created_proxy proxy=true latency_ms=100/);
  assert.match(call.summaries()[0]!, /sip_playback=null/);
});

test("a transcription stands in for a missing speech end; a repeat does not restart", (t) => {
  const call = setup(t);
  call.at(10, HEARD, { item_id: "x" });
  call.at(500, PLAYING);
  call.at(10, PLAYED);
  call.at(10, STOPPED, { item_id: "y" });
  call.at(300, HEARD, { item_id: "y" });
  call.at(300, PLAYING);
  call.close();
  assert.match(call.turns()[0]!, /start=input_transcription_proxy signal=sip_playback proxy=false latency_ms=500/);
  assert.match(call.turns()[1]!, /turn=2 .*start=speech_stopped .*latency_ms=600/);
});

test("the latest speech end wins, and figures are calculated per signal", (t) => {
  const call = setup(t);
  call.at(10, STOPPED);
  call.at(100, CREATED, created("dropped"));
  call.at(900, STOPPED);
  call.at(100, PLAYING);
  for (const wait of [300, 200]) {
    call.at(10, PLAYED);
    call.at(10, STOPPED);
    call.at(wait, PLAYING);
  }
  call.close();
  assert.equal(call.turns().length, 3);
  assert.match(call.turns()[0]!, /turn=1 .*latency_ms=100/);
  assert.match(call.summaries()[0]!, /sip_playback=\{"count":3,"median":200,"p95":300,"min":100,"max":300\}/);
});

test("a silent tool wait is included; speech before a tool is measured separately", (t) => {
  const call = setup(t);
  call.at(10, STOPPED);
  call.at(100, CREATED, created("r1"));
  call.at(100, TOOL, { call_id: "t1", name: "x", arguments: "{}" });
  call.at(1000, CREATED, created("r2"));
  call.at(300, PLAYING, { response_id: "r2" });
  call.at(10, PLAYED);
  call.at(10, STOPPED);
  call.at(200, CREATED, created("r3"));
  call.at(200, PLAYING, { response_id: "r3" });
  call.at(100, TOOL, { call_id: "t2", name: "x", arguments: "{}" });
  call.at(10, PLAYED);
  call.at(900, CREATED, created("r4"));
  call.at(90, PLAYING, { response_id: "r4" });
  call.close();
  assert.equal(call.turns().length, 2);
  assert.match(call.turns()[0]!, /latency_ms=1500 .*had_tool=true/);
  assert.match(call.turns()[1]!, /latency_ms=400 /);
  assert.match(call.summaries()[0]!, /tool_turns=2 .*post_tool=\{"count":1,"median":1500,/);
});

test("barge-in, old audio, continuing audio, no reply and proactive speech", (t) => {
  const call = setup(t);
  call.at(10, STOPPED);
  call.at(10, CREATED, created("old"));
  call.at(100, PLAYING, { response_id: "old" });
  call.at(100, STARTED);
  call.at(100, "output_audio_buffer.cleared");
  call.at(100, STOPPED);
  call.at(10, AUDIO, { response_id: "old" });
  call.at(190, PLAYING, { response_id: "new" });
  // The next reply continues audio that is still playing, so no new start arrives.
  call.at(100, STARTED);
  call.at(100, STOPPED);
  call.at(250, AUDIO, { response_id: "cont" });
  call.at(5000, PLAYING, { response_id: "later" });
  call.at(10, PLAYED);
  call.at(10, CREATED, created("app"));
  call.at(10, PLAYING, { response_id: "app" });
  call.at(10, PLAYED);
  call.at(10, STOPPED);
  call.at(10, CREATED, created("end"));
  call.at(10, TOOL, { call_id: "t", name: "end_call", arguments: "{}" });
  call.close();
  const [, barge, continuing] = call.turns();
  assert.equal(call.turns().length, 3);
  assert.match(barge!, /latency_ms=200 .*barge_in=true/);
  assert.match(continuing!, /signal=audio_delta_proxy proxy=true latency_ms=250 .*barge_in=true/);
  assert.match(call.summaries()[0]!, /measured=3 unmeasured=1/);
});

test("an empty call still has one summary with no invented figures", (t) => {
  const call = setup(t);
  call.close();
  assert.match(call.summaries()[0]!, /measured=0 unmeasured=0 tool_turns=0 greeting_ms=null greeting_signal=null sip_playback=null fallbacks=null post_tool=null/);
});

test("each reasoning variable affects only its own line", (t) => {
  const names = { dss: "DSS", formula_jon: "FORMULA_JON", multi_school: "MULTI_SCHOOL" } as const;
  for (const [target, prefix] of Object.entries(names)) {
    for (const effort of ["high", "none"]) {
      for (const line of Object.keys(names) as Line[]) {
        const call = setup(t, line, { [`${prefix}_VOICE_REASONING_EFFORT`]: ` ${effort} ` });
        const session = call.ws.sent[0]!.session as Record<string, unknown>;
        assert.deepEqual(session.reasoning, line === target ? { effort } : undefined);
        call.close();
        assert.match(call.summaries().at(-1)!, line === target ? new RegExp(`reasoning=${effort} reasoning_source=env`) : /reasoning=null reasoning_source=default/);
      }
    }
  }
});

test("unset, empty and invalid values leave the session as before, without echoing them", (t) => {
  const plain = setup(t).ws.sent[0];
  assert.equal("reasoning" in (plain!.session as object), false);
  for (const value of ["", "  ", "low", "off", "NONE", "sam@example.com"]) {
    const call = setup(t, "dss", { DSS_VOICE_REASONING_EFFORT: value });
    assert.deepEqual(call.ws.sent[0], plain);
    const warned = call.logs.some((l) => l.includes("DSS_VOICE_REASONING_EFFORT") && l.includes("high or none"));
    assert.equal(warned, value.trim() !== "");
    logVoiceReasoning();
    assert.doesNotMatch(call.logs.join("\n"), /sam@example\.com/);
  }
});

test("a call keeps its setting, late memory is unchanged and confirmation is allow-listed", (t) => {
  const call = setup(t, "dss", { DSS_VOICE_REASONING_EFFORT: "none" });
  process.env.DSS_VOICE_REASONING_EFFORT = "high";
  call.send("session.updated", { session: { instructions: "secret prompt", reasoning: { effort: "none" } } });
  call.send("session.updated", { session: { reasoning: { effort: "sam@example.com" } } });
  call.close();
  assert.match(call.summaries()[0]!, /reasoning=none reasoning_source=env/);
  assert.equal(call.logs.filter((l) => l.includes("session reports reasoning=none")).length, 1);
  assert.doesNotMatch(call.logs.join("\n"), /secret prompt|sam@example/);
});

test("timing logs carry no personal data", (t) => {
  const call = setup(t);
  const private_ = { item_id: "Sam Example 07700900123", response_id: "sam@example.com", transcript: "SM1 4LS", delta: "AUDIO" };
  for (const type of [STOPPED, HEARD, CREATED, AUDIO, TEXT, PLAYING]) call.at(10, type, { ...private_, response: { id: "sam@example.com" } });
  call.close();
  const timing = [...call.turns(), ...call.summaries()].join("\n");
  assert.doesNotMatch(timing, /Sam|07700|example\.com|SM1|AUDIO/);
});

test("a fault in timing does not stop the call or its record", async (t) => {
  const call = setup(t, "multi_school", {}, () => {
    throw new Error("clock broke");
  });
  call.at(10, STOPPED);
  call.close();
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(call.closes.length, 1);
});
