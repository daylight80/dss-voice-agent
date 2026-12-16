import assert from "node:assert/strict";
import test from "node:test";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import {
  dryRunProvider,
  dryRunRegistrar,
  returnNumberToPool,
  runProvisioning,
  type NumberProvider,
} from "../../src/receptionist/provisioning/run.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

async function submitted(pool: Parameters<typeof insertClient>[0]): Promise<string> {
  const id = await insertClient(pool, { plan: "entry", contactEmail: `a-${Date.now()}@school.test`, schoolName: "Alpha" });
  await transitionClient(pool, { clientId: id, to: "details_submitted", actor: "test" });
  return id;
}

test("provisioning takes a local pool number and does not buy", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    await pool.query(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state) values
       ('+447700900111', 'mobile', 'PN-m', 'B', 'available'),
       ('+441737555111', 'local', 'PN-l', 'B', 'available')`,
    );
    const buys: string[] = [];
    const provider: NumberProvider = {
      ...dryRunProvider(),
      async buy(input) {
        buys.push(input.e164);
        return { sid: "should-not-buy" };
      },
    };
    const id = await submitted(pool);
    await runProvisioning(pool, id, { encryptionKey: testEncryptionKey(), provider, registrar: dryRunRegistrar() });
    const status = await pool.query<{ status: string }>("select status from clients where id = $1", [id]);
    const number = await pool.query<{ e164: string; from_pool: boolean }>(
      "select e164, from_pool from client_numbers where client_id = $1 and status = 'active'",
      [id],
    );
    assert.equal(status.rows[0].status, "testing");
    assert.equal(number.rows[0].e164, "+441737555111");
    assert.equal(number.rows[0].from_pool, true);
    assert.deepEqual(buys, []);
    await returnNumberToPool(pool, id);
    const pooled = await pool.query<{ state: string }>("select state from number_pool where e164 = '+441737555111'");
    assert.equal(pooled.rows[0].state, "available");
  });
});

test("dry-run buys a local number, falls back to mobile, and stops at the daily cap", { skip: databaseSkip }, async () => {
  const saved = process.env.MAX_NUMBER_PURCHASES_PER_DAY;
  process.env.MAX_NUMBER_PURCHASES_PER_DAY = "1";
  try {
    await withSchema(async (pool) => {
      const searches: string[] = [];
      const provider: NumberProvider = {
        async checkBundle() {
          return { status: "twilio-approved" };
        },
        async search(kind) {
          searches.push(kind);
          if (kind === "local") return { e164: "+442081941993" };
          return { e164: "+447700900222" };
        },
        async buy(input) {
          assert.notEqual(input.e164, "+442081941993");
          return { sid: "PN-dry-mobile" };
        },
        async createTrunk() {
          return { sid: "TK-dry" };
        },
      };
      const first = await submitted(pool);
      await runProvisioning(pool, first, { encryptionKey: testEncryptionKey(), provider });
      const number = await pool.query<{ e164: string }>("select e164 from client_numbers where client_id = $1", [first]);
      assert.equal(number.rows[0].e164, "+447700900222");
      assert.ok(searches.includes("local"));
      assert.ok(searches.includes("mobile"));

      const second = await submitted(pool);
      const mail: string[] = [];
      await runProvisioning(pool, second, {
        encryptionKey: testEncryptionKey(),
        provider,
        sendMail: async (message) => {
          mail.push(message.subject);
        },
      });
      const blocked = await pool.query<{ status: string }>("select status from clients where id = $1", [second]);
      assert.equal(blocked.rows[0].status, "provisioning_blocked");
      const bought = await pool.query("select 1 from client_numbers where client_id = $1", [second]);
      assert.equal(bought.rowCount, 0);
      assert.equal(mail.length, 0);
    });
  } finally {
    if (saved === undefined) delete process.env.MAX_NUMBER_PURCHASES_PER_DAY;
    else process.env.MAX_NUMBER_PURCHASES_PER_DAY = saved;
  }
});

test("a bundle that is not approved stops provisioning without a purchase", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await submitted(pool);
    const mail: string[] = [];
    await runProvisioning(pool, id, {
      encryptionKey: testEncryptionKey(),
      provider: {
        async checkBundle() {
          return { status: "pending-review" };
        },
        async search() {
          throw new Error("should not search");
        },
        async buy() {
          throw new Error("should not buy");
        },
        async createTrunk() {
          throw new Error("should not trunk");
        },
      },
      sendMail: async (message) => {
        mail.push(message.text);
      },
    });
    const status = await pool.query<{ status: string }>("select status from clients where id = $1", [id]);
    assert.equal(status.rows[0].status, "provisioning_blocked");
    assert.equal(mail.length, 0);
  });
});
