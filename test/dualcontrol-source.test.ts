/**
 * Every enquiry forwarded to DualControl carries source "ai_receptionist" as its last field, and nothing else about the
 * body changes. The expected bodies are compared as the exact bytes sent; apart from `source` they were checked against
 * the code before the field was added. No database is needed.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type pg from "pg";
import { saveAdiEnquiry } from "../src/adi-enquiry.js";
import { finishFormulaJonCall, handleFormulaJonTool } from "../src/formula-jon-call.js";
import { encryptSecret } from "../src/receptionist/db/crypto.js";
import { handoffLead } from "../src/receptionist/leads/handoff.js";

const TAG = { source: "ai_receptionist" };
const FIXED = { consent: "Happy to be contacted", company_website: "" };

type Post = { url: string; raw: string };

async function withFakes(env: Record<string, string>, status: number | "offline", run: (posts: Post[], errors: string[]) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dc-source-"));
  const values: Record<string, string | undefined> = {
    DATA_DIR: dir,
    EMAIL_WEBHOOK_URL: "https://example.test/mail",
    NOTIFY_TO_EMAIL: "owner@example.com",
    ADI_DUALCONTROL_API_BASE: "https://example.test/api",
    DUALCONTROL_API_BASE: "https://example.test/school-api",
    ADI_DUALCONTROL_FORM_KEY: "adi-form-key",
    FORMULA_JON_DUALCONTROL_FORM_KEY: undefined,
    SMTP_HOST: undefined,
    ...env,
  };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const set = (entries: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  set(values);
  const posts: Post[] = [];
  const errors: string[] = [];
  const spy = test.mock.method(console, "error", (...args: unknown[]) => errors.push(args.map(String).join(" ")));
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes("/public/enquiries/")) return new Response("ok", { status: 200 });
    posts.push({ url: String(url), raw: String(init?.body) });
    if (status === "offline") throw new Error("network down");
    return new Response("ok", { status });
  }) as typeof fetch;
  try {
    await run(posts, errors);
  } finally {
    spy.mock.restore();
    globalThis.fetch = original;
    set(previous);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** The exact bytes: the body as it was, then `source`. */
function sent(posts: Post[], expected: Record<string, string>): void {
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.raw, JSON.stringify({ ...expected, ...TAG }));
}

const chat = (args: Record<string, unknown>) =>
  saveAdiEnquiry({
    tool: "save_lead",
    conversationId: "44444444-4444-4444-8444-444444444444",
    now: new Date("2026-11-14T10:00:00.000Z"),
    args,
  });

const call = async (args: Record<string, unknown>) => {
  const input = {
    callId: "call-source",
    name: "save_enquiry",
    args: { consent_to_store: true, ...args },
    callerNumber: "+447700900687",
    now: new Date("2026-12-10T12:00:00.000Z"),
  };
  await finishFormulaJonCall(input.callId, [{ name: input.name, args: input.args, result: await handleFormulaJonTool(input), at: input.now.toISOString() }]);
};

test("website chat: a name and number only", async () => {
  await withFakes({}, 201, async (posts) => {
    await chat({ name: "Alex Patel", phone: "07790 333444" });
    sent(posts, { name: "Alex Patel", phone: "07790 333444", email: "", message: "Via ADI website chat", ...FIXED });
  });
});

test("website chat: every detail, extra spaces, punctuation and accents", async () => {
  await withFakes({}, 201, async (posts) => {
    await chat({
      name: "  Zoë   O'Brien ",
      phone: " 07790 333444 ",
      email: " zoe@example.com ",
      lesson_type: "manual",
      pickup_postcode: " sm5   4nq ",
      lesson_availability: "Weekday   evenings",
      theory_passed: "booked",
      preferred_time: "after  5pm",
      interest: "Test prep",
      notes: "Nervous;  very\nnervous!",
      message: "Café pick-up?",
    });
    sent(posts, {
      name: "Zoë O'Brien",
      phone: "07790 333444",
      email: "",
      message: "Via ADI website chat. Email: zoe@example.com. Callback: after 5pm. Test prep. Nervous; very nervous!. Café pick-up?",
      ...FIXED,
      postcode: "SM5 4NQ",
      availability: "Weekday evenings",
      theory_test: "Booked",
      transmission: "Manual",
    });
  });
});

test("website chat: a long message is still cut at 1,000 characters", async () => {
  await withFakes({}, 201, async (posts) => {
    await chat({ name: "Alex Patel", phone: "07790 333444", message: "é".repeat(1200) });
    const message = `Via ADI website chat. ${"é".repeat(978)}`;
    assert.equal(message.length, 1000);
    sent(posts, { name: "Alex Patel", phone: "07790 333444", email: "", message, ...FIXED });
  });
});

for (const [label, env, key] of [
  ["its own form key", { FORMULA_JON_DUALCONTROL_FORM_KEY: "voice-form-key" }, "voice-form-key"],
  ["the fallback key", {}, "adi-form-key"],
] as const) {
  test(`Formula Jon phone call, ${label}`, async () => {
    const phone = "+447700900687";
    for (const [args, message] of [
      [{ name: "Priya Shah" }, "Phone (AI receptionist)"],
      [{ name: "Priya Shah", message: "Nervous about roundabouts" }, "Phone (AI receptionist). Nervous about roundabouts"],
      [{ name: "Priya Shah", message: `Zoë,  again!\n${"a".repeat(1200)}` }, `Phone (AI receptionist). Zoë, again! ${"a".repeat(963)}`],
    ] as const) {
      await withFakes({ ...env }, 201, async (posts) => {
        await call({ ...args });
        assert.equal(posts[0]?.url, `https://example.test/api/public/enquiries/${key}`);
        sent(posts, { name: "Priya Shah", phone, email: "", message, ...FIXED });
      });
    }
  });
}

async function school(
  input: { consent?: boolean; enquiry?: Record<string, string> },
  status: number | "offline",
  check: (posts: Post[], stored: unknown, errors: string[]) => void,
) {
  await withFakes({}, status, async (posts, errors) => {
    const encryptionKey = Buffer.alloc(32, 7);
    let stored: unknown;
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes("dualcontrol_status")) stored = params[2];
        return { rows: [] };
      },
    } as unknown as pg.Pool;
    await handoffLead(pool, {
      leadId: "lead-1",
      clientId: "client-1",
      school: "Alpha School",
      recipients: [],
      subject: "New enquiry",
      text: "New enquiry",
      name: "Pat Jones",
      phone: "07700900123",
      consent: input.consent ?? true,
      linked: true,
      keyCipher: encryptSecret("SchoolKey1", encryptionKey),
      encryptionKey,
      ...(input.enquiry ? { enquiry: input.enquiry } : {}),
    });
    check(posts, stored, errors);
  });
}

const PAT = { name: "Pat Jones", phone: "07700900123", email: "" };

test("AI Call Assist: a name and number only, a normal enquiry and an urgent one", async () => {
  await school({}, 201, (posts, stored) => {
    assert.equal(posts[0]?.url, "https://example.test/school-api/public/enquiries/SchoolKey1");
    sent(posts, { ...PAT, message: "Via AI Call Assist. Phone enquiry", ...FIXED });
    assert.equal(stored, "sent");
  });
  await school({ enquiry: { message: "Area: Sutton.  Wants  an automatic", interest: "Lessons" } }, 201, (posts) =>
    sent(posts, { ...PAT, message: "Via AI Call Assist. Lessons. Area: Sutton. Wants an automatic", ...FIXED }),
  );
  await school({ enquiry: { message: "URGENT TODAY. Zoë is running late!" } }, 201, (posts) =>
    sent(posts, { ...PAT, message: "Via AI Call Assist. URGENT TODAY. Zoë is running late!", ...FIXED }),
  );
  await school({ enquiry: { message: "b".repeat(1200) } }, 201, (posts) =>
    sent(posts, { ...PAT, message: `Via AI Call Assist. ${"b".repeat(980)}`, ...FIXED }),
  );
});

test("no consent posts nothing, and a failure is recorded once without a retry or the key", async () => {
  await school({ consent: false }, 201, (posts, stored) => {
    assert.equal(posts.length, 0);
    assert.equal(stored, "skipped");
  });
  for (const status of [500, "offline"] as const) {
    await school({}, status, (posts, stored, errors) => {
      assert.equal(posts.length, 1);
      assert.equal(stored, "failed");
      assert.doesNotMatch(errors.join("\n"), /SchoolKey1/);
    });
    await withFakes({}, status, async (posts, errors) => {
      await chat({ name: "Alex Patel", phone: "07790 333444" });
      assert.equal(posts.length, 1);
      assert.doesNotMatch(errors.join("\n"), /adi-form-key/);
    });
  }
});
