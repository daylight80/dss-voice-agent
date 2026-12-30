import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { joinClientCall } from "../../src/receptionist/calls/session.js";
import { getClient, insertClient, type ApprovedScript } from "../../src/receptionist/clients/repo.js";
import { sampleFacts } from "../helpers/facts.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

// Tuesday 10:00 London in winter: inside the sample opening hours.
const OPEN = new Date("2026-01-06T10:00:00.000Z");

test("on a real call, only the urgent message buzzes the phone for a declined out of area caller", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const encryptionKey = testEncryptionKey();
    const id = await seedSchool(pool);
    await pool.query(
      "update clients set email_notifications_enabled = false, push_notifications_enabled = true, availability_override = 'on_lesson' where id = $1",
      [id],
    );
    await pool.query("insert into client_push_tokens (client_id, expo_push_token, platform) values ($1, 'ExponentPushToken[x]', 'android')", [id]);
    const pushes: Array<Record<string, unknown>> = [];
    const enquiries: Array<Record<string, string>> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes("/public/enquiries/")) enquiries.push(JSON.parse(String(init?.body)) as Record<string, string>);
      if (String(url).includes("exp.host")) pushes.push(...(JSON.parse(String(init?.body)) as Array<Record<string, unknown>>));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    await pool.query("update clients set dualcontrol_linked = true, dualcontrol_form_key_enc = $2 where id = $1", [
      id,
      encryptSecret("abcd1234efgh", encryptionKey),
    ]);
    const client = await getClient(pool, id);
    assert.ok(client);
    const facts = { ...sampleFacts(), covered_postcodes: ["SM1"], out_of_area_policy: "polite_decline" as const };
    const script: ApprovedScript = { version: 1, greeting: "Hello", instructions: "Base", keyterms: [], facts };
    const socket = fakeSocket();
    joinClientCall(
      { callId: "adi-call", from: "sip:+447700900001@example.test", to: "sip:+441737000111@sip.voice.x.ai" },
      {
        pool,
        client,
        facts,
        script,
        toE164: "+441737000111",
        isTest: false,
        now: () => OPEN,
        fetchImpl,
        encryptionKey,
        connect: (() => socket) as unknown as NonNullable<Parameters<typeof joinClientCall>[1]["connect"]>,
        summarise: async () => ({ summary: "A short call.", source: "fallback" }),
      },
    );
    socket.emit("open");
    await settle();

    const tool = async (callId: string, name: string, args: Record<string, unknown>) => {
      socket.emit(
        "message",
        Buffer.from(JSON.stringify({ type: "response.function_call_arguments.done", call_id: callId, name, arguments: JSON.stringify(args) })),
      );
      await settle(300);
    };

    await tool("t1", "save_lead", { name: "Far Away", phone: "07700900002", consent_to_contact: true, postcode: "LS1 4AB", transmission: "automatic", test_date: "2027-03-14", preferred_days: "weekends" });
    assert.equal(pushes.length, 0);
    await tool("t2", "leave_message", { name: "Jo", message: "Running late for 3pm", urgency: "urgent_today" });
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].priority, "high");
    assert.equal(pushes[0].channelId, "urgent-calls");

    const leads = await pool.query<{ details: Record<string, unknown> }>("select details from leads where client_id = $1 order by created_at", [id]);
    assert.equal(leads.rows[0].details.out_of_area, true);
    assert.equal(leads.rows[1].details.urgency, "urgent_today");

    await tool("t3", "save_lead", { name: "Sam Urgent", phone: "07700900003", consent_to_contact: true, urgency: "urgent_today", message: "Test is tomorrow" });
    socket.emit("close", 1000, Buffer.from(""));
    await settle(200);
    // DualControl is posted when the call ends.
    assert.equal(enquiries.length, 2);
    assert.equal(enquiries[0].postcode, "LS1 4AB");
    assert.equal(enquiries[0].transmission, "Automatic");
    assert.equal(enquiries[0].availability, "weekends");
    assert.match(enquiries[0].message, /Test date: 2027-03-14/);
    assert.equal(enquiries[0].source, "ai_receptionist");
    assert.match(enquiries[1].message, /^Via AI Call Assist\. .*URGENT TODAY\. /);
    assert.equal(enquiries[1].source, "ai_receptionist");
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

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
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

