import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { issueAdminLink, openAdminLink, resetAdminLoginLimitsForTests } from "../../src/receptionist/admin/pages.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const EMAIL = "grant@dss.test";
const PASSWORD = "correct horse battery staple";
const WRONG = "That email or password is not right.";
const LOCKED = "Password sign-in is locked for a short time. Use an emailed sign-in link, or try again later.";

type Reply = { status: number; html: string; setCookie: string; location: string; retryAfter: string };
type Browser = {
  get: (path: string) => Promise<Reply>;
  post: (path: string, fields: Record<string, string>) => Promise<Reply>;
  cookie: () => string;
};
type Ctx = {
  pool: pg.Pool;
  mails: ReceptionistMail[];
  logs: string[];
  clock: { now: Date };
  browser: () => Browser;
  linkSignIn: () => Promise<Browser>;
  passwordSignIn: (password?: string, email?: string) => Promise<{ reply: Reply; browser: Browser }>;
};

async function withAdmin(run: (ctx: Ctx) => Promise<void>): Promise<void> {
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = EMAIL;
  resetAdminLoginLimitsForTests();
  const logs: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const clock = { now: new Date() };
      const app = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: testEncryptionKey(),
          now: () => clock.now,
          sendMail: async (message) => void mails.push(message),
        },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

      const browser = (): Browser => {
        const jar = new Map<string, string>();
        const send = async (path: string, init: RequestInit): Promise<Reply> => {
          const response = await fetch(base + path, {
            ...init,
            redirect: "manual",
            headers: { ...init.headers, cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") },
          });
          for (const cookie of response.headers.getSetCookie()) {
            const [name, value] = cookie.split(";")[0].split("=");
            if (value) jar.set(name, value);
            else jar.delete(name);
          }
          return {
            status: response.status,
            html: await response.text(),
            setCookie: response.headers.getSetCookie().join("\n"),
            location: response.headers.get("location") ?? "",
            retryAfter: response.headers.get("retry-after") ?? "",
          };
        };
        return {
          get: (path) => send(path, {}),
          post: (path, fields) =>
            send(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }),
          cookie: () => jar.get("amber_session") ?? "",
        };
      };

      const linkSignIn = async () => {
        const visitor = browser();
        const token = (await issueAdminLink(pool, EMAIL, clock.now))!;
        const opened = await visitor.post(`/amber/admin/magic?t=${encodeURIComponent(token)}`, {});
        assert.equal(opened.status, 302);
        return visitor;
      };
      const passwordSignIn = async (password = PASSWORD, email = EMAIL) => {
        const visitor = browser();
        const csrf = csrfFrom((await visitor.get("/amber/admin")).html);
        const reply = await visitor.post("/amber/admin/password", { csrf, email, password });
        return { reply, browser: visitor };
      };

      try {
        await run({ pool, mails, logs, clock, browser, linkSignIn, passwordSignIn });
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  } finally {
    Object.assign(console, originals);
    if (saved === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = saved;
    resetAdminLoginLimitsForTests();
  }
}

const csrfFrom = (html: string) => html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

async function setPassword(visitor: Browser, password: string, confirm = password): Promise<Reply> {
  const csrf = csrfFrom((await visitor.get("/amber/admin/account")).html);
  return visitor.post("/amber/admin/account", { csrf, new_password: password, confirm_password: confirm });
}

const actions = async (pool: pg.Pool) =>
  (await pool.query<{ action: string }>("select action from audit_log order by id")).rows.map((row) => row.action);

test("a password is set only from a link session, and stored only as a scrypt hash", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ pool, linkSignIn, passwordSignIn }) => {
    const link = await linkSignIn();
    for (const [password, confirm, problem] of [
      ["elevenchars", "elevenchars", /at least 12 characters/],
      ["a".repeat(201), "a".repeat(201), /no more than 200 characters/],
      [PASSWORD, `${PASSWORD}!`, /do not match/],
    ] as const) {
      const refused = await setPassword(link, password, confirm);
      assert.equal(refused.status, 400);
      assert.match(refused.html, problem);
    }
    assert.equal((await pool.query("select 1 from admin_auth where password_hash is not null")).rowCount, 0);

    const saved = await setPassword(link, PASSWORD);
    assert.equal(saved.status, 303);
    assert.match((await link.get(saved.location)).html, /Password saved/);
    const { rows } = await pool.query<{ password_hash: string }>("select password_hash from admin_auth");
    assert.match(rows[0].password_hash, /^scrypt\$[^$]+\$[^$]+$/);
    assert.equal(rows[0].password_hash.includes(PASSWORD), false);

    const { browser: byPassword } = await passwordSignIn();
    const account = await byPassword.get("/amber/admin/account");
    assert.equal(account.html.includes("new_password"), false);
    assert.match(account.html, /sign-in link/);
    const refused = await byPassword.post("/amber/admin/account", {
      csrf: csrfFrom(account.html),
      new_password: "another long password",
      confirm_password: "another long password",
    });
    assert.equal(refused.status, 403);
    assert.equal((await pool.query<{ password_hash: string }>("select password_hash from admin_auth")).rows[0].password_hash, rows[0].password_hash);
  });
});

test("the right password signs in like a link does; every failure looks the same", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ pool, clock, linkSignIn, passwordSignIn }) => {
    const none = await passwordSignIn();
    assert.equal(none.reply.status, 401);
    assert.match(none.reply.html, new RegExp(WRONG));

    await setPassword(await linkSignIn(), PASSWORD);
    for (const [password, email] of [["wrong password here", EMAIL], [PASSWORD, "someone@else.test"]]) {
      const { reply, browser } = await passwordSignIn(password, email);
      assert.equal(reply.status, 401);
      assert.match(reply.html, new RegExp(WRONG));
      assert.equal(browser.cookie(), "");
    }

    const { reply, browser } = await passwordSignIn(PASSWORD, "  GRANT@dss.test ");
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/amber/admin");
    for (const part of [/HttpOnly/, /Secure/, /SameSite=Lax/, /Path=\/amber/, /Max-Age=43200/]) assert.match(reply.setCookie, part);
    const { rows } = await pool.query<{ signed_in_with: string; expires_at: Date }>("select signed_in_with, expires_at from sessions where id = $1", [
      browser.cookie(),
    ]);
    assert.equal(rows[0].signed_in_with, "password");
    assert.equal(rows[0].expires_at.getTime(), clock.now.getTime() + 12 * 60 * 60 * 1000);
    assert.match((await browser.get("/amber/admin")).html, /Purge expired records/);
    // Admin actions work from a password session.
    const csrf = csrfFrom((await browser.get("/amber/admin")).html);
    assert.equal((await browser.post("/amber/admin", { csrf, action: "purge" })).status, 303);
  });
});

test("five failures lock password sign-in for 15 minutes, with one alert; the link still works", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ pool, mails, clock, linkSignIn, passwordSignIn }) => {
    await setPassword(await linkSignIn(), PASSWORD);
    mails.length = 0;
    for (let attempt = 0; attempt < 5; attempt++) assert.equal((await passwordSignIn("wrong password here")).reply.status, 401);

    for (const password of [PASSWORD, "wrong password here"]) {
      const { reply } = await passwordSignIn(password);
      assert.equal(reply.status, 429);
      assert.match(reply.html, new RegExp(LOCKED));
      assert.ok(Number(reply.retryAfter) > 0 && Number(reply.retryAfter) <= 900);
    }
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, EMAIL);
    assert.match(mails[0].text, /locked/);

    clock.now = new Date(clock.now.getTime() + 15 * 60_000 + 1000);
    assert.equal((await passwordSignIn()).reply.status, 303);

    for (let attempt = 0; attempt < 5; attempt++) await passwordSignIn("wrong password here");
    assert.equal((await passwordSignIn()).reply.status, 429);
    await linkSignIn();
    assert.equal((await passwordSignIn()).reply.status, 303);
    assert.equal((await actions(pool)).filter((action) => action === "admin_password_locked").length, 2);
  });
});

test("changing the password ends other admin sessions, and sign-out ends the current one", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ pool, linkSignIn, passwordSignIn }) => {
    const current = await linkSignIn();
    await setPassword(current, PASSWORD);
    const { browser: other } = await passwordSignIn();
    await setPassword(current, "a different long password");
    assert.match((await other.get("/amber/admin")).html, /Send sign-in link/);
    const home = await current.get("/amber/admin");
    assert.match(home.html, /Purge expired records/);

    const session = current.cookie();
    const out = await current.post("/amber/admin/logout", { csrf: csrfFrom(home.html) });
    assert.equal(out.status, 303);
    assert.equal(current.cookie(), "");
    assert.equal((await pool.query("select 1 from sessions where id = $1", [session])).rowCount, 0);
    const list = await actions(pool);
    for (const action of ["admin_link_sign_in", "admin_password_set", "admin_password_sign_in", "admin_password_changed", "admin_sign_out"]) {
      assert.ok(list.includes(action), action);
    }
  });
});

test("a missing or wrong CSRF token changes nothing", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ pool, browser, linkSignIn }) => {
    const link = await linkSignIn();
    const signedOut = browser();
    await signedOut.get("/amber/admin");
    for (const csrf of ["", "wrong"]) {
      assert.equal((await signedOut.post("/amber/admin/password", { csrf, email: EMAIL, password: PASSWORD })).status, 400);
      assert.equal((await link.post("/amber/admin/account", { csrf, new_password: PASSWORD, confirm_password: PASSWORD })).status, 400);
      assert.equal((await link.post("/amber/admin/logout", { csrf })).status, 400);
    }
    assert.equal((await pool.query("select 1 from admin_auth where password_hash is not null or failed_count > 0")).rowCount, 0);
    assert.equal((await pool.query("select 1 from sessions where id = $1", [link.cookie()])).rowCount, 1);
  });
});

test("no password, hash or session ID reaches logs, audit rows or emails", { skip: databaseSkip }, async () => {
  await withAdmin(async ({ pool, mails, logs, linkSignIn, passwordSignIn }) => {
    const link = await linkSignIn();
    await setPassword(link, PASSWORD);
    const { browser } = await passwordSignIn();
    for (let attempt = 0; attempt < 5; attempt++) await passwordSignIn("guessed password value");
    const { rows } = await pool.query<{ password_hash: string }>("select password_hash from admin_auth");
    const audit = await pool.query("select actor, action, meta from audit_log");
    const everything = [...logs, JSON.stringify(audit.rows), ...mails.map((mail) => JSON.stringify(mail))].join("\n");
    for (const secret of [PASSWORD, "guessed password value", rows[0].password_hash, link.cookie(), browser.cookie()]) {
      assert.ok(secret);
      assert.equal(everything.includes(secret), false);
    }
  });
});
