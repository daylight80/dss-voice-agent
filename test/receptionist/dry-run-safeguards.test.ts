import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { receptionistConfig } from "../../src/receptionist/config.js";
import { defaultMigrationsDir, migrate } from "../../src/receptionist/db/migrate.js";
import { provisionAndTest, resumeProvisioning } from "../../src/receptionist/provisioning/resume.js";
import { markStep, runProvisioning, type ProvisioningMail } from "../../src/receptionist/provisioning/run.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

type Pool = Parameters<typeof insertClient>[0];

const live = { ...receptionistConfig, provisioningDryRun: false, adminEmail: "grant@dss.test" } as typeof receptionistConfig;
const dry = { ...receptionistConfig, provisioningDryRun: true, adminEmail: "grant@dss.test" } as typeof receptionistConfig;

let seq = 0;
async function submitted(pool: Pool): Promise<string> {
  seq += 1;
  const id = await insertClient(pool, { plan: "entry", contactEmail: `s${seq}@school.test`, schoolName: "Alpha" });
  await transitionClient(pool, { clientId: id, to: "details_submitted", actor: "test" });
  return id;
}

async function addRow(pool: Pool, e164: string, bundle: string | null, extra: { age?: number; sid?: string; phone?: string; state?: string } = {}): Promise<string> {
  const made = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, xai_phone_id, xai_webhook_secret_enc, state, created_at)
     values ($1, 'local', $2, $3, $4, 'enc', $5, now() - ($6 || ' days')::interval) returning id`,
    [e164, extra.sid ?? null, bundle, extra.phone ?? `xai-${e164.slice(-6)}`, extra.state ?? "available", String(extra.age ?? 0)],
  );
  return made.rows[0].id;
}

const numberOf = async (pool: Pool, id: string) =>
  (await pool.query<{ e164: string }>("select e164 from client_numbers where client_id = $1 and status = 'active'", [id])).rows[0]?.e164;

const snapshot = async (pool: Pool, id: string) =>
  JSON.stringify([
    (await pool.query("select * from clients where id = $1", [id])).rows,
    (await pool.query("select * from provisioning_steps where client_id = $1 order by step", [id])).rows,
    (await pool.query("select * from client_numbers where client_id = $1", [id])).rows,
    (await pool.query("select * from number_pool order by e164")).rows,
  ]);

const deps = (config: typeof receptionistConfig, mail: ProvisioningMail[] = []) => ({
  config,
  encryptionKey: testEncryptionKey(),
  sendMail: async (message: ProvisioningMail) => {
    mail.push(message);
  },
  fetchImpl: (async () => {
    throw new Error("no network in tests");
  }) as typeof fetch,
});

test("dry run takes only dry-run rows, however old or new, and records its mode", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    await addRow(pool, "+441737555001", null, { age: 30 });
    await addRow(pool, "+441737555002", "BU-real", { age: 20 });
    await addRow(pool, "+441737555003", null, { age: 25, sid: "PN-dry-555003" });
    await addRow(pool, "+441737555004", null, { age: 24, phone: "phone-dry-555004" });
    await addRow(pool, "+441737555005", "dry-run-bundle", { sid: "PN-dry-555005" });

    const first = await submitted(pool);
    await runProvisioning(pool, first, deps(dry));
    assert.equal(await numberOf(pool, first), "+441737555005");

    const second = await submitted(pool);
    await runProvisioning(pool, second, deps(dry));
    const made = await numberOf(pool, second);
    assert.ok(made && !made.startsWith("+4417375550"), "a made-up number, not a real row");
    const modes = await pool.query("select provisioning_mode from clients where id = any($1)", [[first, second]]);
    assert.deepEqual(modes.rows.map((row) => row.provisioning_mode), ["dry_run", "dry_run"]);
  });
});

test("live provisioning skips dry-run rows and rows with made-up identifiers", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    await addRow(pool, "+441737555001", "dry-run-bundle", { age: 30 });
    await addRow(pool, "+441737555003", null, { age: 25, sid: "PN-dry-555003" });
    await addRow(pool, "+441737555006", null);
    const id = await submitted(pool);
    await runProvisioning(pool, id, deps(live));
    assert.equal(await numberOf(pool, id), "+441737555006");
    const client = await pool.query("select provisioning_mode, status from clients where id = $1", [id]);
    assert.deepEqual(client.rows[0], { provisioning_mode: "live", status: "testing" });
  });
});

test("a dry run does not touch a real number its client already holds", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const poolId = await addRow(pool, "+441737555010", null, { state: "assigned" });
    const id = await submitted(pool);
    await pool.query("update clients set provisioning_mode = 'live' where id = $1", [id]);
    await pool.query(
      `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, status)
       values ($1, $2, '+441737555010', 'pre-wired', 'pre-wired', 'active')`,
      [id, poolId],
    );
    const before = await pool.query("select * from client_numbers where client_id = $1", [id]);
    const row = await pool.query("select * from number_pool where id = $1", [poolId]);
    await runProvisioning(pool, id, deps(dry));
    assert.deepEqual((await pool.query("select * from client_numbers where client_id = $1", [id])).rows, before.rows);
    assert.deepEqual((await pool.query("select * from number_pool where id = $1", [poolId])).rows, row.rows);
    const steps = await pool.query("select step from provisioning_steps where client_id = $1 and step <> 'run'", [id]);
    assert.deepEqual(steps.rows, []);
  });
});

/** A client left part-way, as an earlier release would have left it: no recorded mode. */
async function legacy(pool: Pool, steps: Array<[string, string]>, status = "provisioning"): Promise<string> {
  const id = await submitted(pool);
  await transitionClient(pool, { clientId: id, to: "provisioning", actor: "test" });
  for (const [step, state] of steps) await markStep(pool, id, step, state, "x");
  if (status !== "provisioning") await pool.query("update clients set status = $2 where id = $1", [id, status]);
  return id;
}

test("live resume leaves dry-run and unknown clients exactly as they were", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    await addRow(pool, "+441737555020", null);
    const ids = [
      await legacy(pool, [["check_bundle", "done"], ["take_from_pool", "done"], ["find_number", "done"], ["run", "running"]]),
      await legacy(pool, [["run", "running"]]),
      await legacy(pool, [["check_bundle", "failed"], ["run", "running"]]),
      await legacy(pool, [["check_bundle", "done"], ["test_call", "done"]], "testing"),
    ];
    const recorded = await legacy(pool, [["run", "running"]]);
    await pool.query("update clients set provisioning_mode = 'dry_run' where id = $1", [recorded]);
    ids.push(recorded);
    await pool.query("update provisioning_steps set attempts = 9 where step = 'run'");

    const before = await Promise.all(ids.map((id) => snapshot(pool, id)));
    const mail: ProvisioningMail[] = [];
    await resumeProvisioning(pool, deps(live, mail));
    await resumeProvisioning(pool, deps(live, mail));
    for (const id of ids) await provisionAndTest(pool, id, deps(live, mail));
    assert.deepEqual(await Promise.all(ids.map((id) => snapshot(pool, id))), before);
    assert.deepEqual(mail, []);
  });
});

test("an interrupted live client resumes, and history shows which mode it was", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    await addRow(pool, "+441737555030", null);
    await addRow(pool, "+441737555031", null);
    const skipped = await legacy(pool, [["check_bundle", "skipped"], ["run", "running"]]);
    const poolId = await addRow(pool, "+441737555032", null, { state: "assigned" });
    const assigned = await legacy(pool, [["take_from_pool", "done"], ["run", "running"]]);
    await pool.query(
      `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, from_pool, status)
       values ($1, $2, '+441737555032', 'pre-wired', 'pre-wired', true, 'active')`,
      [assigned, poolId],
    );
    await pool.query("update number_pool set last_client_id = $2 where id = $1", [poolId, assigned]);
    await resumeProvisioning(pool, deps(live));
    assert.ok(await numberOf(pool, skipped));
    const statuses = await pool.query("select status::text, provisioning_mode from clients where id = any($1)", [[skipped, assigned]]);
    assert.ok(statuses.rows.every((row) => row.status !== "provisioning"), JSON.stringify(statuses.rows));
    assert.ok(statuses.rows.every((row) => row.provisioning_mode === null), "legacy rows are not backfilled");
  });
});

test("migration 023 applies to existing data and keeps row-level security", { skip: databaseSkip }, async () => {
  const before = await fs.mkdtemp(path.join(os.tmpdir(), "mig-"));
  for (const name of await fs.readdir(defaultMigrationsDir())) {
    if (name < "023") await fs.copyFile(path.join(defaultMigrationsDir(), name), path.join(before, name));
  }
  await withSchema(async (pool) => {
    await pool.query(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state)
       values ('+441737555040', 'local', 'PN', 'B', 'available')`,
    );
    const id = await submitted(pool);
    assert.deepEqual(await migrate(pool), ["023_pool_xai_registration.sql"]);
    assert.equal((await pool.query("select provisioning_mode from clients where id = $1", [id])).rows[0].provisioning_mode, null);
    await pool.query("update number_pool set state = 'pending_registration'");
    const rls = await pool.query(
      `select relrowsecurity from pg_class where oid in ('number_pool'::regclass, 'clients'::regclass)`,
    );
    assert.deepEqual(rls.rows.map((row) => row.relrowsecurity), [true, true]);
  }, before);
  await fs.rm(before, { recursive: true, force: true });
});
