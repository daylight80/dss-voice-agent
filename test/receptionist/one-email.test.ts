import assert from "node:assert/strict";
import test from "node:test";
import { joinClientCall } from "../../src/receptionist/calls/session.js";
import { getClient, insertClient, type ApprovedScript } from "../../src/receptionist/clients/repo.js";
import { sampleFacts } from "../helpers/facts.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

// Tuesday 10:00 London in winter: inside the sample opening hours.
const OPEN = new Date("2026-01-06T10:00:00.000Z");

type Email = { to: string; subject: string; text: string; html: string };
type Tool = [name: string, args: Record<string, unknown>];

const PAT = { name: "Pat Jones", phone: "07700900002", consent_to_contact: true };

test("one call sends the school one email, with every saved detail, when the call ends", { skip: databaseSkip }, async () => {
  const { during, emails, saved } = await call([
    ["save_lead", { ...PAT, area: "Reigate", transmission: "manual" }],
    // The caller corrects the gearbox and asks to be rung back: still one person, one email.
    ["book_callback", { ...PAT, preferred_time: "after 5pm", transmission: "automatic" }],
  ]);
  assert.equal(during, 0, "nothing is emailed during the call");
  assert.equal(emails.length, 1);
  const [email] = emails;
  assert.equal(email!.subject, "New call received: +447700900002");
  for (const body of [email!.text, email!.html]) {
    for (const said of ["Pat Jones", "Automatic", "They asked about lessons.", "+447700900002"]) assert.ok(body.includes(said), said);
    assert.ok(!body.includes("Manual"));
  }
  assert.match(email!.text, /New callback for Alpha Driving School\./);
  assert.match(email!.text, /Area: Reigate/);
  assert.match(email!.text, /Preferred time: after 5pm/);
  assert.equal(saved.length, 2);
  assert.ok(saved.every((lead) => lead.emailed_at));
});

test("two different people saved on one call are both in the one email", { skip: databaseSkip }, async () => {
  const { emails } = await call([
    ["save_lead", { ...PAT, interest: "Lessons" }],
    ["leave_message", { name: "Jo Smith", message: "Running late for 3pm", urgency: "urgent_today" }],
  ]);
  assert.equal(emails.length, 1);
  assert.ok(emails[0]!.subject.startsWith("[URGENT TODAY] "));
  assert.match(emails[0]!.text, /Name: Pat Jones/);
  assert.match(emails[0]!.text, /Name: Jo Smith/);
  assert.match(emails[0]!.text, /Running late for 3pm/);
});

test("a failed send is retried, and a call with nothing saved still gets its one summary", { skip: databaseSkip }, async () => {
  const retried = await call([["save_lead", PAT]], { failFirst: true });
  assert.equal(retried.emails.length, 2, "one refused attempt, then the same email accepted");
  assert.equal(retried.emails[0]!.subject, retried.emails[1]!.subject);
  assert.ok(retried.saved[0]!.emailed_at);

  const hangup = await call([]);
  assert.equal(hangup.emails.length, 1);
});

test("DualControl gets one post per person, with the final details, when the call ends", { skip: databaseSkip }, async () => {
  const { postedDuring, posts, saved } = await call([
    ["save_lead", { ...PAT, transmission: "manual" }],
    ["book_callback", { name: "Pat Jones", phone: "07700900002", transmission: "automatic", preferred_time: "after 5pm" }],
    ["save_lead", { ...PAT, name: "Sam Jones" }],
  ]);
  assert.equal(postedDuring, 0, "nothing is posted during the call");
  assert.deepEqual(posts.map((post) => post.name), ["Pat Jones", "Sam Jones"]);
  assert.equal(posts[0]!.transmission, "Automatic");
  assert.equal(saved.filter((lead) => lead.dualcontrol_status === "sent").length, 2);
});

test("a caller who withdraws consent later in the call is not posted to DualControl", { skip: databaseSkip }, async () => {
  const { posts, emails } = await call([
    ["save_lead", PAT],
    ["save_lead", { ...PAT, consent_to_contact: false }],
  ]);
  assert.equal(posts.length, 0);
  assert.match(emails[0]!.text, /Happy to be contacted: No/);
});

// ---- helpers

async function call(tools: Tool[], options: { failFirst?: boolean } = {}) {
  const emails: Email[] = [];
  let during = 0;
  const posts: Array<Record<string, string>> = [];
  let postedDuring = 0;
  let saved: Array<{ emailed_at: Date | null; dualcontrol_status: string }> = [];
  const realFetch = globalThis.fetch;
  const savedWebhook = process.env.EMAIL_WEBHOOK_URL;
  process.env.EMAIL_WEBHOOK_URL = "https://example.test/email";
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/public/enquiries/")) posts.push(JSON.parse(String(init?.body)) as Record<string, string>);
    if (String(url) !== "https://example.test/email") return new Response("{}", { status: 200 });
    emails.push(JSON.parse(String(init?.body)) as Email);
    return new Response("{}", { status: options.failFirst && emails.length === 1 ? 500 : 200 });
  }) as typeof fetch;
  try {
    await withSchema(async (pool) => {
      const facts = sampleFacts({ school_name: "Alpha Driving School", notify_emails: ["sam@alpha.test"] });
      const id = await insertClient(pool, {
        plan: "entry",
        contactEmail: facts.contact_email,
        schoolName: facts.school_name,
        notifyEmails: facts.notify_emails,
      });
      const encryptionKey = testEncryptionKey();
      await pool.query(
        "update clients set status = 'active', dualcontrol_linked = true, dualcontrol_form_key_enc = $2 where id = $1",
        [id, encryptSecret("abcd1234efgh", encryptionKey)],
      );
      const client = await getClient(pool, id);
      assert.ok(client);
      const script: ApprovedScript = { version: 1, greeting: "Hello", instructions: "Base", keyterms: [], facts };
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const emit = (event: string, ...args: unknown[]) => listeners.get(event)?.forEach((listener) => listener(...args));
      const socket = {
        readyState: 1,
        send() {},
        on: (event: string, listener: (...args: unknown[]) => void) =>
          void listeners.set(event, [...(listeners.get(event) ?? []), listener]),
      };
      joinClientCall(
        { callId: `one-email-${id}`, from: "sip:+447700900001@example.test", to: "sip:+441737000111@sip.voice.x.ai" },
        {
          pool,
          client,
          facts,
          script,
          toE164: "+441737000111",
          isTest: false,
          now: () => OPEN,
          encryptionKey,
          connect: (() => socket) as unknown as NonNullable<Parameters<typeof joinClientCall>[1]["connect"]>,
          summarise: async () => ({ summary: "They asked about lessons.", source: "model" }),
        },
      );
      emit("open");
      await settle();
      for (const [index, [name, args]] of tools.entries()) {
        emit(
          "message",
          Buffer.from(
            JSON.stringify({ type: "response.function_call_arguments.done", call_id: `t${index}`, name, arguments: JSON.stringify(args) }),
          ),
        );
        await settle(300);
      }
      during = emails.length;
      postedDuring = posts.length;
      emit("close", 1000, Buffer.from(""));
      await settle(800);
      saved = (await pool.query<{ emailed_at: Date | null; dualcontrol_status: string }>("select emailed_at, dualcontrol_status from leads where client_id = $1", [id])).rows;
    });
  } finally {
    globalThis.fetch = realFetch;
    if (savedWebhook === undefined) delete process.env.EMAIL_WEBHOOK_URL;
    else process.env.EMAIL_WEBHOOK_URL = savedWebhook;
  }
  return { during, emails, posts, postedDuring, saved };
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
