import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { AMBER_GREETING_HINT, AMBER_INSTRUCTIONS } from "../src/amber-prompt.js";
import { buildCallInstructions, buildGreetingInstructions } from "../src/call-context.js";
import { joinCall } from "../src/call-session.js";
import { config } from "../src/config.js";
import {
  buildFormulaJonGreeting,
  buildFormulaJonInstructions,
  formulaJonOpeningLine,
  formulaJonStatusLine,
} from "../src/formula-jon-prompt.js";
import { FORMULA_JON_CALLS_FILE, FORMULA_JON_LEADS_FILE, FORMULA_JON_NAMES_FILE } from "../src/formula-jon-store.js";
import { FORMULA_JON_TOOLS } from "../src/formula-jon-tools.js";
import { FORMULA_JON_OPENING_HOURS, isOpenNow, officeStatusLine } from "../src/opening-hours.js";
import { lookupCallerMemory } from "../src/caller-memory.js";
import { purgePersonalData } from "../src/retention.js";
import { AMBER_TOOLS } from "../src/tools.js";
import { selectVoiceClient } from "../src/voice-client.js";

const FJ_NUMBER = "+441737000111";
const DSS_TO = "<sip:+442081941993@sip.voice.x.ai>";
const FJ_TO = `<sip:${FJ_NUMBER}@sip.voice.x.ai>`;

type FakeSocket = {
  readyState: number;
  sent: string[];
  send: (data: string) => void;
  on: (event: string, listener: (...args: never[]) => void) => FakeSocket;
  emit: (event: string, ...args: unknown[]) => void;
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
      list.push(listener as (...args: unknown[]) => void);
      listeners.set(event, list);
      return socket;
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
  return socket;
}

function sentJson(socket: FakeSocket) {
  return socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

async function waitFor(pred: () => boolean): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 2000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function useEnv(values: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test("Formula Jon is open seven days, 08:00 to 20:00, including bank holidays", () => {
  const hours = FORMULA_JON_OPENING_HOURS;
  assert.equal(isOpenNow(new Date("2026-11-05T07:59:00.000Z"), hours), false);
  assert.equal(isOpenNow(new Date("2026-11-05T08:00:00.000Z"), hours), true);
  assert.equal(isOpenNow(new Date("2026-11-05T19:59:00.000Z"), hours), true);
  assert.equal(isOpenNow(new Date("2026-11-05T20:00:00.000Z"), hours), false);

  const sunday = new Date("2026-12-06T12:00:00.000Z");
  assert.equal(isOpenNow(sunday), false);
  assert.equal(isOpenNow(sunday, hours), true);

  const saturday = new Date("2026-11-07T14:01:00.000Z");
  assert.equal(isOpenNow(saturday), false);
  assert.equal(isOpenNow(saturday, hours), true);

  // 13 July 2026 is BST. 07:00 UTC is 08:00 in London. 19:00 UTC is 20:00.
  assert.equal(isOpenNow(new Date("2026-07-13T06:59:00.000Z"), hours), false);
  assert.equal(isOpenNow(new Date("2026-07-13T07:00:00.000Z"), hours), true);
  assert.equal(isOpenNow(new Date("2026-07-13T18:59:00.000Z"), hours), true);
  assert.equal(isOpenNow(new Date("2026-07-13T19:00:00.000Z"), hours), false);

  const boxingDay = new Date("2026-12-28T10:00:00.000Z");
  assert.equal(isOpenNow(boxingDay), false);
  assert.equal(isOpenNow(boxingDay, hours), true);
  // DSS is shut for the Christmas closure, which also covers this bank holiday.
  assert.match(officeStatusLine(boxingDay), /The office is currently closed/);
  assert.match(officeStatusLine(boxingDay), /closed for Christmas/);
  assert.match(formulaJonStatusLine(boxingDay), /The school is currently open/);
  assert.match(formulaJonStatusLine(boxingDay), /including bank holidays/);
  assert.equal(formulaJonStatusLine(boxingDay).includes("closed for a bank holiday"), false);
  assert.equal(formulaJonStatusLine(boxingDay).includes("Christmas"), false);
  assert.match(formulaJonStatusLine(new Date("2026-11-05T21:10:00.000Z")), /after eight tomorrow morning/);
  assert.match(formulaJonStatusLine(new Date("2026-11-05T07:30:00.000Z")), /after eight this morning/);
});

test("the default persona is Amber Light from Formula Jon, and DSS Amber is untouched", () => {
  const restore = useEnv({ FORMULA_JON_AGENT_NAME: undefined });
  try {
    const openAt = new Date("2026-11-05T13:03:00.000Z");
    const closedAt = new Date("2026-11-05T21:10:00.000Z");
    const early = new Date("2026-11-05T07:30:00.000Z");
    assert.equal(
      formulaJonOpeningLine(openAt),
      "Hello, thank you for calling Formula Jon, Surrey's award-winning driving school. This is Amber Light, the school's AI assistant. I can answer questions about lessons, or take your details so one of the team can call you back. Just so you know, calls are transcribed to help us follow up. How can I help you today?",
    );
    assert.equal(
      formulaJonOpeningLine(closedAt),
      "Hello, thank you for calling Formula Jon, Surrey's award-winning driving school. This is Amber Light, the school's AI assistant. We're closed at the moment. We're open from eight in the morning until eight at night, seven days a week. I can take a message, and someone will call you back after eight tomorrow morning. Just so you know, calls are transcribed to help us follow up. How can I help you today?",
    );
    assert.match(formulaJonOpeningLine(early), /after eight this morning/);
    assert.equal(buildFormulaJonGreeting(undefined, openAt), `Open with this exact script and no other words: "${formulaJonOpeningLine(openAt)}"`);

    const instructions = buildFormulaJonInstructions({ now: openAt });
    assert.match(instructions, /You are Amber Light, the telephone receptionist for Formula Jon Driving School/);
    assert.match(instructions, /thirty-nine pounds an hour/);
    assert.match(instructions, /Kingston/);
    assert.match(instructions, /Epsom/);
    assert.match(instructions, /Our head office is in Reigate/);
    assert.match(instructions, /07342 542 125/);
    assert.match(instructions, /0330 043 6002 is no longer in use/);
    assert.match(instructions, /including bank holidays/);
    assert.match(instructions, /Tina Rehal, automatic/);
    assert.match(instructions, /Zahid Bhaya, automatic/);
    assert.match(instructions, /Nadeem Faheem is listed as a driving instructor/);
    assert.match(instructions, /does not say whether he teaches manual or automatic/);
    assert.match(instructions, /West Wickham \(BR4\) is the same price as SM, CR and KT: thirty-nine pounds an hour/);
    assert.equal(instructions.includes("Do not quote a price for BR"), false);
    assert.equal(instructions.includes("Jon will confirm the price"), false);
    assert.match(instructions, /The school is currently open/);
    assert.equal(instructions.includes("Driving School Solutions"), false);
    assert.equal(instructions.includes("299.99"), false);
    assert.equal(instructions.includes("transfer_to_grant"), false);
    assert.equal(instructions.includes("confirm the price for KT"), false);

    assert.equal(buildGreetingInstructions(undefined, openAt), AMBER_GREETING_HINT(openAt));
    assert.ok(buildCallInstructions({ now: openAt }).startsWith(AMBER_INSTRUCTIONS));
    assert.match(AMBER_INSTRUCTIONS, /Thank you for calling Driving School Solutions, Amber speaking/);
  } finally {
    restore();
  }
});

test("FORMULA_JON_AGENT_NAME changes only the Formula Jon receptionist", () => {
  const restore = useEnv({ FORMULA_JON_AGENT_NAME: "Alex" });
  try {
    const at = new Date("2026-11-05T13:03:00.000Z");
    assert.match(formulaJonOpeningLine(at), /This is Alex, the school's AI assistant/);
    assert.match(buildFormulaJonInstructions({ now: at }), /You are Alex, the telephone receptionist/);
    assert.equal(buildGreetingInstructions(undefined, at), AMBER_GREETING_HINT(at));
    assert.match(AMBER_GREETING_HINT(at), /Amber speaking/);
  } finally {
    restore();
  }
});

test("the inbound To number selects the client, and anything else stays Amber", () => {
  const restore = useEnv({ FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER });
  try {
    assert.equal(selectVoiceClient(FJ_TO), "formula_jon");
    assert.equal(selectVoiceClient("sip:+441737000111@sip.voice.x.ai"), "formula_jon");
    assert.equal(selectVoiceClient(DSS_TO), "amber");
    assert.equal(selectVoiceClient(undefined), "amber");
    assert.equal(selectVoiceClient("<sip:+441189999999@sip.voice.x.ai>"), "amber");
  } finally {
    restore();
  }

  const unset = useEnv({ FORMULA_JON_TWILIO_NUMBER: undefined });
  try {
    assert.equal(config.formulaJonTwilioNumber, "");
    assert.equal(selectVoiceClient(FJ_TO), "amber");
  } finally {
    unset();
  }
});

test("a call to the Formula Jon number gets her prompt, and a DSS call stays Amber", () => {
  const restore = useEnv({ FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER, FORMULA_JON_AGENT_NAME: undefined });
  try {
    const at = new Date("2026-12-06T12:00:00.000Z");
    const fj = fakeSocket();
    joinCall(
      { callId: "fj-select-open", to: FJ_TO, from: "<sip:+447700900687@pstn.twilio.com>" },
      { connect: () => fj as unknown as WebSocket, now: () => at, lookupMemory: async () => undefined },
    );
    fj.emit("open");
    const fjSent = sentJson(fj);
    const session = fjSent[0].session as { instructions: string; tools: Array<{ name: string }>; voice: string };
    assert.equal(session.voice, config.voice);
    assert.match(session.instructions, /Formula Jon Driving School/);
    assert.match(session.instructions, /The school is currently open/);
    assert.match(session.instructions, /ringing from \+447700900687/);
    assert.deepEqual(session.tools.map((tool) => tool.name), FORMULA_JON_TOOLS.map((tool) => tool.name));
    assert.equal((fjSent[1].response as { instructions: string }).instructions, buildFormulaJonGreeting(undefined, at));

    const dss = fakeSocket();
    joinCall(
      { callId: "dss-select-sunday", to: DSS_TO, from: "<sip:+447700900687@pstn.twilio.com>" },
      { connect: () => dss as unknown as WebSocket, now: () => at, lookupMemory: async () => undefined },
    );
    dss.emit("open");
    const dssSession = sentJson(dss)[0].session as { instructions: string; tools: Array<{ name: string }> };
    assert.ok(dssSession.instructions.startsWith(AMBER_INSTRUCTIONS));
    assert.match(dssSession.instructions, /The office is currently closed/);
    assert.deepEqual(dssSession.tools.map((tool) => tool.name), AMBER_TOOLS.map((tool) => tool.name));
    assert.equal((sentJson(dss)[1].response as { instructions: string }).instructions, AMBER_GREETING_HINT(at));
  } finally {
    restore();
  }
});

test("transfer to Jon is refused out of hours and refers to his mobile when open, including a bank holiday", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-transfer-"));
  const restore = useEnv({
    FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER,
    FORMULA_JON_TRANSFER_NUMBER: undefined,
    DATA_DIR: dir,
    XAI_API_KEY: "xai-test",
    EMAIL_WEBHOOK_URL: undefined,
    SMTP_HOST: undefined,
  });
  const original = globalThis.fetch;
  const refers: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    refers.push({ url, body });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    assert.equal(config.formulaJonTransferNumber, "+447790779687");

    const closed = await transfer("fj-transfer-closed", new Date("2026-11-05T21:10:00.000Z"));
    assert.match(closed.instructions, /after eight tomorrow morning/);
    assert.equal(closed.result.transferred, false);
    assert.equal(closed.result.error, "out_of_hours");
    assert.match(String(closed.result.message_for_caller), /after eight tomorrow morning/);
    assert.equal(refers.length, 0);

    const early = await transfer("fj-transfer-early", new Date("2026-11-05T07:30:00.000Z"));
    assert.match(String(early.result.message_for_caller), /after eight this morning/);
    assert.equal(refers.length, 0);

    const sunday = await transfer("fj-transfer-sunday", new Date("2026-12-06T12:00:00.000Z"));
    assert.match(sunday.instructions, /The school is currently open/);
    assert.equal(sunday.result.transferred, true);
    assert.equal(refers.length, 1);
    assert.match(refers[0].url, /\/v1\/realtime\/calls\/fj-transfer-sunday\/refer$/);
    assert.equal(refers[0].body.target_uri, "tel:+447790779687");

    const holiday = await transfer("fj-transfer-boxing", new Date("2026-12-28T10:00:00.000Z"));
    assert.equal(holiday.result.transferred, true);
    assert.equal(refers[1].body.target_uri, "tel:+447790779687");

    process.env.FORMULA_JON_TRANSFER_NUMBER = "+447700900111";
    const overridden = await transfer("fj-transfer-override", new Date("2026-12-06T12:00:00.000Z"));
    assert.equal(overridden.result.transferred, true);
    assert.equal(refers.at(-1)?.body.target_uri, "tel:+447700900111");

    refers.length = 0;
    globalThis.fetch = (async () => new Response("timed out", { status: 504 })) as typeof fetch;
    const missed = await transfer("fj-transfer-missed", new Date("2026-12-06T12:00:00.000Z"));
    assert.equal(missed.result.transferred, false);
    assert.equal(missed.result.error, "no_answer");
    assert.equal(missed.result.no_answer, true);
    assert.match(String(missed.result.message_for_caller), /can't pick up/);
    assert.match(String(missed.result.message_for_caller), /Do not try the transfer again/);
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }

  async function transfer(callId: string, at: Date) {
    const ws = fakeSocket();
    joinCall(
      { callId, to: FJ_TO, from: "<sip:+447700900687@pstn.twilio.com>" },
      { connect: () => ws as unknown as WebSocket, now: () => at, lookupMemory: async () => undefined },
    );
    ws.emit("open");
    const instructions = (sentJson(ws)[0].session as { instructions: string }).instructions;
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: `tool-${callId}`,
          name: "transfer_to_jon",
          arguments: JSON.stringify({ reason: "Caller asked for Jon" }),
        }),
      ),
    );
    await waitFor(() =>
      sentJson(ws).some((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output"),
    );
    const out = sentJson(ws).find((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output");
    const result = JSON.parse((out!.item as { output: string }).output) as {
      transferred?: boolean;
      error?: string;
      no_answer?: boolean;
      message_for_caller?: string;
    };
    return { instructions, result };
  }
});

test("an enquiry is stored apart from DSS leads and emailed to the school, with Grant on BCC", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-enquiry-"));
  const restore = useEnv({
    FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER,
    FORMULA_JON_AGENT_NAME: undefined,
    FORMULA_JON_NOTIFY_TO_EMAIL: undefined,
    FORMULA_JON_NOTIFY_BCC_EMAIL: undefined,
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/email",
    NOTIFY_TO_EMAIL: "grant@example.com",
    NOTIFY_FROM_EMAIL: "amber@drivingschoolsolutions.co.uk",
    XAI_API_KEY: "xai-test",
    SMTP_HOST: undefined,
  });
  const original = globalThis.fetch;
  const posts: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    posts.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  try {
    const refused = fakeSocket();
    joinCall(
      { callId: "fj-no-consent", to: FJ_TO, from: "<sip:+447700900687@pstn.twilio.com>" },
      {
        connect: () => refused as unknown as WebSocket,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
        lookupMemory: async () => undefined,
      },
    );
    refused.emit("open");
    refused.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "tool-no",
          name: "save_enquiry",
          arguments: JSON.stringify({ name: "Priya Shah", consent_to_store: false }),
        }),
      ),
    );
    await waitFor(() =>
      sentJson(refused).some((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output"),
    );
    const refusedOut = JSON.parse(
      (sentJson(refused).find((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output")!
        .item as { output: string }).output,
    ) as { ok: boolean; error?: string };
    assert.equal(refusedOut.ok, false);
    assert.equal(refusedOut.error, "consent_required");
    assert.equal(posts.length, 0);
    await assert.rejects(fs.access(path.join(dir, FORMULA_JON_LEADS_FILE)));

    const ws = fakeSocket();
    joinCall(
      { callId: "fj-enquiry", to: FJ_TO, from: "<sip:+447700900687@pstn.twilio.com>" },
      {
        connect: () => ws as unknown as WebSocket,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
        lookupMemory: async () => undefined,
      },
    );
    ws.emit("open");
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "tool-yes",
          name: "save_enquiry",
          arguments: JSON.stringify({
            type: "new_enquiry",
            consent_to_store: true,
            name: "Priya Shah",
            postcode_or_area: "SM6",
            transmission: "automatic",
            theory_passed: "no",
            preferred_times: "after four on weekdays",
            age_under_18: false,
            call_outcome: "message_taken",
          }),
        }),
      ),
    );
    await waitFor(() => sentJson(ws).some((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output"));
    assert.equal(posts.length, 0, "nothing is emailed during the call");

    // The caller corrects their area after the read-back, so the assistant saves a second time.
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "tool-fix",
          name: "save_enquiry",
          arguments: JSON.stringify({ type: "new_enquiry", consent_to_store: true, name: "priya shah", postcode_or_area: "SM5" }),
        }),
      ),
    );
    await waitFor(
      () => sentJson(ws).filter((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output").length === 2,
    );
    assert.equal(posts.length, 0);

    const saved = JSON.parse((await fs.readFile(path.join(dir, FORMULA_JON_LEADS_FILE), "utf8")).trim().split("\n")[0]!) as {
      client?: string;
      phone?: string;
    };
    assert.equal(saved.client, "formula_jon");
    assert.equal(saved.phone, "+447700900687");
    await assert.rejects(fs.access(path.join(dir, "leads.jsonl")));
    await assert.rejects(fs.access(path.join(dir, "dss/leads.jsonl")));

    ws.emit("close", 1000, Buffer.from(""));
    await waitFor(() => posts.length >= 1);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].subject, "New call received: +447700900687");
    assert.equal(posts[0].to, "info@formulajondrivingschool.co.uk");
    assert.equal(posts[0].bcc, "grant@example.com");
    const text = String(posts[0].text);
    assert.match(text, /New Call Received/);
    assert.match(text, /Name: priya shah/);
    assert.match(text, /Phone number: \+447700900687/);
    assert.match(text, /Pickup postcode: SM5/);
    assert.doesNotMatch(text, /SM6/);
    // Details given only on the first save are kept.
    assert.match(text, /Lesson type \(automatic or manual\): automatic/);
    assert.match(text, /Lesson availability: after four on weekdays/);
    assert.match(text, /Theory test passed: no/);
    assert.equal((text.match(/Name: /g) ?? []).length, 1);
    const calls = await fs.readFile(path.join(dir, FORMULA_JON_CALLS_FILE), "utf8");
    assert.match(calls, /formula_jon/);
    await assert.rejects(fs.access(path.join(dir, "calls.jsonl")));
    await assert.rejects(fs.access(path.join(dir, "dss/calls.jsonl")));
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Formula Jon caller memory and retention stay off the DSS files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-memory-"));
  const restore = useEnv({ DATA_DIR: dir, DATA_RETENTION_DAYS: "30" });
  try {
    const recent = new Date().toISOString();
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await fs.writeFile(
      path.join(dir, "leads.jsonl"),
      `${JSON.stringify({ name: "Jane Smith", phone: "+447700900687", receivedAt: recent })}\n`,
    );
    await fs.mkdir(path.dirname(path.join(dir, FORMULA_JON_LEADS_FILE)), { recursive: true });
    await fs.writeFile(
      path.join(dir, FORMULA_JON_LEADS_FILE),
      `${JSON.stringify({ client: "formula_jon", name: "Priya Shah", phone: "+447700900687", receivedAt: recent })}\n${JSON.stringify({ client: "formula_jon", name: "Old Pupil", phone: "+447700900111", receivedAt: old })}\n`,
    );

    const amberMemory = await lookupCallerMemory("+447700900687", { dataDir: dir });
    assert.equal(amberMemory?.name, "Jane Smith");
    const formulaJonMemory = await lookupCallerMemory("+447700900687", {
      dataDir: dir,
      leadsFile: FORMULA_JON_LEADS_FILE,
      callsFile: FORMULA_JON_CALLS_FILE,
      namesFile: FORMULA_JON_NAMES_FILE,
    });
    assert.equal(formulaJonMemory?.name, "Priya Shah");

    await purgePersonalData({ dataDir: dir, now: new Date(), retentionDays: 30 });
    const kept = await fs.readFile(path.join(dir, FORMULA_JON_LEADS_FILE), "utf8");
    assert.match(kept, /Priya Shah/);
    assert.equal(kept.includes("Old Pupil"), false);
    const dss = await fs.readFile(path.join(dir, "leads.jsonl"), "utf8");
    assert.match(dss, /Jane Smith/);
  } finally {
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("end_call hangs up and does not ask for another spoken turn", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-end-"));
  const restore = useEnv({ FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER, XAI_API_KEY: "xai-test", DATA_DIR: dir });
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const summaries: string[][] = [];
  try {
    const ws = fakeSocket();
    joinCall(
      { callId: "fj-hangup", to: FJ_TO },
      {
        connect: () => ws as unknown as WebSocket,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
        lookupMemory: async () => undefined,
        afterFormulaJonCall: async ({ tools }) => void summaries.push(tools.map((tool) => tool.name)),
      },
    );
    ws.emit("open");
    const before = sentJson(ws).length;
    const endCall = Buffer.from(
      JSON.stringify({ type: "response.function_call_arguments.done", call_id: "tool-end", name: "end_call", arguments: "{}" }),
    );
    ws.emit("message", endCall);
    ws.emit("message", endCall);
    await waitFor(() => urls.some((url) => url.endsWith("/hangup")));
    const after = sentJson(ws).slice(before);
    assert.equal(after.filter((message) => message.type === "response.create").length, 0);
    assert.equal(after.some((message) => (message.item as { type?: string } | undefined)?.type === "function_call_output"), true);
    ws.emit("close", 1000, Buffer.from("call ended"));
    ws.emit("close", 1000, Buffer.from("call ended"));
    // Well inside the 8 second wait for unfinished tools.
    await waitFor(() => summaries.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0]!.includes("end_call"));
    assert.deepEqual(urls.filter((url) => url.endsWith("/hangup")), ["https://api.x.ai/v1/realtime/calls/fj-hangup/hangup"]);
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("remembered callers hear the closing question once, after their name, in and out of hours", () => {
  const restore = useEnv({ FORMULA_JON_AGENT_NAME: undefined });
  try {
    for (const at of ["2026-11-05T13:03:00.000Z", "2026-11-05T21:10:00.000Z"]) {
      const script = buildFormulaJonGreeting({ name: "Jane Smith" } as Parameters<typeof buildFormulaJonGreeting>[0], new Date(at));
      assert.ok(script.endsWith('Hi Jane, nice to hear from you again. How can I help you today?"'), script);
      assert.equal(script.split("How can I help you today?").length, 2);
    }
  } finally {
    restore();
  }
});

test("the name defaults to Amber Light, and a two-word override is kept", () => {
  for (const [value, name] of [[undefined, "Amber Light"], ["", "Amber Light"], ["   ", "Amber Light"], ["Mary Jane", "Mary Jane"]] as const) {
    const restore = useEnv({ FORMULA_JON_AGENT_NAME: value });
    try {
      assert.ok(formulaJonOpeningLine(new Date("2026-11-05T13:03:00.000Z")).includes(`This is ${name}, the school's AI assistant.`));
    } finally {
      restore();
    }
  }
});

test("award facts are in the Formula Jon prompt only", () => {
  const prompt = buildFormulaJonInstructions({ now: new Date("2026-11-05T13:03:00.000Z") });
  for (const fact of [/Client Satisfaction Award at the 2024 Business Awards UK/, /nominated for the 2025 Top 100 Intelligent Instructor Awards/]) {
    assert.match(prompt, fact);
    assert.doesNotMatch(AMBER_INSTRUCTIONS, fact);
  }
});

test("a new Formula Jon call is labelled and signed Amber Light", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-name-"));
  const restore = useEnv({
    FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER,
    FORMULA_JON_AGENT_NAME: undefined,
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/email",
    NOTIFY_TO_EMAIL: "grant@example.com",
    XAI_API_KEY: "xai-test",
    SMTP_HOST: undefined,
  });
  const original = globalThis.fetch;
  const posts: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("example.test")) posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response("no", { status: String(input).includes("example.test") ? 200 : 500 });
  }) as typeof fetch;
  let transcript = "";
  try {
    const ws = fakeSocket();
    joinCall(
      { callId: "fj-name", to: FJ_TO },
      {
        connect: () => ws as unknown as WebSocket,
        lookupMemory: async () => undefined,
        afterFormulaJonCall: async ({ record }) => void (transcript = record.transcript),
      },
    );
    ws.emit("open");
    ws.emit("message", Buffer.from(JSON.stringify({ type: "response.output_audio_transcript.done", item_id: "a1", transcript: "Hello there" })));
    ws.emit("close", 1000, Buffer.from(""));
    await waitFor(() => transcript !== "" && posts.length > 0);
    assert.match(transcript, /^Amber Light: Hello there/);
    assert.match(String(posts[0]!.text), /^Amber Light by Driving School Solutions/);
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
