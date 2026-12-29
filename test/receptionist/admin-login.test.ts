import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { resetAdminLoginLimitsForTests } from "../../src/receptionist/admin/pages.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const CONFIRMATION = "If that email address is authorised, we&#39;ve sent a sign-in link.";

test("admin login emails a magic link only for the authorised address", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["ADMIN_EMAIL", "PUBLIC_BASE_URL"]);
  process.env.ADMIN_EMAIL = "grant@dss.test";
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  resetAdminLoginLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const { base, close } = await listen(pool, mails);
      try {
        const page = await fetch(`${base}/amber/admin`);
        const html = await page.text();
        assert.equal(page.status, 200);
        assert.match(html, /Send sign-in link/);
        assert.match(html, /name="email"/);
        assert.match(html, /\/amber\/static\/amber.css/);
        assert.equal(html.includes("grant@dss.test"), false);
        assert.equal(html.includes("Georgia"), false);
        const csrf = csrfFrom(html);
        const cookie = cookieHeader(page);
        assert.ok(csrf);
        assert.match(cookie, /amber_admin_login=/);

        const authorised = await fetch(`${base}/amber/admin/login`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, email: "  GRANT@dss.test  " }),
        });
        const authorisedHtml = await authorised.text();
        assert.equal(authorised.status, 200);
        assert.match(authorisedHtml, new RegExp(escapeRegExp(CONFIRMATION)));
        assert.equal(authorisedHtml.includes("grant@dss.test"), false);
        assert.equal(mails.length, 1);
        assert.equal(mails[0].to, "grant@dss.test");
        assert.match(mails[0].text, /https:\/\/amber.example.test\/amber\/admin\/magic\?t=/);
        const token = mails[0].text.match(/\/amber\/admin\/magic\?t=([A-Za-z0-9_-]+)/)?.[1] ?? "";
        assert.ok(token);
        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token)}`, { method: "POST", redirect: "manual" });
        assert.equal(opened.status, 302);
        const links = await pool.query("select 1 from magic_links where purpose = 'admin'");
        assert.equal(links.rowCount, 1);

        const loginPage = await fetch(`${base}/amber/admin/login`);
        const loginHtml = await loginPage.text();
        const other = await fetch(`${base}/amber/admin/login`, {
          method: "POST",
          headers: { cookie: cookieHeader(loginPage), "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf: csrfFrom(loginHtml), email: "someone@else.test" }),
        });
        const otherHtml = await other.text();
        assert.equal(other.status, 200);
        assert.match(otherHtml, new RegExp(escapeRegExp(CONFIRMATION)));
        assert.equal(otherHtml.includes("someone@else.test"), false);
        assert.equal(otherHtml.includes("grant@dss.test"), false);
        assert.equal(mails.length, 1);
        const after = await pool.query("select 1 from magic_links where purpose = 'admin'");
        assert.equal(after.rowCount, 1);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetAdminLoginLimitsForTests();
  }
});

test("admin login rejects a missing or wrong CSRF token and does not send mail", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["ADMIN_EMAIL", "PUBLIC_BASE_URL"]);
  process.env.ADMIN_EMAIL = "grant@dss.test";
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  resetAdminLoginLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const { base, close } = await listen(pool, mails);
      try {
        const missing = await fetch(`${base}/amber/admin/login`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ email: "grant@dss.test" }),
        });
        assert.equal(missing.status, 400);
        const wrong = await fetch(`${base}/amber/admin/login`, {
          method: "POST",
          headers: { cookie: "amber_admin_login=not-the-nonce", "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf: "nope", email: "grant@dss.test" }),
        });
        assert.equal(wrong.status, 400);
        assert.equal(mails.length, 0);
        const links = await pool.query("select 1 from magic_links where purpose = 'admin'");
        assert.equal(links.rowCount, 0);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetAdminLoginLimitsForTests();
  }
});

test("admin login is rate limited so it cannot spam sign-in emails", { skip: databaseSkip }, async () => {
  const saved = saveEnv(["ADMIN_EMAIL", "PUBLIC_BASE_URL"]);
  process.env.ADMIN_EMAIL = "grant@dss.test";
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  resetAdminLoginLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const { base, close } = await listen(pool, mails);
      try {
        let limited = 0;
        for (let i = 0; i < 6; i += 1) {
          const page = await fetch(`${base}/amber/admin/login`);
          const html = await page.text();
          const response = await fetch(`${base}/amber/admin/login`, {
            method: "POST",
            headers: { cookie: cookieHeader(page), "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf: csrfFrom(html), email: "grant@dss.test" }),
          });
          if (response.status === 429) limited += 1;
        }
        assert.equal(limited > 0, true);
        assert.equal(mails.length <= 5, true);
        assert.equal(mails.length > 0, true);
      } finally {
        await close();
      }
    });
  } finally {
    restoreEnv(saved);
    resetAdminLoginLimitsForTests();
  }
});

test("short Amber status pages use the self-hosted Urbanist stylesheet", async () => {
  const app = createApp({
    receptionist: { enabled: true, pool: {} as never, encryptionKey: Buffer.alloc(32) },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const page = await fetch(`http://127.0.0.1:${port}/amber/welcome`);
    const html = await page.text();
    assert.equal(page.status, 400);
    assert.match(html, /\/amber\/static\/amber.css/);
    assert.match(page.headers.get("content-security-policy") ?? "", /font-src 'self'/);
    assert.equal(html.includes("Georgia"), false);
    assert.equal(html.includes("fonts.googleapis.com"), false);
    assert.match(html, /AI Call Assist by Driving School Solutions/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

async function listen(pool: import("pg").Pool, mails: ReceptionistMail[]) {
  const app = createApp({
    receptionist: {
      enabled: true,
      pool,
      encryptionKey: testEncryptionKey(),
      sendMail: async (message) => {
        mails.push(message);
      },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function csrfFrom(html: string): string {
  return html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
}

function cookieHeader(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const raw = cookies.length ? cookies : [response.headers.get("set-cookie") ?? ""];
  return raw
    .map((cookie) => cookie.split(";")[0])
    .filter(Boolean)
    .join("; ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function saveEnv(names: string[]): Array<[string, string | undefined]> {
  return names.map((name) => [name, process.env[name]]);
}

function restoreEnv(saved: Array<[string, string | undefined]>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
