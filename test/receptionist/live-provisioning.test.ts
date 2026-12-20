import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { insertClient, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { decryptSecret, encryptSecret } from "../../src/receptionist/db/crypto.js";
import { provisionAndTest } from "../../src/receptionist/provisioning/resume.js";
import { runProvisioning } from "../../src/receptionist/provisioning/run.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import { fakeTelephony, type FakeTelephony } from "../helpers/fake-telephony.js";

const ENV = {
  PROVISIONING_DRY_RUN: "false",
  ADMIN_EMAIL: "grant@dss.test",
  PUBLIC_BASE_URL: "https://amber.test",
};

async function live(fn: (ctx: { pool: pg.Pool; fake: FakeTelephony; deps: any; mail: Array<{ subject: string; text: string }> }) => Promise<void>) {
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  try {
    await withSchema(async (pool) => {
      const fake = fakeTelephony();
      const mail: Array<{ subject: string; text: string }> = [];
      const deps = {
        encryptionKey: testEncryptionKey(),
        fetchImpl: fake.fetchImpl,
        sleep: async () => {},
        sendMail: async (m: { subject: string; text: string }) => void mail.push(m),
      };
      await fn({ pool, fake, deps, mail });
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function submitted(pool: pg.Pool): Promise<string> {
  const id = await insertClient(pool, { plan: "entry", contactEmail: `a-${Math.random()}@school.test`, schoolName: "Alpha" });
  await transitionClient(pool, { clientId: id, to: "details_submitted", actor: "test" });
  return id;
}

async function seedPool(pool: pg.Pool, key: Buffer, e164 = "+441737555111"): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, xai_phone_id, xai_webhook_secret_enc, state)
     values ($1, 'local', 'PNpool', 'BUlocal', 'phone-pool', $2, 'available')
     returning id`,
    [e164, encryptSecret("pool-webhook-secret", key)],
  );
  return inserted.rows[0].id;
}

const status = async (pool: pg.Pool, id: string) =>
  (await pool.query<{ status: string }>("select status from clients where id = $1", [id])).rows[0].status;
const number = async (pool: pg.Pool, id: string) =>
  (await pool.query("select * from client_numbers where client_id = $1 and status = 'active'", [id])).rows[0];
const bought = (fake: FakeTelephony) =>
  fake.requests.filter((r) => r.method === "POST" && r.url.pathname.endsWith("/IncomingPhoneNumbers.json"));

test("live: a pre-wired pool number is assigned without buying, trunking or re-registering", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    const poolId = await seedPool(pool, deps.encryptionKey);
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "testing");
    assert.equal(bought(fake).length, 0);
    assert.equal(fake.trunks.length, 1);
    assert.equal(fake.registrations.length, 0);
    const row = await number(pool, id);
    assert.equal(row.e164, "+441737555111");
    assert.equal(row.from_pool, true);
    assert.equal(row.pool_id, poolId);
    assert.equal(row.xai_phone_id, "phone-pool");
    assert.equal(decryptSecret(row.xai_webhook_secret_enc, deps.encryptionKey), "pool-webhook-secret");
    const pooled = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
    assert.equal(pooled.rows[0].state, "assigned");
  });
});

test("live: an empty pool blocks provisioning, emails Grant, and buys nothing", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps, mail }) => {
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "provisioning_blocked");
    assert.equal(bought(fake).length, 0);
    assert.equal(fake.requests.length, 0);
    assert.equal((await pool.query("select 1 from client_numbers where client_id = $1", [id])).rowCount, 0);
    assert.equal(mail.length, 1);
    assert.match(mail[0].text, /number pool is empty/i);
    assert.match(mail[0].text, /No number was bought/);
  });
});

test("live: dry-run and unwired pool numbers are not used", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps, mail }) => {
    await pool.query(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state) values
       ('+441737111111', 'local', 'PN-dry-1', 'dry-run-bundle', 'available'),
       ('+441737222222', 'local', 'PNplain', 'BUlocal', 'available')`,
    );
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "provisioning_blocked");
    assert.equal(bought(fake).length, 0);
    assert.equal(mail.length, 1);
  });
});

test("live: pool-only provisioning can reach the approval request without Twilio", { skip: databaseSkip }, async () => {
  await live(async ({ pool, deps, mail }) => {
    await seedPool(pool, deps.encryptionKey);
    const id = await submitted(pool);
    await pool.query("update clients set facts = $2::jsonb, assistant_name = 'Amber', school_name = 'Alpha' where id = $1", [
      id,
      JSON.stringify({ school_name: "Alpha" }),
    ]);
    await insertScriptVersion(pool, {
      clientId: id,
      greeting: "Hello, Alpha, I'm Amber, the AI receptionist.",
      instructions: "Answer as Alpha.",
      keyterms: [],
      facts: { school_name: "Alpha" } as never,
    });
    await provisionAndTest(pool, id, deps);
    assert.equal(await status(pool, id), "awaiting_approval");
    assert.equal(mail.some((item) => item.subject === "Please approve a new receptionist"), true);
  });
});

test("live: a held pool number is not assigned", { skip: databaseSkip }, async () => {
  await live(async ({ pool, deps, mail }) => {
    await pool.query(
      `insert into number_pool (e164, number_type, xai_webhook_secret_enc, state, held_until)
       values ('+441737555111', 'local', $1, 'held', now() + interval '1 day')`,
      [encryptSecret("pool-webhook-secret", deps.encryptionKey)],
    );
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "provisioning_blocked");
    assert.equal(mail.length, 1);
  });
});
