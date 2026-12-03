import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import * as repo from "../../src/receptionist/clients/repo.js";
import {
  addTopup, balance, billableMinutes, openPeriod, recordCall, sendUsageAlerts,
} from "../../src/receptionist/calls/usage.js";
import { receptionistCallConfig, topupRollover } from "../../src/receptionist/config.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const JAN = new Date("2027-01-01T00:00:00Z");
const MID = new Date("2027-01-15T12:00:00Z");
const FEB = new Date("2027-02-01T00:00:00Z");
const MAR = new Date("2027-03-01T00:00:00Z");

test("a started minute is a whole minute, and test calls are free", () => {
  assert.deepEqual([61, 60, 1, 0].map((s) => billableMinutes(s, false)), [2, 1, 1, 0]);
  assert.equal(billableMinutes(600, true), 0);
});

test("cap and rollover settings have safe defaults", () => {
  assert.equal(receptionistCallConfig({}).capBehaviour, "message_only");
  assert.equal(receptionistCallConfig({ CAP_BEHAVIOUR: "transfer" }).capBehaviour, "transfer");
  assert.throws(() => receptionistCallConfig({ CAP_BEHAVIOUR: "free" }), /CAP_BEHAVIOUR/);
  assert.equal(topupRollover({}), false);
  assert.equal(topupRollover({ TOPUP_ROLLOVER: "true" }), true);
});

async function client(pool: Pool): Promise<string> {
  const result = await pool.query(
    "insert into clients (plan, contact_email) values ('entry', 'school@example.test') returning id",
  );
  return result.rows[0].id;
}

async function call(pool: Pool, clientId: string, minutes: number, options: { at?: Date; capped?: boolean } = {}) {
  const startedAt = options.at ?? MID;
  const callRowId = (await repo.startCall(pool, {
    clientId, xaiCallId: crypto.randomUUID(), to: "+447700900000", isTest: false, startedAt, retentionDays: 30,
  }))!;
  const end = { endedAt: startedAt, durationSeconds: minutes * 60, billableMinutes: minutes, outcome: "None", transcript: [] };
  const target = { clientId, callRowId, startedAt, capped: options.capped ?? false };
  await recordCall(pool, target, end);
  return () => recordCall(pool, target, end);
}

const pack = (clientId: string, minutes: 50 | 100 = 50) =>
  ({ clientId, minutes, pricePence: 1500, checkoutSessionId: crypto.randomUUID() });

const used = async (pool: Pool) =>
  (await pool.query("select used_minutes from usage_periods order by period_start")).rows.map((r) => r.used_minutes);
const packs = async (pool: Pool) =>
  (await pool.query("select minutes_remaining from topups order by purchased_at")).rows.map((r) => r.minutes_remaining);

async function withDb(fn: (pool: Pool) => Promise<void>) {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    await fn(pool);
  });
}

test("allowance goes first, then the oldest unexpired pack; the same call is never drawn twice", { skip }, async () => {
  await withDb(async (pool) => {
    const id = await client(pool);
    await openPeriod(pool, id, "entry", JAN, FEB);
    await addTopup(pool, pack(id), true, new Date("2027-01-03T00:00:00Z"));
    await addTopup(pool, pack(id), true, new Date("2027-01-02T00:00:00Z"));
    await addTopup(pool, pack(id), true, new Date("2027-01-01T01:00:00Z"));
    await pool.query("update topups set expires_at = $1 where purchased_at = $2", [JAN, new Date("2027-01-01T01:00:00Z")]);

    await call(pool, id, 90);
    assert.deepEqual([await used(pool), await packs(pool)], [[90], [50, 50, 50]]);
    const again = await call(pool, id, 40);
    await again();
    assert.deepEqual([await used(pool), await packs(pool)], [[100], [50, 20, 50]]);
    await call(pool, id, 80);
    assert.deepEqual([await used(pool), await packs(pool)], [[110], [50, 0, 0]]);
    assert.equal((await balance(pool, id, MID)).capped, true);

    await addTopup(pool, pack(id), true, MID);
    await call(pool, id, 5, { capped: true });
    assert.deepEqual([await used(pool), (await balance(pool, id, MID)).remaining], [[115], 50]);
  });
});

test("packs end with the period unless rollover is on, and a repeat purchase record adds nothing", { skip }, async () => {
  await withDb(async (pool) => {
    const lapses = await client(pool);
    const carries = await client(pool);
    for (const id of [lapses, carries]) {
      await openPeriod(pool, id, "entry", JAN, FEB);
      await openPeriod(pool, id, "entry", FEB, MAR);
    }
    const bought = pack(lapses, 100);
    await addTopup(pool, bought, false, MID);
    await addTopup(pool, bought, false, MID);
    await addTopup(pool, pack(carries, 100), true, MID);
    const inFebruary = new Date("2027-02-10T00:00:00Z");
    assert.equal((await balance(pool, lapses, MID)).remaining, 200);
    assert.equal((await balance(pool, lapses, inFebruary)).remaining, 100);
    assert.equal((await balance(pool, carries, inFebruary)).remaining, 200);
  });
});

test("calls ending together cannot draw the same minute", { skip }, async () => {
  await withDb(async (pool) => {
    const id = await client(pool);
    await openPeriod(pool, id, "entry", JAN, FEB);
    await addTopup(pool, pack(id), true, JAN);
    await call(pool, id, 98);
    await Promise.all([call(pool, id, 10), call(pool, id, 10), call(pool, id, 10), call(pool, id, 10)]);
    assert.deepEqual([await used(pool), await packs(pool)], [[100], [12]]);
  });
});

test("a late renewal does not cap anyone, and counts the calls made while waiting", { skip }, async () => {
  await withDb(async (pool) => {
    const id = await client(pool);
    assert.equal((await balance(pool, id, MID)).capped, true); // never paid
    await openPeriod(pool, id, "plan200", JAN, FEB);
    const justAfter = new Date("2027-02-01T01:00:00Z");
    assert.equal((await balance(pool, id, justAfter)).capped, false);
    assert.equal((await balance(pool, id, new Date("2027-02-04T00:00:00Z"))).capped, true);
    await call(pool, id, 7, { at: justAfter });
    await openPeriod(pool, id, "plan200", FEB, MAR);
    await openPeriod(pool, id, "plan200", FEB, MAR);
    assert.deepEqual(await used(pool), [0, 7]);
  });
});

test("each warning is sent once a period, and a failed send is tried again", { skip }, async () => {
  await withDb(async (pool) => {
    const id = await client(pool);
    await openPeriod(pool, id, "entry", JAN, FEB);
    const subjects: string[] = [];
    let working = false;
    const alert = () =>
      sendUsageAlerts(pool, id, {
        at: MID,
        capBehaviour: "message_only",
        send: async (message) => {
          assert.equal(message.to, "school@example.test");
          assert.equal(/\u00a3|students?/i.test(message.text), false);
          if (working) subjects.push(message.subject);
          return working;
        },
      });
    await call(pool, id, 79);
    await alert();
    await call(pool, id, 1);
    await alert(); // send fails
    working = true;
    await Promise.all([alert(), alert()]);
    await call(pool, id, 20);
    await alert();
    await alert();
    assert.deepEqual(subjects, [
      "You have used 80% of your AI receptionist minutes",
      "Your AI receptionist minutes are used up",
    ]);
  });
});
