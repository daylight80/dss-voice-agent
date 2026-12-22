import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { instructionsForCall, renderClientScript, withCurrentFacts } from "../../src/receptionist/script/render.js";
import { latestApprovedScript, getClient } from "../../src/receptionist/clients/repo.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const OPEN = new Date("2026-01-06T10:00:00.000Z");

type Profile = { school: { areas: string[]; prices: Array<{ label: string; amount_pence: number }> } };

test("the facts section is rebuilt from current settings and the approved rules stay as they are", () => {
  const before = sampleFacts({ areas: ["Reigate"], prices: [{ label: "One hour lesson", amount_pence: 3500 }] });
  const stored = renderClientScript(before).instructions;
  const after = { ...before, areas: ["Reigate", "Redhill"], prices: [{ label: "One hour lesson", amount_pence: 4000 }] };
  const live = withCurrentFacts(stored, after);
  assert.ok(live.includes("Reigate; Redhill"));
  assert.ok(live.includes("\u00a340"));
  assert.ok(!live.includes("\u00a335"));
  assert.equal(live.split("BEGIN FACTS").length, 2);
  // Everything outside the facts section is untouched.
  const rules = (text: string) => text.slice(0, text.indexOf("BEGIN FACTS")) + text.slice(text.indexOf("END FACTS"));
  assert.equal(rules(live), rules(stored));
  // Unchanged settings give exactly the stored text, and text with no facts section is returned as it was.
  assert.equal(withCurrentFacts(stored, before), stored);
  assert.equal(withCurrentFacts("No facts here", after), "No facts here");
  const call = instructionsForCall({ base: stored, facts: after, now: OPEN, bankHolidays: false });
  assert.ok(call.includes("Reigate; Redhill"));
});

test("a school can change its areas and prices and the next call uses them", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const facts = sampleFacts({ contact_email: "sam@alpha.test", school_name: "Alpha Driving School", notify_emails: ["sam@alpha.test"] });
    const rendered = renderClientScript(facts);
    await pool.query(
      `insert into script_versions (client_id, version, greeting, instructions, keyterms, facts_snapshot, approved_at)
       values ($1, 1, $2, $3, $4, $5::jsonb, now())`,
      [school, rendered.greeting, rendered.instructions, rendered.keyterms, JSON.stringify(facts)],
    );
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const saved = await patch(
        base,
        "/api/amber/settings",
        {
          areas: ["  Reigate ", "Redhill", "reigate"],
          prices: [
            { label: "One hour lesson", amount_pence: 3800 },
            { label: "Block of ten", amount_pence: 36000 },
          ],
        },
        token,
      );
      assert.equal(saved.status, 200);
      const profile = (await (await get(base, "/api/amber/me", token)).json()) as Profile;
      assert.deepEqual(profile.school.areas, ["Reigate", "Redhill"]);
      assert.deepEqual(profile.school.prices, [
        { label: "One hour lesson", amount_pence: 3800 },
        { label: "Block of ten", amount_pence: 36000 },
      ]);
      const client = await getClient(pool, school);
      const script = await latestApprovedScript(pool, school);
      assert.ok(client && script);
      const live = instructionsForCall({ base: script.instructions, facts: client.facts as never, now: OPEN, bankHolidays: false });
      assert.ok(live.includes("Reigate; Redhill"));
      assert.ok(live.includes("\u00a338"));
      assert.ok(live.includes("\u00a3360"));
    } finally {
      await close();
    }
  });
});

test("areas and prices are checked and nothing is saved when one is wrong", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const bad: Array<[unknown, string]> = [
        [{ areas: [] }, "areas"],
        [{ areas: ["  ", ""] }, "areas"],
        [{ areas: "Reigate" }, "areas"],
        [{ areas: Array.from({ length: 21 }, (_, i) => `Town ${i}`) }, "areas"],
        [{ areas: ["x".repeat(61)] }, "areas"],
        [{ prices: [{ label: "Lesson", amount_pence: -1 }] }, "prices"],
        [{ prices: [{ label: "Lesson", amount_pence: 12.5 }] }, "prices"],
        [{ prices: [{ label: "Lesson", amount_pence: "35" }] }, "prices"],
        [{ prices: [{ label: "", amount_pence: 3500 }] }, "prices"],
        [{ prices: Array.from({ length: 31 }, (_, i) => ({ label: `P${i}`, amount_pence: 100 })) }, "prices"],
        [{ prices: "free" }, "prices"],
      ];
      for (const [body, field] of bad) {
        const res = await patch(base, "/api/amber/settings", body, token);
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
        const json = (await res.json()) as { errors?: Record<string, string> };
        assert.ok(json.errors?.[field], field);
      }
      // A good receptionist name next to a bad price is not saved either.
      const mixed = await patch(base, "/api/amber/settings", { receptionist_name: "Mia", prices: [{ label: "L", amount_pence: -5 }] }, token);
      assert.equal(mixed.status, 400);
      const profile = (await (await get(base, "/api/amber/me", token)).json()) as Profile & { receptionist_name: string };
      assert.deepEqual(profile.school.areas, ["Reigate"]);
      assert.deepEqual(profile.school.prices, []);
      assert.notEqual(profile.receptionist_name, "Mia");
      // No prices at all is allowed and clears them.
      const cleared = await patch(base, "/api/amber/settings", { prices: [] }, token);
      assert.equal(cleared.status, 200);
      const clientRow = await pool.query("select id from clients where id = $1", [school]);
      assert.equal(clientRow.rowCount, 1);
    } finally {
      await close();
    }
  });
});

test("one school cannot change another school's areas or prices", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    await seedSchool(pool);
    const other = await seedSchool(pool, { email: "jo@beta.test", school: "Beta Driving School" });
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const saved = await patch(base, "/api/amber/settings", { areas: ["Guildford"], prices: [{ label: "Lesson", amount_pence: 5000 }] }, token);
      assert.equal(saved.status, 200);
      const row = await pool.query<{ facts: { areas: string[]; prices: unknown[] } }>("select facts from clients where id = $1", [other]);
      assert.deepEqual(row.rows[0].facts.areas, ["Reigate"]);
      assert.deepEqual(row.rows[0].facts.prices, []);
    } finally {
      await close();
    }
  });
});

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

async function signIn(pool: pg.Pool, base: string, email: string): Promise<string> {
  const client = await pool.query<{ id: string }>("select id from clients where contact_email = $1", [email]);
  const issued = await issueCompanionLink(pool, client.rows[0].id, OPEN);
  const verified = await post(base, "/api/amber/auth/verify", { token: issued.token });
  assert.equal(verified.status, 200);
  return ((await verified.json()) as { token: string }).token;
}

async function listen(
  pool: pg.Pool,
  extra?: Partial<ReceptionistRuntime>,
): Promise<{ base: string; close: () => Promise<void> }> {
  const runtime: ReceptionistRuntime = {
    enabled: true,
    pool,
    encryptionKey: testEncryptionKey(),
    now: extra?.now ?? (() => OPEN),
    fetchImpl: extra?.fetchImpl,
    liveAnnounceDelayMs: 0,
  };
  const app = createApp({ receptionist: runtime });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function patch(base: string, path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function get(base: string, path: string, token: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

async function post(base: string, path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}
