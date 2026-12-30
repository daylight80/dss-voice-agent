import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { finishFormulaJonCall, handleFormulaJonTool } from "../src/formula-jon-call.js";
import { joinCall } from "../src/call-session.js";
import { FORMULA_JON_LEADS_FILE } from "../src/formula-jon-store.js";
import type { DualControlEnquiryBody } from "../src/adi-dualcontrol.js";

const FJ_NUMBER = "+441737301674";

type EnvSnap = Record<string, string | undefined>;

/** One save_enquiry followed by the end of the call, which is when DualControl is sent. */
async function saveAndFinish(input: Parameters<typeof handleFormulaJonTool>[0]): Promise<Record<string, unknown>> {
  const result = await handleFormulaJonTool(input);
  const finished = await finishFormulaJonCall(input.callId, [{ name: input.name, args: input.args, result, at: input.now.toISOString() }]);
  return { ...result, dualcontrol: finished.dualControl };
}

function useEnv(values: Record<string, string | undefined>): () => void {
  const prev: EnvSnap = {};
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

const LESSON = {
  type: "new_enquiry",
  consent_to_store: true,
  name: "Priya Shah",
  postcode_or_area: "sm5 4nq",
  transmission: "automatic",
  theory_passed: "yes",
  preferred_times: "after four on weekdays",
  experience: "complete_beginner",
  provisional_licence: "yes",
  age_under_18: true,
  parent_name: "Anita Shah",
  parent_number: "07790 111222",
  message: "Nervous about roundabouts",
};

test("a Formula Jon lesson enquiry is copied to DualControl as a phone call", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-dc-"));
  const restore = useEnv({
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/mail",
    NOTIFY_TO_EMAIL: "grant@example.com",
    ADI_DUALCONTROL_FORM_KEY: "adi-form-key",
    ADI_DUALCONTROL_API_BASE: "https://example.test/api/",
    FORMULA_JON_DUALCONTROL_FORM_KEY: undefined,
    SMTP_HOST: undefined,
  });
  const posts: Array<{ url: string; body: DualControlEnquiryBody | Record<string, unknown> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    posts.push({
      url: String(url),
      body: init?.body ? (JSON.parse(String(init.body)) as DualControlEnquiryBody) : {},
    });
    return new Response("ok", { status: 201 });
  }) as typeof fetch;

  try {
    const result = await saveAndFinish({
      callId: "call-lesson",
      name: "save_enquiry",
      args: LESSON,
      callerNumber: "+447700900687",
      now: new Date("2026-12-10T12:00:00.000Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(String(result.message_for_caller).includes("DualControl"), false);

    const copied = posts.filter((post) => post.url.includes("/public/enquiries/"));
    assert.equal(copied.length, 1);
    assert.equal(copied[0]?.url, "https://example.test/api/public/enquiries/adi-form-key");
    const body = copied[0]?.body as DualControlEnquiryBody;
    assert.equal(body.name, "Priya Shah");
    assert.equal(body.phone, "+447700900687");
    assert.equal(body.postcode, "SM5 4NQ");
    assert.equal(body.availability, "after four on weekdays");
    assert.equal(body.transmission, "Automatic");
    assert.equal(body.theory_test, "Passed");
    assert.equal(body.consent, "Happy to be contacted");
    assert.match(body.message, /^Phone \(AI receptionist\)/);
    assert.match(body.message, /Under 18/);
    assert.match(body.message, /Parent or guardian: Anita Shah/);
    assert.match(body.message, /Parent or guardian number: 07790 111222/);
    assert.match(body.message, /Experience: complete beginner/);
    assert.match(body.message, /Provisional licence: yes/);
    assert.match(body.message, /Nervous about roundabouts/);
    assert.doesNotMatch(body.message, /not_asked/);

    assert.equal(posts.some((post) => post.url === "https://example.test/mail"), false);
    assert.equal(result.dualcontrol, "sent");
    const stored = JSON.parse((await fs.readFile(path.join(dir, FORMULA_JON_LEADS_FILE), "utf8")).trim()) as {
      dualcontrol?: string;
      client?: string;
    };
    assert.equal(stored.client, "formula_jon");
    await assert.rejects(fs.access(path.join(dir, "leads.jsonl")));
    await assert.rejects(fs.access(path.join(dir, "dss/leads.jsonl")));
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("manual, not sure, an area, and a Formula Jon form key are mapped without the ADI label", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-dc-map-"));
  const restore = useEnv({
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/mail",
    NOTIFY_TO_EMAIL: "grant@example.com",
    ADI_DUALCONTROL_FORM_KEY: "adi-form-key",
    ADI_DUALCONTROL_API_BASE: "https://example.test/api",
    FORMULA_JON_DUALCONTROL_FORM_KEY: "voice-form-key",
    SMTP_HOST: undefined,
  });
  const posts: Array<{ url: string; body: DualControlEnquiryBody }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("/public/enquiries/")) {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body)) as DualControlEnquiryBody });
    }
    return new Response("ok", { status: 201 });
  }) as typeof fetch;

  try {
    await saveAndFinish({
      callId: "call-map",
      name: "save_enquiry",
      args: {
        consent_to_store: true,
        name: "Sam Taylor",
        callback_number: "07790 333444",
        postcode_or_area: "Mitcham",
        transmission: "not_sure",
        theory_passed: "no",
        preferred_times: "weekends",
        type: "price_question",
      },
      now: new Date("2026-12-10T12:00:00.000Z"),
    });
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, "https://example.test/api/public/enquiries/voice-form-key");
    assert.equal(posts[0]?.body.phone, "+447790333444");
    assert.equal(posts[0]?.body.transmission, undefined);
    assert.equal(posts[0]?.body.postcode, undefined);
    assert.equal(posts[0]?.body.theory_test, "Not yet");
    assert.equal(posts[0]?.body.availability, "weekends");
    assert.match(posts[0]?.body.message ?? "", /Phone \(AI receptionist\)/);
    assert.match(posts[0]?.body.message ?? "", /Lesson type: not sure/);
    assert.match(posts[0]?.body.message ?? "", /Pickup area: Mitcham/);
    assert.doesNotMatch(posts[0]?.body.message ?? "", /ADI website chat/);
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("messages, a refused copy, and a missing consent are not posted", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-dc-skip-"));
  const restore = useEnv({
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/mail",
    NOTIFY_TO_EMAIL: "grant@example.com",
    ADI_DUALCONTROL_FORM_KEY: "adi-form-key",
    ADI_DUALCONTROL_API_BASE: "https://example.test/api",
    FORMULA_JON_DUALCONTROL_FORM_KEY: "",
    SMTP_HOST: undefined,
  });
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  try {
    const turnedOff = await saveAndFinish({
      callId: "call-off",
      name: "save_enquiry",
      args: { ...LESSON, type: "new_enquiry" },
      callerNumber: "+447700900687",
      now: new Date("2026-12-10T12:00:00.000Z"),
    });
    assert.equal(turnedOff.ok, true);
    assert.equal(urls.some((url) => url.includes("/public/enquiries/")), false);
    assert.equal(turnedOff.dualcontrol, "skipped");

    process.env.FORMULA_JON_DUALCONTROL_FORM_KEY = "voice-form-key";
    for (const type of ["reschedule", "cancellation", "complaint", "urgent_lesson_day", "other"]) {
      const result = await saveAndFinish({
        callId: `call-${type}`,
        name: "save_enquiry",
        args: { ...LESSON, type },
        callerNumber: "+447700900687",
        now: new Date("2026-12-10T12:00:00.000Z"),
      });
      assert.equal(result.ok, true);
    }
    assert.equal(urls.some((url) => url.includes("/public/enquiries/")), false);

    const refused = await saveAndFinish({
      callId: "call-no",
      name: "save_enquiry",
      args: { name: "Priya Shah", consent_to_store: false },
      now: new Date("2026-12-10T12:00:00.000Z"),
    });
    assert.equal(refused.ok, false);
    assert.equal(urls.some((url) => url.includes("/public/enquiries/")), false);
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a DualControl failure still saves the enquiry", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fj-dc-fail-"));
  const restore = useEnv({
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/mail",
    NOTIFY_TO_EMAIL: "grant@example.com",
    ADI_DUALCONTROL_FORM_KEY: "secret-form-key",
    ADI_DUALCONTROL_API_BASE: "https://example.test/api",
    FORMULA_JON_DUALCONTROL_FORM_KEY: undefined,
    SMTP_HOST: undefined,
  });
  const errors: string[] = [];
  const spy = test.mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  const mails: Array<Record<string, unknown>> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).includes("/public/enquiries/")) return new Response("no", { status: 500 });
    mails.push({ url: String(url) });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  try {
    const result = await saveAndFinish({
      callId: "call-fail",
      name: "save_enquiry",
      args: { consent_to_store: true, name: "Priya Shah", type: "test_day", postcode_or_area: "RH2 7LN" },
      callerNumber: "+447700900687",
      now: new Date("2026-12-10T21:10:00.000Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.dualcontrol, "failed");
    assert.equal(mails.length, 0);
    const stored = JSON.parse((await fs.readFile(path.join(dir, FORMULA_JON_LEADS_FILE), "utf8")).trim()) as {
      dualcontrol?: string;
      phone?: string;
    };
    assert.equal(stored.phone, "+447700900687");
    assert.match(errors.join("\n"), /formula-jon/);
    assert.match(errors.join("\n"), /500/);
    assert.doesNotMatch(errors.join("\n"), /secret-form-key/);
  } finally {
    spy.mock.restore();
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an Amber call does not post to DualControl", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amber-dc-"));
  const restore = useEnv({
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/mail",
    NOTIFY_TO_EMAIL: "grant@example.com",
    ADI_DUALCONTROL_FORM_KEY: "adi-form-key",
    ADI_DUALCONTROL_API_BASE: "https://example.test/api",
    FORMULA_JON_TWILIO_NUMBER: FJ_NUMBER,
    FORMULA_JON_DUALCONTROL_FORM_KEY: "voice-form-key",
    SMTP_HOST: undefined,
  });
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const ws = fakeSocket();

  try {
    joinCall(
      { callId: "amber-no-dc", to: "<sip:+442081941993@sip.voice.x.ai>", from: "<sip:+447700900687@pstn.twilio.com>" },
      { connect: () => ws as unknown as WebSocket, now: () => new Date("2026-12-10T12:00:00.000Z"), lookupMemory: async () => undefined },
    );
    ws.emit("open");
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "tool-amber",
          name: "save_lead",
          arguments: JSON.stringify({ name: "Jane Smith", phone: "07700 900687", interest: "website" }),
        }),
      ),
    );
    await waitFor(() => urls.includes("https://example.test/mail"));
    assert.equal(urls.some((url) => url.includes("/public/enquiries/")), false);
    const lead = await fs.readFile(path.join(dir, "dss/leads.jsonl"), "utf8");
    assert.match(lead, /Jane Smith/);
    assert.equal(lead.includes("dualcontrol"), false);
    await assert.rejects(fs.access(path.join(dir, FORMULA_JON_LEADS_FILE)));
  } finally {
    globalThis.fetch = original;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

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

async function waitFor(pred: () => boolean): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 2000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
