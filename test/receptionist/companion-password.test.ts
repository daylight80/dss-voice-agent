import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { createAppSession } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const EMAIL = "sam@alpha.test";
const PASSWORD = "correct horse battery";

async function withApp(run: (ctx: {
  pool: pg.Pool;
  clientId: string;
  token: string;
  call: (path: string, body?: unknown, token?: string) => Promise<Response>;
}) => Promise<void>): Promise<void> {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const clientId = await insertClient(pool, { plan: "entry", contactEmail: EMAIL });
    const runtime: ReceptionistRuntime = { enabled: true, pool, encryptionKey: testEncryptionKey() };
    const server = createApp({ receptionist: runtime }).listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const { token } = await createAppSession(pool, clientId, new Date());
      const call = (path: string, body?: unknown, bearer?: string) =>
        fetch(`${base}/api/amber${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      await run({ pool, clientId, token, call });
    } finally {
      server.close();
    }
  });
}

test("a signed-in school sets a password, stored only as a hash, and signs in with it", { skip: databaseSkip }, async () => {
  await withApp(async ({ pool, clientId, token, call }) => {
    assert.equal(((await (await call("/me", undefined, token)).json()) as { has_password: boolean }).has_password, false);
    assert.equal((await call("/password", { password: PASSWORD })).status, 401);
    assert.equal((await call("/password", { password: "short" }, token)).status, 400);
    assert.equal((await call("/password", { password: PASSWORD }, token)).status, 200);

    const stored = await pool.query<{ password_hash: string }>("select password_hash from clients where id = $1", [clientId]);
    assert.match(stored.rows[0].password_hash, /^scrypt\$/);
    assert.ok(!stored.rows[0].password_hash.includes(PASSWORD));

    const me = (await (await call("/me", undefined, token)).json()) as { has_password: boolean };
    assert.equal(me.has_password, true);
    assert.ok(!JSON.stringify(me).includes("scrypt"));

    const signedIn = await call("/auth/password-login", { email: "SAM@alpha.test", password: PASSWORD });
    assert.equal(signedIn.status, 200);
    const body = (await signedIn.json()) as { token: string };
    assert.equal((await call("/me", undefined, body.token)).status, 200);
  });
});

test("wrong email, wrong password, no password and closed accounts look the same", { skip: databaseSkip }, async () => {
  await withApp(async ({ pool, clientId, token, call }) => {
    const refusal = async (email: string, password: string) => {
      const res = await call("/auth/password-login", { email, password });
      return { status: res.status, body: await res.json() };
    };
    const noPassword = await refusal(EMAIL, PASSWORD);
    assert.equal(noPassword.status, 401);
    await call("/password", { password: PASSWORD }, token);
    assert.deepEqual(await refusal(EMAIL, "wrong password here"), noPassword);
    assert.deepEqual(await refusal("nobody@alpha.test", PASSWORD), noPassword);
    await pool.query("update clients set status = 'closed' where id = $1", [clientId]);
    assert.deepEqual(await refusal(EMAIL, PASSWORD), noPassword);
  });
});

test("repeated wrong attempts are refused, even with the right password", { skip: databaseSkip }, async () => {
  await withApp(async ({ token, call }) => {
    await call("/password", { password: PASSWORD }, token);
    for (let i = 0; i < 8; i += 1) {
      assert.equal((await call("/auth/password-login", { email: EMAIL, password: "wrong password here" })).status, 401);
    }
    const blocked = await call("/auth/password-login", { email: EMAIL, password: PASSWORD });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  });
});

test("changing the password signs out other devices and drops their push tokens", { skip: databaseSkip }, async () => {
  await withApp(async ({ pool, clientId, token, call }) => {
    const other = await createAppSession(pool, clientId, new Date());
    assert.equal((await call("/push-token", { expo_push_token: "ExponentPushToken[old]", platform: "android" }, other.token)).status, 200);
    assert.equal((await call("/password", { password: PASSWORD }, token)).status, 200);
    assert.equal((await call("/me", undefined, token)).status, 200);
    assert.equal((await call("/me", undefined, other.token)).status, 401);
    const left = await pool.query<{ n: number }>("select count(*)::int as n from client_push_tokens where client_id = $1", [clientId]);
    assert.equal(left.rows[0].n, 0);
  });
});

test("sign-in code guesses are limited per email, whatever address they come from", { skip: databaseSkip }, async () => {
  await withApp(async ({ call }) => {
    // Each request arrives with a different forwarded address, as a spread-out attacker would.
    let address = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) =>
      real(input, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), "x-forwarded-for": `203.0.113.${(address += 1)}` },
      });
    try {
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await call("/auth/verify", { email: EMAIL, code: "000000" })).status, 401);
      }
      assert.equal((await call("/auth/verify", { email: EMAIL.toUpperCase(), code: "000000" })).status, 429);
      assert.equal((await call("/auth/verify", { email: "other@alpha.test", code: "000000" })).status, 401);
    } finally {
      globalThis.fetch = real;
    }
  });
});
