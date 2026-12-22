import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { getClient, insertClient } from "../../src/receptionist/clients/repo.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

type Profile = { availability_override: string; availability_until: string | null };

async function seedSchool(pool: pg.Pool, email: string): Promise<string> {
  const facts = sampleFacts({ contact_email: email, school_name: `School ${email}`, notify_emails: [email] });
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

async function withApp(
  pool: pg.Pool,
  run: (api: { token: (email: string) => Promise<string>; patch: (token: string, body: unknown) => Promise<Response>; me: (token: string) => Promise<Profile> }) => Promise<void>,
): Promise<void> {
  const runtime: ReceptionistRuntime = {
    enabled: true,
    pool,
    encryptionKey: testEncryptionKey(),
    liveAnnounceDelayMs: 0,
  };
  const server = createApp({ receptionist: runtime }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  try {
    await run({
      token: async (email) => {
        const client = await pool.query<{ id: string }>("select id from clients where contact_email = $1", [email]);
        const issued = await issueCompanionLink(pool, client.rows[0].id, new Date());
        const verified = await fetch(`${base}/api/amber/auth/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: issued.token }),
        });
        return ((await verified.json()) as { token: string }).token;
      },
      patch: (token, body) =>
        fetch(`${base}/api/amber/settings`, {
          method: "PATCH",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }),
      me: async (token) =>
        (await (await fetch(`${base}/api/amber/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as Profile,
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test("a school can be away until a date, and the app is told when it ends", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    await seedSchool(pool, "sam@alpha.test");
    await withApp(pool, async (api) => {
      const token = await api.token("sam@alpha.test");
      const until = inDays(3);
      const saved = await api.patch(token, { availability_override: "out_of_hours", availability_until: until });
      assert.equal(saved.status, 200);
      const body = (await saved.json()) as Profile;
      assert.equal(body.availability_override, "out_of_hours");
      assert.equal(new Date(body.availability_until ?? "").getTime(), new Date(until).getTime());
    });
  });
});

test("after the end time the receptionist answers again with nothing running, and a restart cannot stick", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const id = await seedSchool(pool, "sam@alpha.test");
    await pool.query("update clients set availability_override = 'on_lesson', availability_until = now() + interval '1 hour' where id = $1", [id]);
    assert.equal((await getClient(pool, id))?.availability_override, "on_lesson", "still away before the end time");

    await pool.query("update clients set availability_until = now() - interval '1 second' where id = $1", [id]);
    assert.equal((await getClient(pool, id))?.availability_override, "answering", "answering once the time has passed");

    await withApp(pool, async (api) => {
      const profile = await api.me(await api.token("sam@alpha.test"));
      assert.equal(profile.availability_override, "answering");
      assert.equal(profile.availability_until, null);
    });
  });
});

test("a setting with no end time behaves exactly as before", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const id = await seedSchool(pool, "sam@alpha.test");
    await withApp(pool, async (api) => {
      const token = await api.token("sam@alpha.test");
      const saved = (await (await api.patch(token, { availability_override: "on_lesson" })).json()) as Profile;
      assert.equal(saved.availability_override, "on_lesson");
      assert.equal(saved.availability_until, null);
    });
    await pool.query("update clients set updated_at = now() - interval '400 days' where id = $1", [id]);
    assert.equal((await getClient(pool, id))?.availability_override, "on_lesson", "no end time never expires");
  });
});

test("Answering, or a new setting, clears any end time", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    await seedSchool(pool, "sam@alpha.test");
    await withApp(pool, async (api) => {
      const token = await api.token("sam@alpha.test");
      await api.patch(token, { availability_override: "on_lesson", availability_until: inDays(2) });

      const changed = (await (await api.patch(token, { availability_override: "out_of_hours" })).json()) as Profile;
      assert.equal(changed.availability_override, "out_of_hours");
      assert.equal(changed.availability_until, null, "a new setting without a time clears the old one");

      await api.patch(token, { availability_override: "on_lesson", availability_until: inDays(2) });
      const answering = (await (
        await api.patch(token, { availability_override: "answering", availability_until: inDays(2) })
      ).json()) as Profile;
      assert.equal(answering.availability_override, "answering");
      assert.equal(answering.availability_until, null, "Answering never has an end time");
    });
  });
});

test("the end time must be a real future time within 60 days, and needs an away setting", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    await seedSchool(pool, "sam@alpha.test");
    await withApp(pool, async (api) => {
      const token = await api.token("sam@alpha.test");
      for (const bad of [inDays(-1), inDays(61), "tomorrow", 12345, "2026-13-45"]) {
        const result = await api.patch(token, { availability_override: "on_lesson", availability_until: bad });
        assert.equal(result.status, 400, `rejects ${String(bad)}`);
      }
      const edge = await api.patch(token, { availability_override: "on_lesson", availability_until: inDays(59) });
      assert.equal(edge.status, 200);
      // Nothing was saved by the rejected attempts, and an end time alone needs an away setting.
      await api.patch(token, { availability_override: "answering" });
      const alone = await api.patch(token, { availability_until: inDays(2) });
      assert.equal(alone.status, 400);
      assert.equal((await api.me(token)).availability_override, "answering");
    });
  });
});

test("one school's away time never changes another school", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    await seedSchool(pool, "sam@alpha.test");
    const beta = await seedSchool(pool, "pat@beta.test");
    await withApp(pool, async (api) => {
      await api.patch(await api.token("sam@alpha.test"), { availability_override: "on_lesson", availability_until: inDays(5) });
      const other = await api.me(await api.token("pat@beta.test"));
      assert.equal(other.availability_override, "answering");
      assert.equal(other.availability_until, null);
    });
    assert.equal((await getClient(pool, beta))?.availability_override, "answering");
  });
});
