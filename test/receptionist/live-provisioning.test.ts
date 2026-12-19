import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { decryptSecret } from "../../src/receptionist/db/crypto.js";
import { resumeProvisioning } from "../../src/receptionist/provisioning/resume.js";
import { runProvisioning } from "../../src/receptionist/provisioning/run.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import { fakeTelephony, LIVE, type FakeTelephony } from "../helpers/fake-telephony.js";

const ENV = {
  PROVISIONING_DRY_RUN: "false",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_API_KEY_SID: "SKtest",
  TWILIO_API_KEY_SECRET: "test-secret",
  TWILIO_LOCAL_BUNDLE_SID: "BUlocal",
  TWILIO_MOBILE_BUNDLE_SID: "BUmobile",
  TWILIO_ADDRESS_SID: "ADtest",
  TWILIO_TEST_CALLER_NUMBER: "+441737999999",
  XAI_API_KEY: "test-key",
  PUBLIC_BASE_URL: "https://amber.test",
  ADMIN_EMAIL: "grant@dss.test",
};

async function live(fn: (ctx: { pool: pg.Pool; fake: FakeTelephony; deps: any; mail: string[] }) => Promise<void>) {
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  try {
    await withSchema(async (pool) => {
      const fake = fakeTelephony();
      const mail: string[] = [];
      const deps = {
        encryptionKey: testEncryptionKey(),
        fetchImpl: fake.fetchImpl,
        sleep: async () => {},
        sendMail: async (m: { subject: string }) => void mail.push(m.subject),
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

const status = async (pool: pg.Pool, id: string) =>
  (await pool.query<{ status: string }>("select status from clients where id = $1", [id])).rows[0].status;
const number = async (pool: pg.Pool, id: string) =>
  (await pool.query("select * from client_numbers where client_id = $1 and status = 'active'", [id])).rows[0];
const bought = (fake: FakeTelephony) =>
  fake.requests.filter((r) => r.method === "POST" && r.url.pathname.endsWith("/IncomingPhoneNumbers.json"));

test("live: run twice buys one number, one trunk and one registration", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "testing");
    assert.equal(bought(fake).length, 1);
    assert.equal(bought(fake)[0].body.BundleSid, "BUlocal");
    assert.equal(bought(fake)[0].body.AddressSid, "ADtest");
    assert.equal(bought(fake)[0].body.FriendlyName, `amber-client-${id}`);
    assert.equal(fake.trunks.length, 2);
    assert.equal(fake.registrations.length, 1);
    assert.equal(fake.registrations[0].name, `amber-${id}`);
    assert.equal(fake.registrations[0].url, `https://amber.test/webhooks/xai/incoming/${id}`);
    const row = await number(pool, id);
    assert.equal(row.twilio_bundle_sid, "BUlocal");
    assert.equal(decryptSecret(row.xai_webhook_secret_enc, deps.encryptionKey), `whsec_${row.xai_phone_id}`);
  });
});

test("live: a lost purchase reply is resumed without buying again", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    fake.faults.push({ method: "POST", path: /IncomingPhoneNumbers/, after: true });
    const id = await submitted(pool);
    await assert.rejects(runProvisioning(pool, id, deps));
    await resumeProvisioning(pool, deps);
    assert.equal(await status(pool, id), "testing");
    assert.equal(bought(fake).length, 1);
    assert.equal((await number(pool, id)).e164, "+441737000001");
  });
});

test("live: a crash after registration leaves no orphan", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    fake.faults.push({ method: "POST", path: /v2\/phone-numbers/, after: true });
    const id = await submitted(pool);
    await assert.rejects(runProvisioning(pool, id, deps));
    await resumeProvisioning(pool, deps);
    assert.equal(fake.registrations.length, 1);
    assert.equal((await number(pool, id)).xai_phone_id, fake.registrations[0].phone_number_id);
  });
});

test("live: no approved bundle means nothing is bought", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps, mail }) => {
    fake.bundles.BUlocal = "pending-review";
    fake.bundles.BUmobile = "twilio-rejected";
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "provisioning_blocked");
    assert.equal(fake.requests.filter((r) => r.method !== "GET").length, 0);
    assert.equal(mail.length, 1);
  });
});

test("live: missing credentials block with their names and call nothing", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    delete process.env.TWILIO_API_KEY_SECRET;
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "provisioning_blocked");
    assert.equal(fake.requests.length, 0);
    const audit = await pool.query("select meta from audit_log where meta->>'reason' like '%TWILIO_API_KEY_SECRET%'");
    assert.equal(audit.rowCount, 1);
  });
});

test("live: dry-run pool numbers are not used, and released ones are retired", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    await pool.query(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state) values
       ('+441737111111', 'local', 'PN-dry-1', 'dry-run-bundle', 'available'),
       ('+441737222222', 'local', 'PNgone', 'BUlocal', 'available')`,
    );
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps);
    assert.equal((await number(pool, id)).e164, "+441737000001");
    const gone = await pool.query("select state from number_pool where e164 = '+441737222222'");
    assert.equal(gone.rows[0].state, "retired");
  });
});

test("live: a run that keeps failing is blocked after five attempts and Grant is told", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps, mail }) => {
    for (let i = 0; i < 40; i += 1) fake.faults.push({ method: "GET", path: /AvailablePhoneNumbers/, status: 500 });
    const id = await submitted(pool);
    await assert.rejects(runProvisioning(pool, id, deps));
    for (let i = 0; i < 6; i += 1) await resumeProvisioning(pool, deps);
    assert.equal(await status(pool, id), "provisioning_blocked");
    assert.equal(mail.length, 1);
    assert.equal(fake.numbers.map((n) => n.phone_number).join(), LIVE);
  });
});

test("live: Retry after a block gets a full set of attempts again", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    for (let i = 0; i < 60; i += 1) fake.faults.push({ method: "GET", path: /AvailablePhoneNumbers/, status: 500 });
    const id = await submitted(pool);
    await assert.rejects(runProvisioning(pool, id, deps));
    for (let i = 0; i < 6; i += 1) await resumeProvisioning(pool, deps);
    await transitionClient(pool, { clientId: id, to: "provisioning", actor: "grant" });
    await assert.rejects(runProvisioning(pool, id, deps));
    await resumeProvisioning(pool, deps);
    assert.equal(await status(pool, id), "provisioning");
  });
});

test("live: six schools at once do not use up the database connections", { skip: databaseSkip, timeout: 30_000 }, async () => {
  const cap = process.env.MAX_NUMBER_PURCHASES_PER_DAY;
  process.env.MAX_NUMBER_PURCHASES_PER_DAY = "3";
  try {
    await live(async ({ pool, fake, deps }) => {
      fake.available.local = Array.from({ length: 6 }, (_, i) => `+44173700000${i + 1}`);
      const taken = () => new Set(fake.numbers.map((n) => n.phone_number));
      const all = [...fake.available.local];
      // The search must not offer a number that has already been bought.
      Object.defineProperty(fake.available, "local", { get: () => all.filter((n) => !taken().has(n)) });
      const ids = [];
      for (let i = 0; i < 6; i += 1) ids.push(await submitted(pool));
      await Promise.all(ids.map((id) => runProvisioning(pool, id, deps)));
      assert.equal(bought(fake).length, 3);
    });
  } finally {
    if (cap === undefined) delete process.env.MAX_NUMBER_PURCHASES_PER_DAY;
    else process.env.MAX_NUMBER_PURCHASES_PER_DAY = cap;
  }
});

test("live: a returning school is not given the old number that now sits in the pool", { skip: databaseSkip }, async () => {
  await live(async ({ pool, fake, deps }) => {
    const id = await submitted(pool);
    // An earlier purchase for this school, since released and held in the pool, still carries its name on Twilio.
    fake.numbers.push({ sid: "PNold", phone_number: "+441737000777", friendly_name: `amber-client-${id}`, trunk_sid: null });
    await pool.query(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state)
       values ('+441737000777', 'local', 'PNold', 'BUlocal', 'quarantine')`,
    );
    await runProvisioning(pool, id, deps);
    assert.equal(await status(pool, id), "testing");
    assert.equal(bought(fake).length, 1);
    assert.equal((await number(pool, id)).e164, "+441737000001");
    const old = await pool.query("select state from number_pool where e164 = '+441737000777'");
    assert.equal(old.rows[0].state, "quarantine");
  });
});
