import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { issueAdminLink } from "../../src/receptionist/admin/pages.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { decryptSecret } from "../../src/receptionist/db/crypto.js";
import { takePoolNumber } from "../../src/receptionist/provisioning/run.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const SECRET = "whsec-very-secret-value";
const NUMBER = "+441737555100";

type Registration = { phone_number_id: string; phone_number: string };

/** A stand-in for xAI's phone number API. Every call is recorded. */
function fakeXai() {
  const state = {
    pages: [[]] as Registration[][],
    calls: [] as Array<{ method: string; url: string; body?: any }>,
    onList: undefined as undefined | (() => Response | Promise<Response>),
    onCreate: undefined as undefined | ((body: any) => Response | Promise<Response>),
    onDelete: undefined as undefined | (() => Response),
  };
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, url, body });
    assert.ok(url.startsWith("https://api.x.ai/v2/phone-numbers"), url);
    if (method === "GET") {
      if (state.onList) return state.onList();
      const index = Number(new URL(url).searchParams.get("pagination_token") ?? 0);
      const next = index + 1 < state.pages.length ? String(index + 1) : "";
      return Response.json({ phone_numbers: state.pages[index], pagination_token: next });
    }
    if (method === "POST") {
      if (state.onCreate) return state.onCreate(body);
      return Response.json({
        phone_number: { phone_number_id: "xai-new", phone_number: body.phone_number },
        webhook: { dispatch_signing_secret: SECRET },
      });
    }
    return state.onDelete ? state.onDelete() : Response.json({});
  }) as typeof fetch;
  const sent = (method: string) => state.calls.filter((call) => call.method === method);
  return { state, fetchImpl, sent };
}

type Ctx = {
  pool: pg.Pool;
  key: Buffer;
  xai: ReturnType<typeof fakeXai>;
  /** Posts an admin form and returns the status, the page and the redirect. */
  post: (fields: Record<string, string>, path?: string) => Promise<{ status: number; text: string; location: string }>;
  page: (path?: string) => Promise<string>;
  logs: string[];
  base: string;
  cookie: string;
};

async function admin(fn: (ctx: Ctx) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
  const values: Record<string, string> = {
    ADMIN_EMAIL: "grant@dss.test",
    XAI_API_KEY: "test-xai-key",
    PUBLIC_BASE_URL: "https://amber.test",
    PROVISIONING_DRY_RUN: "true",
    TWILIO_ACCOUNT_SID: "",
    TWILIO_API_KEY_SID: "",
    TWILIO_API_KEY_SECRET: "",
    ...env,
  };
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  const logs: string[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const xai = fakeXai();
      const app = createApp({
        receptionist: { enabled: true, pool, encryptionKey: key, fetchImpl: xai.fetchImpl, provisioning: { encryptionKey: key, sleep: async () => {} } },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      try {
        const token = await issueAdminLink(pool, "grant@dss.test", new Date());
        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
        const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
        const page = async (path = "/amber/admin") => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
        const csrf = (await page()).match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
        const post: Ctx["post"] = async (fields, path = "/amber/admin") => {
          const res = await fetch(`${base}${path}`, {
            method: "POST",
            headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, ...fields }),
            redirect: "manual",
          });
          return { status: res.status, text: await res.text(), location: res.headers.get("location") ?? "" };
        };
        await fn({ pool, key, xai, post, page, logs, base, cookie });
      } finally {
        server.close();
      }
    });
  } finally {
    Object.assign(console, original);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const add = (ctx: Ctx, fields: Record<string, string> = {}) =>
  ctx.post({ action: "add_register_pool", e164: NUMBER, number_type: "local", confirm_register: "yes", ...fields });

const rows = async (pool: pg.Pool) => (await pool.query("select * from number_pool order by e164")).rows;
const only = async (pool: pg.Pool) => (await rows(pool))[0];

/** The secret must appear nowhere it can be read. */
async function secretFree(ctx: Ctx, ...texts: string[]): Promise<void> {
  const audit = await ctx.pool.query("select meta::text as meta from audit_log");
  const errors = await ctx.pool.query("select registration_error from number_pool");
  const all = [await ctx.page(), ...texts, ...ctx.logs, JSON.stringify(audit.rows), JSON.stringify(errors.rows)].join("\n");
  assert.equal(all.includes(SECRET), false);
}

for (const dryRun of ["true", "false"]) {
  test(`admin registers a number with xAI when dry run is ${dryRun}`, { skip: databaseSkip }, async () => {
    await admin(async (ctx) => {
      let during: any;
      ctx.xai.state.onCreate = async (body) => {
        during = await only(ctx.pool);
        return Response.json({ phone_number: { phone_number_id: "xai-new", phone_number: body.phone_number }, webhook: { dispatch_signing_secret: SECRET } });
      };
      const res = await add(ctx, { e164: "01737 555100", twilio_number_sid: "PN123" });
      assert.equal(res.status, 303, res.text);
      assert.equal(during.state, "pending_registration");
      assert.equal(during.xai_webhook_secret_enc, null);
      const [sent] = ctx.xai.sent("POST");
      assert.deepEqual(sent.body, {
        origin: "byo_trunk",
        name: `AI Call Assist pool ${NUMBER}`,
        phone_number: NUMBER,
        webhook: { name: `AI Call Assist pool ${NUMBER}`, url: `https://amber.test/webhooks/xai/pool/${during.id}` },
      });
      const row = await only(ctx.pool);
      assert.equal(row.state, "available");
      assert.equal(row.xai_phone_id, "xai-new");
      assert.equal(row.twilio_number_sid, "PN123");
      assert.equal(row.twilio_bundle_sid, null);
      assert.ok(row.pooled_at);
      assert.equal(decryptSecret(row.xai_webhook_secret_enc, ctx.key), SECRET);
      const audit = await ctx.pool.query("select 1 from audit_log where action = 'pool_number_added'");
      assert.equal(audit.rowCount, 1);
      await secretFree(ctx, res.text, res.location);
    }, { PROVISIONING_DRY_RUN: dryRun });
  });
}

test("the form says what it does, and that dry run does not cover it", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    const html = await ctx.page();
    assert.match(html, /This creates a real registration with xAI and makes the number available to live provisioning\. It works even when dry-run is on\./);
    assert.match(html, /dry-run banner above does not apply to this action/);
    assert.match(html, /Add number and register with xAI/);
    assert.match(html, /Add pre-wired number/);
  });
});

test("bad input and missing settings stop before any row or xAI call", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    const id = await insertClient(ctx.pool, { plan: "entry", contactEmail: "c@school.test", schoolName: "Alpha" });
    await ctx.pool.query(
      `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status) values ($1, '+441737555999', 'PN', 'B', 'active')`,
      [id],
    );
    for (const fields of [
      { e164: "12345" },
      { e164: "+12025550100" },
      { e164: "+442081941993" },
      { e164: "+441737301674" },
      { e164: "+441737555999" },
      { number_type: "satellite" },
      { confirm_register: "" },
    ] as Array<Record<string, string>>) {
      const res = await add(ctx, fields);
      assert.equal(res.status, 400, JSON.stringify(fields));
    }
    for (const [name, value] of [["XAI_API_KEY", ""], ["PUBLIC_BASE_URL", ""], ["PUBLIC_BASE_URL", "http://amber.test"], ["PUBLIC_BASE_URL", "amber.test"]]) {
      const before = process.env[name];
      process.env[name] = value;
      const res = await add(ctx);
      process.env[name] = before;
      assert.equal(res.status, 400);
      assert.ok(res.text.includes(name), res.text);
    }
    assert.deepEqual(await rows(ctx.pool), []);
    assert.equal(ctx.xai.state.calls.length, 0);
  });
});

test("a number already in the pool is refused and the admin is sent to its row", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onList = () => new Response("", { status: 401 });
    await add(ctx);
    ctx.xai.state.calls.length = 0;
    const pending = await add(ctx);
    assert.equal(pending.status, 400);
    assert.match(pending.text, /waiting for xAI registration/);
    const manual = await ctx.post({ action: "add_pool", e164: NUMBER, number_type: "local", webhook_secret: "s" });
    assert.equal(manual.status, 400);
    assert.equal((await rows(ctx.pool)).length, 1);
    assert.equal(ctx.xai.state.calls.length, 0);
  });
});

test("an existing xAI registration on any page is left alone", { skip: databaseSkip }, async () => {
  for (const pages of [[[{ phone_number_id: "old", phone_number: NUMBER }]], [[{ phone_number_id: "x", phone_number: "+441737555001" }], [{ phone_number_id: "old", phone_number: "01737 555100" }]]]) {
    await admin(async (ctx) => {
      ctx.xai.state.pages = pages;
      const res = await add(ctx);
      assert.equal(res.status, 400);
      assert.match(res.text, /This number is already registered with xAI\. Nothing was changed\./);
      assert.equal(ctx.xai.sent("POST").length + ctx.xai.sent("DELETE").length, 0);
      assert.equal((await only(ctx.pool)).state, "pending_registration");
    });
  }
});

test("a failed or malformed xAI listing creates nothing", { skip: databaseSkip }, async () => {
  for (const reply of [
    () => new Response("", { status: 500 }),
    () => new Response("not json"),
    () => Response.json({ nothing: true }),
    () => Response.json({ phone_numbers: [{ phone_number: NUMBER }] }),
  ]) {
    await admin(async (ctx) => {
      ctx.xai.state.onList = reply;
      assert.equal((await add(ctx)).status, 400);
      assert.equal(ctx.xai.sent("POST").length, 0);
      assert.equal((await only(ctx.pool)).state, "pending_registration");
    });
  }
});

test("a refusal or a lost reply leaves the row pending, with one POST and no delete", { skip: databaseSkip }, async () => {
  const cases: Array<[() => Response, RegExp]> = [
    [() => new Response("", { status: 422 }), /refused/],
    [() => new Response("", { status: 503 }), /result is unknown/],
    [() => { throw new Error("socket closed"); }, /result is unknown/],
  ];
  for (const [reply, message] of cases) {
    await admin(async (ctx) => {
      ctx.xai.state.onCreate = reply;
      const res = await add(ctx);
      assert.equal(res.status, 400);
      assert.match(res.text, message);
      assert.equal(ctx.xai.sent("POST").length, 1);
      assert.equal(ctx.xai.sent("DELETE").length, 0);
      const row = await only(ctx.pool);
      assert.equal(row.state, "pending_registration");
      assert.match(row.registration_error, message);
      assert.match(await ctx.page(), /Waiting for xAI registration/);
    });
  }
});

test("a reply without a secret removes only the new registration", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onCreate = (body) => Response.json({ phone_number: { phone_number_id: "xai-new", phone_number: body.phone_number } });
    assert.equal((await add(ctx)).status, 400);
    assert.deepEqual(ctx.xai.sent("DELETE").map((call) => call.url), ["https://api.x.ai/v2/phone-numbers/xai-new"]);
    assert.equal((await only(ctx.pool)).state, "pending_registration");
  });
});

test("a reply for a different number deletes nothing", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onCreate = () => Response.json({ phone_number: { phone_number_id: "xai-other", phone_number: "+441737555001" }, webhook: { dispatch_signing_secret: SECRET } });
    const res = await add(ctx);
    assert.equal(res.status, 400);
    assert.match(res.text, /different number/);
    assert.equal(ctx.xai.sent("DELETE").length, 0);
    assert.equal((await only(ctx.pool)).state, "pending_registration");
    await secretFree(ctx, res.text);
  });
});

test("a database failure before commit removes the new registration", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    await ctx.pool.query(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$`);
    await ctx.pool.query(`create trigger refuse before insert on audit_log for each row when (new.action = 'pool_number_added') execute function refuse()`);
    const res = await add(ctx);
    assert.equal(res.status, 400);
    assert.equal(ctx.xai.sent("DELETE").length, 1);
    const row = await only(ctx.pool);
    assert.equal(row.state, "pending_registration");
    assert.equal(row.xai_phone_id, null);
    await secretFree(ctx, res.text);
  });
});

test("a failure reported after the commit counts as success and deletes nothing", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    const connect = ctx.pool.connect.bind(ctx.pool);
    let saving = false;
    (ctx.pool as any).connect = async (...args: unknown[]) => {
      if (args.length > 0) return (connect as any)(...args);
      const client: any = await connect();
      if (!client.wrapped) {
        client.wrapped = true;
        const query = client.query.bind(client);
        client.query = async (...q: any[]) => {
          const text = typeof q[0] === "string" ? q[0] : "";
          if (/pool_number_added/.test(text)) saving = true;
          const result = await query(...q);
          if (text === "commit" && saving) {
            saving = false;
            throw new Error("connection lost");
          }
          return result;
        };
      }
      return client;
    };
    const res = await add(ctx);
    assert.equal(res.status, 303, res.text);
    assert.equal(ctx.xai.sent("DELETE").length, 0);
    assert.equal((await only(ctx.pool)).state, "available");
  });
});

test("a failed cleanup records the ID, and retry deletes only that one first", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onCreate = (body) => Response.json({ phone_number: { phone_number_id: "xai-stuck", phone_number: body.phone_number } });
    ctx.xai.state.onDelete = () => new Response("", { status: 500 });
    await add(ctx);
    let row = await only(ctx.pool);
    assert.equal(row.registration_cleanup_xai_id, "xai-stuck");
    assert.equal(row.state, "pending_registration");

    const discard = await ctx.post({ action: "discard_pool_number", pool_id: row.id });
    assert.equal(discard.status, 400);

    ctx.xai.state.pages = [[{ phone_number_id: "xai-stuck", phone_number: NUMBER }]];
    ctx.xai.state.onDelete = () => {
      ctx.xai.state.pages = [[]];
      return Response.json({});
    };
    ctx.xai.state.onCreate = undefined;
    ctx.xai.state.calls.length = 0;
    const res = await ctx.post({ action: "retry_pool_registration", pool_id: row.id });
    assert.equal(res.status, 303, res.text);
    assert.deepEqual(ctx.xai.sent("DELETE").map((call) => call.url), ["https://api.x.ai/v2/phone-numbers/xai-stuck"]);
    row = await only(ctx.pool);
    assert.equal(row.state, "available");
    assert.equal(row.registration_cleanup_xai_id, null);
  });
});

test("a recorded ID that now belongs to another number is not deleted", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onList = () => new Response("", { status: 401 });
    await add(ctx);
    const row = await only(ctx.pool);
    await ctx.pool.query("update number_pool set registration_cleanup_xai_id = 'xai-else'");
    ctx.xai.state.onList = undefined;
    ctx.xai.state.pages = [[{ phone_number_id: "xai-else", phone_number: "+441737555001" }]];
    const res = await ctx.post({ action: "retry_pool_registration", pool_id: row.id });
    assert.equal(res.status, 400);
    assert.equal(ctx.xai.sent("DELETE").length + ctx.xai.sent("POST").length, 0);
  });
});

test("manual completion finishes the same row without creating or deleting", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onList = () => new Response("", { status: 401 });
    await add(ctx);
    const row = await only(ctx.pool);
    ctx.xai.state.calls.length = 0;
    const fields = { action: "complete_pool_registration", pool_id: row.id, xai_phone_id: "xai-hand", webhook_secret: SECRET, confirm_webhook: "yes" };
    for (const missing of ["xai_phone_id", "webhook_secret", "confirm_webhook"]) {
      assert.equal((await ctx.post({ ...fields, [missing]: "" })).status, 400);
    }
    const res = await ctx.post(fields);
    assert.equal(res.status, 303, res.text);
    const done = await only(ctx.pool);
    assert.equal(done.id, row.id);
    assert.equal(done.state, "available");
    assert.equal(done.xai_phone_id, "xai-hand");
    assert.equal(done.registration_error, null);
    assert.equal(decryptSecret(done.xai_webhook_secret_enc, ctx.key), SECRET);
    assert.equal(ctx.xai.state.calls.length, 0);
    await secretFree(ctx, res.text, res.location);

    const again = await ctx.post({ action: "retry_pool_registration", pool_id: row.id });
    assert.equal(again.status, 303);
    assert.equal(ctx.xai.state.calls.length, 0);
  });
});

test("discard removes a pending row only, without calling xAI, and frees the number", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onList = () => new Response("", { status: 401 });
    await add(ctx);
    const row = await only(ctx.pool);
    ctx.xai.state.calls.length = 0;
    assert.equal((await ctx.post({ action: "discard_pool_number", pool_id: row.id })).status, 303);
    assert.deepEqual(await rows(ctx.pool), []);
    assert.equal(ctx.xai.state.calls.length, 0);
    ctx.xai.state.onList = undefined;
    assert.equal((await add(ctx)).status, 303);
    const kept = await only(ctx.pool);
    assert.equal((await ctx.post({ action: "discard_pool_number", pool_id: kept.id })).status, 400);
    assert.equal((await rows(ctx.pool)).length, 1);
  });
});

test("a second submission while the first is running creates one registration", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    ctx.xai.state.onCreate = async (body) => {
      entered();
      await gate;
      return Response.json({ phone_number: { phone_number_id: "xai-new", phone_number: body.phone_number }, webhook: { dispatch_signing_secret: SECRET } });
    };
    const first = add(ctx);
    await inside;
    const row = await only(ctx.pool);
    const second = await add(ctx);
    const retry = await ctx.post({ action: "retry_pool_registration", pool_id: row.id });
    const discard = await ctx.post({ action: "discard_pool_number", pool_id: row.id });
    release();
    assert.equal((await first).status, 303);
    for (const res of [second, retry, discard]) {
      assert.equal(res.status, 400);
      assert.match(res.text, /already in progress/);
    }
    assert.equal(ctx.xai.sent("POST").length, 1);
  });
});

test("a pending row cannot be marked available, retired, re-keyed or assigned", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    ctx.xai.state.onList = () => new Response("", { status: 401 });
    await add(ctx, { twilio_number_sid: "PN123" });
    const row = await only(ctx.pool);
    const html = await ctx.page();
    assert.match(html, /Retry xAI registration/);
    assert.match(html, /Complete manually/);
    assert.ok(html.includes(`https://amber.test/webhooks/xai/pool/${row.id}`));
    for (const gone of ["Mark available", "Retire (release to Twilio)", "Update webhook secret"]) assert.equal(html.includes(gone), false, gone);
    for (const fields of [
      { action: "mark_pool_available" },
      { action: "retire_pool", confirm: NUMBER },
      { action: "update_pool_secret", webhook_secret: "s" },
    ] as Array<Record<string, string>>) {
      assert.equal((await ctx.post({ ...fields, pool_id: row.id })).status, 400, fields.action);
    }
    const after = await only(ctx.pool);
    assert.equal(after.state, "pending_registration");
    assert.equal(after.xai_webhook_secret_enc, null);
    for (const options of [{ skipDryRun: true, preWiredOnly: true }, { dryRunOnly: true }]) {
      const id = await insertClient(ctx.pool, { plan: "entry", contactEmail: "p@school.test", schoolName: "Alpha" });
      await ctx.pool.query("update number_pool set twilio_bundle_sid = 'dry-run-bundle'");
      if ("skipDryRun" in options) await ctx.pool.query("update number_pool set twilio_bundle_sid = null");
      assert.equal(await takePoolNumber(ctx.pool, id, options), undefined);
    }
  });
});

test("admin retry of provisioning refuses a dry-run school once live", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    const id = await insertClient(ctx.pool, { plan: "entry", contactEmail: "g@school.test", schoolName: "Glow" });
    await ctx.pool.query("update clients set status = 'provisioning_blocked', provisioning_mode = 'dry_run' where id = $1", [id]);
    const res = await ctx.post({ action: "retry" }, `/amber/admin/clients/${id}`);
    assert.equal(res.status, 400);
    assert.match(res.text, /This school&#39;s provisioning started in dry-run mode\. It will not be given a real number\./);
    assert.equal((await ctx.pool.query("select status::text from clients where id = $1", [id])).rows[0].status, "provisioning_blocked");
  }, { PROVISIONING_DRY_RUN: "false" });
});

test("signed-out and bad CSRF requests cannot use the new actions", { skip: databaseSkip }, async () => {
  await admin(async (ctx) => {
    for (const action of ["add_register_pool", "retry_pool_registration", "complete_pool_registration", "discard_pool_number"]) {
      const body = new URLSearchParams({ action, e164: NUMBER, number_type: "local", confirm_register: "yes" });
      const out = await fetch(`${ctx.base}/amber/admin`, { method: "POST", body, redirect: "manual" });
      assert.equal(out.status, 404, action);
      assert.equal((await ctx.post({ action, csrf: "wrong", e164: NUMBER, number_type: "local", confirm_register: "yes" })).status, 400, action);
    }
    assert.deepEqual(await rows(ctx.pool), []);
    assert.equal(ctx.xai.state.calls.length, 0);
  });
});
