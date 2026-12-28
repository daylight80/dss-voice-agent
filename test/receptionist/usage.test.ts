import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type WebSocket from "ws";
import { createApp } from "../../src/index.js";
import { insertClient, insertClientNumber, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { withTransaction } from "../../src/receptionist/db/pool.js";
import { renderClientScript } from "../../src/receptionist/script/render.js";
import { LIMITED_CALL_SECONDS } from "../../src/receptionist/script/limited.js";
import type { PlanKey } from "../../src/receptionist/plans.js";
import { PLANS } from "../../src/receptionist/plans.js";
import type { UsageMail } from "../../src/receptionist/calls/usage.js";
import {
  answerModeForClient,
  applyCallUsage,
  dispatchUsageAlerts,
  openUsagePeriod,
  prepareOverageCharge,
  recordTopup,
  sendTopupExpiryReminders,
} from "../../src/receptionist/calls/usage.js";
import { getClient } from "../../src/receptionist/clients/repo.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import type pg from "pg";

const DAY = 24 * 60 * 60 * 1000;

test("allowance is used before top-ups, oldest pack first, and expired packs are skipped", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const clientId = await school(pool, "entry");
    const start = new Date("2026-01-01T00:00:00.000Z");
    await openUsagePeriod(pool, {
      clientId,
      periodStart: start,
      periodEnd: new Date("2026-02-01T00:00:00.000Z"),
      allowanceMinutes: 10,
    });
    const purchased = new Date("2026-01-02T00:00:00.000Z");
    await recordTopup(pool, {
      clientId,
      plan: "entry",
      minutes: 50,
      purchasedAt: purchased,
      stripeCheckoutSessionId: "topup-older",
    });
    await recordTopup(pool, {
      clientId,
      plan: "entry",
      minutes: 50,
      purchasedAt: new Date("2026-01-03T00:00:00.000Z"),
      stripeCheckoutSessionId: "topup-newer",
    });
    await draw(pool, clientId, 15, new Date("2026-01-10T00:00:00.000Z"));
    const packs = await pool.query<{ stripe_checkout_session_id: string; minutes_remaining: number }>(
      "select stripe_checkout_session_id, minutes_remaining from topups order by purchased_at",
    );
    assert.equal(packs.rows[0].minutes_remaining, 45);
    assert.equal(packs.rows[1].minutes_remaining, 50);
    const period = await pool.query<{ used_minutes: number; overage_minutes: number }>(
      "select used_minutes, overage_minutes from usage_periods",
    );
    assert.equal(period.rows[0].used_minutes, 10);
    assert.equal(period.rows[0].overage_minutes, 0);

    const again = await recordAndDrawFullyUsed(pool, clientId);
    assert.equal(again, 0);
  });
});

test("a top-up lasts until 90 days and carries into the next period", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const clientId = await school(pool, "entry");
    const purchased = new Date("2026-01-01T00:00:00.000Z");
    await openUsagePeriod(pool, {
      clientId,
      periodStart: purchased,
      periodEnd: new Date("2027-01-01T00:00:00.000Z"),
      allowanceMinutes: 0,
    });
    await recordTopup(pool, {
      clientId,
      plan: "entry",
      minutes: 50,
      purchasedAt: purchased,
      stripeCheckoutSessionId: "topup-expiry",
    });
    const stored = await pool.query<{ expires_at: Date; price_pence: number }>(
      "select expires_at, price_pence from topups where stripe_checkout_session_id = 'topup-expiry'",
    );
    assert.equal(stored.rows[0].price_pence, 1500);
    assert.equal(stored.rows[0].expires_at.toISOString(), new Date(purchased.getTime() + 90 * DAY).toISOString());

    await draw(pool, clientId, 10, new Date(purchased.getTime() + 89 * DAY));
    assert.equal(await remaining(pool, "topup-expiry"), 40);
    await draw(pool, clientId, 10, new Date(purchased.getTime() + 90 * DAY));
    assert.equal(await remaining(pool, "topup-expiry"), 40);
    await draw(pool, clientId, 10, new Date(purchased.getTime() + 91 * DAY));
    assert.equal(await remaining(pool, "topup-expiry"), 40);
    const over = await pool.query<{ overage_minutes: number }>("select overage_minutes from usage_periods");
    assert.equal(over.rows[0].overage_minutes, 20);

    const carried = await school(pool, "plan200");
    await openUsagePeriod(pool, {
      clientId: carried,
      periodStart: new Date("2026-01-01T00:00:00.000Z"),
      periodEnd: new Date("2026-02-01T00:00:00.000Z"),
      allowanceMinutes: 0,
    });
    await openUsagePeriod(pool, {
      clientId: carried,
      periodStart: new Date("2026-02-01T00:00:00.000Z"),
      periodEnd: new Date("2026-03-01T00:00:00.000Z"),
      allowanceMinutes: 0,
    });
    await recordTopup(pool, {
      clientId: carried,
      plan: "plan200",
      minutes: 50,
      purchasedAt: new Date("2026-01-15T00:00:00.000Z"),
      stripeCheckoutSessionId: "topup-carry",
    });
    await draw(pool, carried, 12, new Date("2026-02-10T00:00:00.000Z"));
    assert.equal(await remaining(pool, "topup-carry"), 38);
    const price = await pool.query<{ price_pence: number }>(
      "select price_pence from topups where stripe_checkout_session_id = 'topup-carry'",
    );
    assert.equal(price.rows[0].price_pence, 1250);
  });
});

test("overage is priced by plan, and a spending limit stops the next full script", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    for (const plan of ["entry", "plan200", "plan300"] as const) {
      const clientId = await school(pool, plan);
      await openUsagePeriod(pool, {
        clientId,
        periodStart: new Date("2026-03-01T00:00:00.000Z"),
        periodEnd: new Date("2026-04-01T00:00:00.000Z"),
        allowanceMinutes: 0,
      });
      await draw(pool, clientId, 2, new Date("2026-03-02T00:00:00.000Z"));
      const row = await pool.query<{ overage_pence: number }>(
        "select overage_pence from usage_periods where client_id = $1",
        [clientId],
      );
      assert.equal(row.rows[0].overage_pence, 2 * PLANS[plan].overagePence, plan);
    }

    const limited = await school(pool, "entry", { spendingLimitPence: 100 });
    await openUsagePeriod(pool, {
      clientId: limited,
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      allowanceMinutes: 0,
    });
    const client = await getClient(pool, limited);
    assert.ok(client);
    assert.equal(await answerModeForClient(pool, client, new Date("2026-03-02T00:00:00.000Z")), "full");
    const mails: UsageMail[] = [];
    const alerts = await draw(pool, limited, 4, new Date("2026-03-02T00:00:00.000Z"));
    await dispatchUsageAlerts(alerts, {
      schoolName: "Alpha Driving School",
      schoolEmails: ["sam@alpha.test"],
      now: new Date("2026-03-02T00:00:00.000Z"),
      send: async (message) => {
        mails.push(message);
      },
    });
    assert.equal(alerts.spendingLimit, true);
    assert.match(mails[0]?.subject ?? "", /spending limit/);
    const after = await getClient(pool, limited);
    assert.ok(after);
    assert.equal(await answerModeForClient(pool, after, new Date("2026-03-03T00:00:00.000Z")), "limited");

    const open = await school(pool, "entry");
    await openUsagePeriod(pool, {
      clientId: open,
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      allowanceMinutes: 0,
    });
    await draw(pool, open, 4, new Date("2026-03-02T00:00:00.000Z"));
    const still = await getClient(pool, open);
    assert.ok(still);
    assert.equal(await answerModeForClient(pool, still, new Date("2026-03-03T00:00:00.000Z")), "full");

    const charge = await prepareOverageCharge(
      pool,
      (await pool.query<{ id: string }>("select id from usage_periods where client_id = $1", [open])).rows[0].id,
    );
    assert.equal(charge.method, "unbilled_next_invoice");
    assert.equal(charge.overagePence, 4 * 30);
  });
});

test("£0 means no overage, and a limit that is not a whole pound is rejected", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const capped = await school(pool, "entry", { spendingLimitPence: 0 });
    await openUsagePeriod(pool, {
      clientId: capped,
      periodStart: new Date("2026-05-01T00:00:00.000Z"),
      periodEnd: new Date("2026-06-01T00:00:00.000Z"),
      allowanceMinutes: 2,
    });
    const before = await getClient(pool, capped);
    assert.ok(before);
    assert.equal(await answerModeForClient(pool, before, new Date("2026-05-02T00:00:00.000Z")), "full");
    const within = await draw(pool, capped, 2, new Date("2026-05-02T00:00:00.000Z"));
    assert.equal(within.spendingLimit, false);
    assert.equal(within.overagePence, 0);
    const crossed = await draw(pool, capped, 3, new Date("2026-05-03T00:00:00.000Z"));
    assert.equal(crossed.spendingLimit, true);
    assert.equal(crossed.overageMinutes, 0);
    assert.equal(crossed.overagePence, 0);
    const after = await getClient(pool, capped);
    assert.ok(after);
    assert.equal(await answerModeForClient(pool, after, new Date("2026-05-04T00:00:00.000Z")), "limited");

    await assert.rejects(
      () => school(pool, "entry", { spendingLimitPence: 150 }),
      /whole number of pounds/,
    );
    await assert.rejects(
      () => school(pool, "entry", { spendingLimitPence: 10_100 }),
      /whole number of pounds/,
    );
  });
});

test("a trial stops at 30 minutes, and 80% and 100% emails are sent once", { skip: databaseSkip }, async () => {
  const previousGrant = process.env.NOTIFY_TO_EMAIL;
  process.env.NOTIFY_TO_EMAIL = "grant@example.com";
  try {
  await withSchema(async (pool) => {
    const trial = await school(pool, "entry", { trialEndsAt: new Date("2026-05-01T00:00:00.000Z") });
    await openUsagePeriod(pool, {
      clientId: trial,
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      periodEnd: new Date("2026-04-08T00:00:00.000Z"),
      allowanceMinutes: 30,
    });
    const mails: UsageMail[] = [];
    const send = async (message: UsageMail) => {
      mails.push(message);
    };
    const first = await draw(pool, trial, 24, new Date("2026-04-02T00:00:00.000Z"), true);
    await dispatchUsageAlerts(first, { schoolName: "Alpha Driving School", schoolEmails: ["sam@alpha.test"], now: new Date(), send });
    assert.equal(first.eighty, true);
    assert.equal(first.trialCard, false);
    const second = await draw(pool, trial, 10, new Date("2026-04-03T00:00:00.000Z"), true);
    await dispatchUsageAlerts(second, { schoolName: "Alpha Driving School", schoolEmails: ["sam@alpha.test"], now: new Date(), send });
    assert.equal(second.trialCard, true);
    assert.equal(second.overageMinutes, 0);
    const used = await pool.query<{ used_minutes: number; overage_pence: number }>(
      "select used_minutes, overage_pence from usage_periods where client_id = $1",
      [trial],
    );
    assert.equal(used.rows[0].used_minutes, 30);
    assert.equal(used.rows[0].overage_pence, 0);
    const row = await getClient(pool, trial);
    assert.ok(row);
    assert.equal(await answerModeForClient(pool, row, new Date("2026-04-04T00:00:00.000Z")), "limited");
    assert.equal(mails.filter((mail) => mail.subject.includes("80%")).length, 1);
    assert.match(mails.find((mail) => mail.subject.includes("trial"))?.text ?? "", /card/i);
    const third = await draw(pool, trial, 5, new Date("2026-04-04T00:00:00.000Z"), true);
    assert.equal(third.eighty, false);
    assert.equal(third.trialCard, false);

    const paid = await school(pool, "entry");
    await openUsagePeriod(pool, {
      clientId: paid,
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      allowanceMinutes: 100,
    });
    const paidMails: UsageMail[] = [];
    const eighty = await draw(pool, paid, 80, new Date("2026-04-02T00:00:00.000Z"));
    await dispatchUsageAlerts(eighty, {
      schoolName: "Alpha Driving School",
      schoolEmails: ["sam@alpha.test"],
      now: new Date(),
      send: async (message) => {
        paidMails.push(message);
      },
    });
    const cap = await draw(pool, paid, 20, new Date("2026-04-03T00:00:00.000Z"));
    await dispatchUsageAlerts(cap, {
      schoolName: "Alpha Driving School",
      schoolEmails: ["sam@alpha.test"],
      now: new Date(),
      send: async (message) => {
        paidMails.push(message);
      },
    });
    const again = await draw(pool, paid, 5, new Date("2026-04-04T00:00:00.000Z"));
    await dispatchUsageAlerts(again, {
      schoolName: "Alpha Driving School",
      schoolEmails: ["sam@alpha.test"],
      now: new Date(),
      send: async (message) => {
        paidMails.push(message);
      },
    });
    assert.equal(paidMails.filter((mail) => mail.subject.includes("80%")).length, 1);
    assert.equal(paidMails.filter((mail) => mail.subject.includes("used its allowance")).length, 1);
    assert.equal(again.overageMinutes, 5);
    assert.equal(again.overagePence, 150);
    assert.equal(paidMails[0]?.bcc, "grant@example.com");
    assert.equal(paidMails[1]?.bcc, undefined);
  });
  } finally {
    if (previousGrant === undefined) delete process.env.NOTIFY_TO_EMAIL;
    else process.env.NOTIFY_TO_EMAIL = previousGrant;
  }
});

test("parallel calls cannot spend the same allowance twice", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const clientId = await school(pool, "entry");
    await openUsagePeriod(pool, {
      clientId,
      periodStart: new Date("2026-06-01T00:00:00.000Z"),
      periodEnd: new Date("2026-07-01T00:00:00.000Z"),
      allowanceMinutes: 10,
    });
    const now = new Date("2026-06-02T00:00:00.000Z");
    await Promise.all([draw(pool, clientId, 8, now), draw(pool, clientId, 8, now)]);
    const row = await pool.query<{ used_minutes: number; overage_minutes: number; overage_pence: number }>(
      "select used_minutes, overage_minutes, overage_pence from usage_periods where client_id = $1",
      [clientId],
    );
    assert.equal(row.rows[0].used_minutes, 10);
    assert.equal(row.rows[0].overage_minutes, 6);
    assert.equal(row.rows[0].overage_pence, 180);
  });
});

test("a top-up expiry reminder is sent once, and confirmed prices are stored", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const clientId = await school(pool, "plan300");
    const purchased = new Date("2026-01-01T00:00:00.000Z");
    await recordTopup(pool, {
      clientId,
      plan: "plan300",
      minutes: 100,
      purchasedAt: purchased,
      stripeCheckoutSessionId: "topup-300",
    });
    const price = await pool.query<{ price_pence: number }>("select price_pence from topups");
    assert.equal(price.rows[0].price_pence, 2000);
    const mails: UsageMail[] = [];
    const now = new Date(purchased.getTime() + 84 * DAY);
    const sent = await sendTopupExpiryReminders(pool, now, async (message) => {
      mails.push(message);
    });
    assert.equal(sent, 1);
    assert.match(mails[0].text, /expire/);
    const repeat = await sendTopupExpiryReminders(pool, now, async (message) => {
      mails.push(message);
    });
    assert.equal(repeat, 0);
    assert.equal(mails.length, 1);
    assert.equal(LIMITED_CALL_SECONDS, 90);
  });
});

test("a school at its spending limit is answered with the short script and is not billed", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const key = testEncryptionKey();
    const facts = sampleFacts();
    const id = await insertClient(pool, {
      plan: "entry",
      contactEmail: facts.contact_email,
      schoolName: facts.school_name,
      assistantName: facts.assistant_name,
      notifyEmails: facts.notify_emails,
      facts,
      spendingLimitPence: 100,
    });
    for (const status of ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const) {
      await transitionClient(pool, { clientId: id, to: status, actor: "system" });
    }
    await insertClientNumber(pool, {
      clientId: id,
      e164: "+441737000111",
      webhookSecret: "limit-secret",
      encryptionKey: key,
    });
    const script = renderClientScript(facts);
    await insertScriptVersion(pool, {
      clientId: id,
      greeting: script.greeting,
      instructions: script.instructions,
      keyterms: script.keyterms,
      facts,
      approvedAt: new Date("2026-03-01T00:00:00.000Z"),
    });
    await openUsagePeriod(pool, {
      clientId: id,
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      allowanceMinutes: 10,
    });
    await pool.query("update usage_periods set overage_pence = 100, overage_minutes = 4 where client_id = $1", [id]);
    const sockets: FakeSocket[] = [];
    let current = new Date("2026-03-10T10:00:00.000Z");
    const app = createApp({
      receptionist: {
        enabled: true,
        pool,
        encryptionKey: key,
        connect: () => {
          const socket = fakeSocket();
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
        now: () => current,
        summarise: async () => ({ summary: "A short message.", source: "fallback" }),
      },
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const body = JSON.stringify({
        type: "realtime.call.incoming",
        data: {
          call_id: "call-limited",
          sip_headers: [
            { name: "From", value: "sip:+447700900001@example" },
            { name: "To", value: "sip:+441737000111@sip.voice.x.ai" },
          ],
        },
      });
      const response = await fetch(`http://127.0.0.1:${port}/webhooks/xai/incoming/${id}`, {
        method: "POST",
        headers: sign(body, "limit-secret"),
        body,
      });
      assert.equal(response.status, 200);
      await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
      const socket = sockets[0];
      socket.emit("open");
      const messages = socket.sent.map((raw) => JSON.parse(raw) as { type?: string; session?: { instructions?: string; tools?: Array<{ name?: string }> } });
      const update = messages.find((message) => message.type === "session.update");
      assert.match(update?.session?.instructions ?? "", /can't take a full enquiry/);
      assert.match(update?.session?.instructions ?? "", /AI receptionist/);
      assert.match(update?.session?.instructions ?? "", /transcribed and monitored/);
      assert.deepEqual(update?.session?.tools?.map((tool) => tool.name), ["leave_message"]);
      current = new Date("2026-03-10T10:01:01.000Z");
      socket.emit("close", 1000, Buffer.from(""));
      const started = Date.now();
      let billable = -1;
      while (billable < 0) {
        const row = await pool.query<{ billable_minutes: number | null }>(
          "select billable_minutes from calls where xai_call_id = 'call-limited' and ended_at is not null",
        );
        if ((row.rowCount ?? 0) > 0) billable = row.rows[0].billable_minutes ?? 0;
        if (Date.now() - started > 2000) throw new Error("timed out");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(billable, 0);
      const over = await pool.query<{ overage_minutes: number }>("select overage_minutes from usage_periods");
      assert.equal(over.rows[0].overage_minutes, 4);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

async function school(
  pool: pg.Pool,
  plan: PlanKey,
  extra?: { spendingLimitPence?: number; trialEndsAt?: Date },
): Promise<string> {
  const id = await insertClient(pool, {
    plan,
    contactEmail: `sam-${crypto.randomBytes(3).toString("hex")}@alpha.test`,
    schoolName: "Alpha Driving School",
    notifyEmails: ["sam@alpha.test"],
    spendingLimitPence: extra?.spendingLimitPence,
  });
  if (extra?.trialEndsAt) {
    await pool.query("update clients set trial_ends_at = $2 where id = $1", [id, extra.trialEndsAt]);
  }
  return id;
}

async function draw(pool: pg.Pool, clientId: string, minutes: number, now: Date, trial = false) {
  const client = await getClient(pool, clientId);
  if (!client) throw new Error("missing client");
  return withTransaction(pool, (db) =>
    applyCallUsage(db, {
      clientId,
      plan: client.plan,
      minutes,
      now,
      trial: trial || false,
      spendingLimitPence: client.spending_limit_pence,
    }),
  );
}

async function remaining(pool: pg.Pool, sessionId: string): Promise<number> {
  const row = await pool.query<{ minutes_remaining: number }>(
    "select minutes_remaining from topups where stripe_checkout_session_id = $1",
    [sessionId],
  );
  return row.rows[0].minutes_remaining;
}

async function recordAndDrawFullyUsed(pool: pg.Pool, clientId: string): Promise<number> {
  await recordTopup(pool, {
    clientId,
    plan: "entry",
    minutes: 50,
    purchasedAt: new Date("2026-01-04T00:00:00.000Z"),
    stripeCheckoutSessionId: "topup-empty",
  });
  await pool.query("update topups set minutes_remaining = 0 where stripe_checkout_session_id = 'topup-empty'");
  await draw(pool, clientId, 5, new Date("2026-01-11T00:00:00.000Z"));
  return remaining(pool, "topup-empty");
}

function sign(body: string, secret: string): Record<string, string> {
  const id = `msg_${crypto.randomBytes(3).toString("hex")}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac("sha256", Buffer.from(secret, "binary")).update(`${id}.${timestamp}.${body}`).digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
    "content-type": "application/json",
  };
}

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
    send(data: string) {
      socket.sent.push(data);
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
  return socket;
}

test("extra minutes are never charged past the spending limit, even across calls", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await school(pool, "entry", { spendingLimitPence: 100 });
    await openUsagePeriod(pool, {
      clientId: id,
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      allowanceMinutes: 0,
    });
    const now = new Date("2026-03-02T00:00:00.000Z");
    const charged = async () =>
      (await pool.query<{ overage_pence: number; overage_minutes: number; used_minutes: number }>(
        "select overage_pence, overage_minutes, used_minutes from usage_periods where client_id = $1",
        [id],
      )).rows[0];
    await Promise.all([draw(pool, id, 3, now), draw(pool, id, 10, now)]);
    assert.equal((await charged()).overage_pence, 100);
    await draw(pool, id, 5, now);
    assert.equal((await charged()).overage_pence, 100);
    assert.equal((await charged()).overage_minutes, Math.ceil(100 / PLANS.entry.overagePence));
  });
});
