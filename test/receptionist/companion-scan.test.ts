import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { createAppSession } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { settleScans } from "../../src/receptionist/scan/job.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const PAGE = `<html><head><title>Alpha Driving</title></head><body>
<p>Manual and automatic lessons, refresher lessons, motorway lessons and Pass Plus.</p>
<p>One hour lesson £42</p></body></html>`;

test("services can be edited, and a scan only suggests additions that the school saves itself", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
    const facts = {
      ...sampleFacts(),
      lesson_types: { manual: true, automatic: false, intensive: false, refresher: false, pass_plus: false, motorway: false },
      prices: [{ label: "One hour lesson", amount_pence: 3900 }],
    };
    await pool.query("update clients set facts = $2::jsonb, website_url = $3 where id = $1", [
      id,
      JSON.stringify(facts),
      "https://alpha-driving.test/",
    ]);
    const runtime: ReceptionistRuntime = {
      enabled: true,
      pool,
      encryptionKey: testEncryptionKey(),
      scan: {
        lookup: async () => ["93.184.216.34"],
        fetchImpl: (async (input: string | URL) =>
          String(input).endsWith("robots.txt")
            ? new Response("", { status: 404 })
            : new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch,
        sleep: async () => undefined,
      },
    };
    const server = createApp({ receptionist: runtime }).listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/amber`;
      const { token } = await createAppSession(pool, id, new Date());
      const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
      const me = async () =>
        (await (await fetch(`${base}/me`, { headers })).json()) as {
          app_scans_left: number;
          school: { services: Record<string, boolean>; prices: Array<{ amount_pence: number }> };
        };
      const patch = (body: unknown) => fetch(`${base}/settings`, { method: "PATCH", headers, body: JSON.stringify(body) });

      assert.equal((await me()).school.services.manual, true);
      assert.equal((await patch({ services: { manual: false } })).status, 400, "one service must stay on");
      assert.equal((await patch({ services: { boats: true } })).status, 400);
      assert.equal((await patch({ services: { automatic: true } })).status, 200);
      assert.equal((await me()).school.services.automatic, true);

      const scan = async () => fetch(`${base}/scan`, { method: "POST", headers, body: "{}" });
      const started = await scan();
      assert.equal(started.status, 202);
      const { scan_id } = (await started.json()) as { scan_id: string };
      await settleScans();
      const result = (await (await fetch(`${base}/scan/${scan_id}`, { headers })).json()) as {
        status: string;
        suggestions: { services: string[]; prices: Array<{ amount_pence: number; current_amount_pence: number | null }> };
      };
      assert.equal(result.status, "done");
      assert.deepEqual(result.suggestions.services, ["refresher", "motorway", "pass_plus"]);
      assert.equal(result.suggestions.prices[0]?.amount_pence, 4200);
      const after = await me();
      assert.equal(after.school.prices[0]?.amount_pence, 3900, "a scan changes nothing by itself");
      assert.equal(after.school.services.motorway, false);
      assert.equal(after.app_scans_left, 2);

      assert.equal((await scan()).status, 202);
      assert.equal((await scan()).status, 202);
      assert.equal((await scan()).status, 429);
      await settleScans();

      const other = await insertClient(pool, { plan: "entry", contactEmail: "pat@beta.test" });
      const outsider = await createAppSession(pool, other, new Date());
      const peek = await fetch(`${base}/scan/${scan_id}`, { headers: { authorization: `Bearer ${outsider.token}` } });
      assert.equal(peek.status, 404);
    } finally {
      server.close();
    }
  });
});

test("Aurora can be stored as a school's voice and stays in step", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
    const row = await pool.query<{ voice: string; voice_id: string }>(
      "update clients set voice_id = 'aurora' where id = $1 returning voice, voice_id",
      [id],
    );
    assert.deepEqual(row.rows[0], { voice: "aurora", voice_id: "aurora" });
  });
});
