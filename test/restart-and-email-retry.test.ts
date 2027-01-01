import assert from "node:assert/strict";
import test from "node:test";
import { endCallsForShutdown, joinCall } from "../src/call-session.js";
import { publishCallSummary } from "../src/call-summary.js";
import { dispatchUsageAlerts } from "../src/receptionist/calls/usage.js";
import { emailLeads } from "../src/receptionist/leads/handoff.js";

/** Records what would be written, so no database is needed. */
function fakePool() {
  const queued: Array<{ to: string }> = [];
  const other: string[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("email_outbox")) queued.push(JSON.parse(String(params[0])) as { to: string });
      else other.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as never;
  return { pool, queued, other };
}

/** Resend refuses every address that contains "bad". */
async function withFailingResend(run: () => Promise<void>): Promise<void> {
  const realFetch = globalThis.fetch;
  const key = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "test-key";
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) =>
    new Response("{}", { status: String(init?.body).includes("bad@") ? 500 : 200 })) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = key;
  }
}

test("a new call email is queued only for the address that failed", async () => {
  const { pool, queued } = fakePool();
  await withFailingResend(() =>
    emailLeads(pool, {
      leadIds: ["lead-1"],
      clientId: "client-1",
      recipients: ["good@example.co.uk", "bad@example.co.uk"],
      subject: "New call received",
      text: "Details",
    }),
  );
  assert.deepEqual(queued.map((mail) => mail.to), ["bad@example.co.uk"]);
});

test("a failed call summary email is handed back to be queued", async () => {
  const failed: Array<{ to?: string; subject: string }> = [];
  await withFailingResend(() =>
    publishCallSummary(
      { callId: "call-retry", startedAt: new Date(), endedAt: new Date(), lines: [], tools: [] },
      {
        notifyTo: "bad@example.co.uk",
        mailBusiness: "receptionist",
        persist: async () => {},
        summarise: async () => ({ summary: "A caller rang.", source: "fallback" }),
        onEmailFailed: async (mail) => void failed.push(mail),
      },
    ),
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.to, "bad@example.co.uk");
});

test("a failed minutes warning is queued", async () => {
  const { pool, queued } = fakePool();
  await dispatchUsageAlerts(
    {
      applied: true,
      eighty: true,
      cap: false,
      spendingLimit: false,
      trialCard: false,
      usedMinutes: 80,
      consumedMinutes: 80,
      remainingMinutes: 20,
      overageMinutes: 0,
      overagePence: 0,
      overageRatePence: 20,
    },
    {
      schoolName: "Test School",
      schoolEmails: ["school@example.co.uk"],
      now: new Date(),
      pool,
      send: async () => {
        throw new Error("provider down");
      },
    },
  );
  assert.deepEqual(queued.map((mail) => mail.to), ["school@example.co.uk"]);
});

test("a restart ends a running call and does its end-of-call work", async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const hungUp: string[] = [];
  let processed = false;
  joinCall(
    { callId: "call-restart" },
    {
      connect: (() => ({
        readyState: 1,
        send() {},
        close: () => setTimeout(() => listeners.get("close")?.(1000, Buffer.from("")), 5),
        terminate() {},
        on: (event: string, listener: (...args: unknown[]) => void) => void listeners.set(event, listener),
      })) as never,
      profile: {
        speakerLabel: "Amber",
        voice: "eve",
        tools: [],
        keyterms: [],
        replace: {},
        lookupMemory: async () => undefined,
        buildInstructions: () => "",
        buildGreeting: () => "",
        handleTool: async () => ({}),
        hangup: async (callId: string) => void hungUp.push(callId),
        onClose: async () => {
          processed = true;
        },
      } as never,
    },
  );
  await endCallsForShutdown(20, 1000);
  assert.deepEqual(hungUp, ["call-restart"]);
  assert.equal(processed, true);
});
