import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { leadDetails } from "../../src/receptionist/calls/session.js";
import { CLIENT_TOOLS } from "../../src/receptionist/calls/tools.js";
import { urgentPush } from "../../src/receptionist/calls/urgency.js";
import { renderCallNotificationEmail } from "../../src/receptionist/companion/email.js";
import { sendClientPush } from "../../src/receptionist/companion/push.js";
import { limitedInstructions } from "../../src/receptionist/script/limited.js";
import { instructionsForCall } from "../../src/receptionist/script/render.js";
import { sampleFacts } from "../helpers/facts.js";

test("urgency is stored only when it is a listed value", () => {
  assert.equal(leadDetails({ urgency: "urgent_today", call_category: "existing_pupil_urgent" }).urgency, "urgent_today");
  const junk = leadDetails({ urgency: "panic", call_category: "vip" });
  assert.ok(!("urgency" in junk) && !("call_category" in junk));
});

test("the three message tools offer urgency without requiring it", () => {
  for (const name of ["save_lead", "book_callback", "leave_message"]) {
    const tool = CLIENT_TOOLS.find((item) => item.name === name)!;
    assert.ok("urgency" in (tool.parameters.properties as object), name);
    assert.ok(!(tool.parameters.required as string[]).includes("urgency"));
  }
});

test("every call is told how to handle a pupil with a problem today", () => {
  const script = instructionsForCall({ base: "Base", facts: sampleFacts(), now: new Date(), bankHolidays: false });
  assert.match(script, /urgent_today/);
  assert.match(limitedInstructions("Alpha", "Amber"), /urgent_today/);
});

test("an urgent alert is high priority on the urgent channel, and respects the push switch", async () => {
  const bodies: Array<Array<Record<string, unknown>>> = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const pool = (enabled: boolean) =>
    ({
      query: async (sql: string) => ({
        rows: sql.includes("push_notifications_enabled")
          ? [{ push_notifications_enabled: enabled }]
          : [{ expo_push_token: "ExponentPushToken[x]" }],
      }),
    }) as unknown as pg.Pool;

  assert.deepEqual(await sendClientPush(pool(false), "c", urgentPush("Jo", "Running late"), fetchImpl), { sent: 0 });
  assert.deepEqual(await sendClientPush(pool(true), "c", urgentPush("Jo", "Running late"), fetchImpl), { sent: 1 });
  assert.equal(bodies[0][0].priority, "high");
  assert.equal(bodies[0][0].channelId, "urgent-calls");
  assert.equal(bodies[0][0].title, "Urgent: pupil message for today");
  assert.equal(bodies[0][0].body, "Jo — Running late");
});

test("the urgent email is marked in the subject and the Needs you card", () => {
  const base = {
    receptionistName: "Amber",
    schoolName: "Alpha",
    needsYouHeadline: "Call back",
    needsYouSummary: "A pupil rang.",
    phoneNumber: "07700900001",
    callReason: "General",
    startedAt: new Date(),
    summaryHeadline: "Message",
    summaryBody: "Late.",
    openInAmberUrl: "https://example.test/a",
    viewCallUrl: "https://example.test/b",
  };
  const urgent = renderCallNotificationEmail({ ...base, urgent: true });
  assert.ok(urgent.subject.startsWith("[URGENT TODAY] "));
  assert.ok(urgent.html.includes("URGENT TODAY"));
  assert.ok(!renderCallNotificationEmail(base).subject.includes("URGENT"));
});
