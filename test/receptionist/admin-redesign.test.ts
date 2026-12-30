import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { issueAdminLink, openAdminLink } from "../../src/receptionist/admin/pages.js";
import { csrfToken } from "../../src/receptionist/onboarding/session.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const day = 86_400_000;

async function seed(pool: pg.Pool): Promise<{ school: string; pooled: Record<string, string> }> {
  const add = async (name: string, status: string, extra = "") => {
    const { rows } = await pool.query<{ id: string }>(
      `insert into clients (school_name, plan, status, contact_email, facts) values ($1, 'entry', $2, $3, '{}') returning id`,
      [name, status, `${name.replace(/\W/g, "")}@example.test`],
    );
    if (extra) await pool.query(`update clients set ${extra} where id = $1`, [rows[0].id]);
    return rows[0].id;
  };
  const future = new Date(Date.now() + 10 * day).toISOString();
  const past = new Date(Date.now() - day).toISOString();
  const school = await add("Alpha School", "active");
  await add("Bravo School", "active", `trial_ends_at = '${future}'`);
  await add("Lapsed School", "paused", `trial_ends_at = '${future}', trial_lapsed_at = '${past}'`);
  await add("Cancelled School", "cancelling", `trial_ends_at = '${future}', trial_cancelled_at = '${past}'`);
  await add("Converted School", "paused", `trial_ends_at = '${future}', trial_converted_at = '${past}'`);
  await add("Ended School", "paused", `trial_ends_at = '${past}'`);
  await add("Gone School", "closed", `trial_ends_at = '${future}'`);
  await add("Waiting School", "awaiting_approval");
  await add("Unpaid School", "payment_failed");
  const pooled: Record<string, string> = {};
  for (const [e164, state, held] of [
    ["+443300000201", "available", null],
    ["+443300000202", "available", null],
    ["+443300000203", "held", "2027-01-18T12:00:00Z"],
    ["+443300000204", "pending_registration", null],
  ] as const) {
    const { rows } = await pool.query<{ id: string }>(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state, held_until)
       values ($1, 'local', 'sid', 'bundle', $2, $3) returning id`,
      [e164, state, held],
    );
    pooled[state] ??= rows[0].id;
  }
  return { school, pooled };
}

async function withAdmin(run: (ctx: { pool: pg.Pool; get: (path: string, signedIn?: boolean) => Promise<string>; csrf: string; school: string }) => Promise<void>) {
  const savedEmail = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  try {
    await withSchema(async (pool) => {
      const { school } = await seed(pool);
      const app = createApp({ receptionist: { enabled: true, pool, encryptionKey: testEncryptionKey(), sendMail: async () => {} } });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const session = await openAdminLink(pool, (await issueAdminLink(pool, "grant@dss.test", new Date()))!, new Date());
      const { rows } = await pool.query<{ csrf_secret: string }>("select csrf_secret from sessions where id = $1", [session]);
      try {
        const get = async (path: string, signedIn = true) =>
          (await fetch(base + path, { headers: signedIn ? { cookie: `amber_session=${session}` } : {} })).text();
        await run({ pool, get, csrf: csrfToken(rows[0].csrf_secret), school });
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  } finally {
    if (savedEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = savedEmail;
  }
}

/** One line per form: method, action, hidden action value and field names. */
function forms(html: string, csrf: string): string[] {
  return [...html.matchAll(/<form method="([^"]+)" action="([^"]+)">([\s\S]*?)<\/form>/g)].map(([, method, action, body]) => {
    assert.ok(body.includes(`name="csrf" value="${csrf}"`), `form for ${action} carries the session CSRF token`);
    const names = [...body.matchAll(/ name="([^"]+)"/g)].map((match) => match[1]).filter((name) => name !== "csrf");
    const value = body.match(/name="action" value="([^"]+)"/)?.[1] ?? "";
    return `${method} ${action.replace(/clients\/[0-9a-f-]+/, "clients/:id")} ${value} ${names.join(",")}`;
  });
}

test("every admin form keeps its action, method and field names", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ get, csrf, school }) => {
    const main = forms(await get("/amber/admin"), csrf).filter((line) => !line.includes(" /amber/admin/logout "));
    const pool = "post /amber/admin";
    for (const expected of [
      `${pool} update_pool_secret action,pool_id,webhook_secret`,
      `${pool} mark_pool_available action,pool_id`,
      `${pool} retire_pool action,pool_id,confirm`,
      `${pool} retry_pool_registration action,pool_id`,
      `${pool} complete_pool_registration action,pool_id,xai_phone_id,webhook_secret,confirm_webhook`,
      `${pool} discard_pool_number action,pool_id`,
      `${pool} add_pool action,e164,number_type,twilio_number_sid,xai_phone_id,webhook_secret`,
      `${pool} add_register_pool action,e164,number_type,twilio_number_sid,confirm_register`,
      `${pool} purge action`,
    ]) assert.ok(main.includes(expected), expected);
    // Three wired-up rows with secret and availability forms, two retirable, one pending with three, two add forms, one purge.
    assert.equal(main.length, 14, main.join("\n"));

    const page = "post /amber/admin/clients/:id";
    assert.deepEqual(forms(await get(`/amber/admin/clients/${school}`), csrf).filter((line) => !line.includes("logout")).sort(), [
      `${page} cancel action`,
      `${page} delete_school action,confirm`,
      `${page} erase action,value`,
      `${page} pause action`,
      `${page} rerender action,value`,
      `${page} resume action`,
      `${page} retry action`,
    ]);
  });
});

test("the school list is a table under read-only summary counts", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ get }) => {
    const html = await get("/amber/admin");
    const cards = Object.fromEntries([...html.matchAll(/<strong>(\d+)<\/strong> <span>([^<]+)<\/span>/g)].map((m) => [m[2], Number(m[1])]));
    assert.deepEqual(cards, {
      "Active schools": 2,
      "On trial": 1,
      "Awaiting approval": 1,
      "Available numbers": 2,
      "Held numbers": 1,
      "Failed payments": 1,
    });
    for (const column of ["School", "Plan", "Status", "Number", "Minutes used", "Trial"]) {
      assert.ok(html.includes(`<th scope="col">${column}</th>`), column);
    }
    assert.match(html, /<td data-label="Status"><span class="badge [^"]*">Awaiting approval<\/span>/);
    assert.match(html, /held until 18 January 2027/);
    assert.equal(html.includes("2027-01-18T"), false);
    assert.match(html, /href="#pool"/);
    assert.match(html, /\/amber\/static\/admin\.css\?v=[0-9a-f]{12}/);
  });
});

test("signed-out visitors see only the sign-in page, and public pages are not restyled", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ get, school }) => {
    for (const path of ["/amber/admin", `/amber/admin/clients/${school}`]) {
      const html = await get(path, false);
      assert.match(html, /Send sign-in link/);
      assert.match(html, /admin\.css/);
      for (const secret of ["Alpha School", "Number pool", "Active schools", "Back to schools"]) {
        assert.equal(html.includes(secret), false, secret);
      }
    }
    for (const path of ["/amber/onboarding", "/amber/approval", "/amber/delete-account"]) {
      const html = await get(path, false);
      assert.match(html, /\/amber\/static\/amber\.css/, path);
      assert.equal(html.includes("admin.css"), false, path);
    }
  });
});
