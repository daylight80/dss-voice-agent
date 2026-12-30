import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type pg from "pg";
import WebSocket from "ws";
import { createApp } from "../../src/index.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import { insertClient, getClient } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { deleteSchool } from "../../src/receptionist/admin/delete-school.js";
import { eraseCaller, purgeExpired } from "../../src/receptionist/admin/retention.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import { FORMULA_JON_APP_CLIENT_ID } from "../../src/receptionist/companion/formula-jon-copy.js";
import { joinClientCall } from "../../src/receptionist/calls/session.js";
import { calendarForCall } from "../../src/receptionist/calendar/call.js";
import { accessToken, loadConnection, providerFor } from "../../src/receptionist/calendar/connections.js";
import { GOOGLE_SCOPES } from "../../src/receptionist/calendar/google.js";
import { freeSlots, londonTime, spokenTime, writtenRange } from "../../src/receptionist/calendar/slots.js";
import { instructionsForCall, renderClientScript } from "../../src/receptionist/script/render.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

// Tuesday 5 January 2027, 10:00 in London.
const NOW = new Date("2027-01-05T10:00:00.000Z");
const KEY = testEncryptionKey();

const base = {
  now: NOW,
  openingHours: sampleFacts().opening_hours,
  busy: [],
  lessonMinutes: 60,
  gapMinutes: 0,
  daysAhead: 14,
  noticeHours: 24,
};
const said = (slots: Array<{ start: Date }>) => slots.map((slot) => spokenTime(slot.start));

test("slots: three days, after the minimum notice, within opening hours", () => {
  assert.deepEqual(said(freeSlots(base)), ["Wednesday 6 January at 10am", "Thursday 7 January at 9am", "Friday 8 January at 9am"]);
});

test("slots: busy time and the gap between lessons are respected", () => {
  const busy = [{ start: new Date("2027-01-06T10:00:00Z"), end: new Date("2027-01-06T13:00:00Z") }];
  assert.equal(said(freeSlots({ ...base, busy, limit: 1 }))[0], "Wednesday 6 January at 1pm");
  assert.equal(said(freeSlots({ ...base, busy, gapMinutes: 15, limit: 1 }))[0], "Wednesday 6 January at 1.30pm");
  // A lesson must finish by closing time.
  const late = [{ start: new Date("2027-01-06T09:00:00Z"), end: new Date("2027-01-06T16:30:00Z") }];
  assert.equal(said(freeSlots({ ...base, busy: late, limit: 1 }))[0], "Thursday 7 January at 9am");
});

test("slots: preferred days, days ahead, bank holidays and no opening hours", () => {
  assert.equal(said(freeSlots({ ...base, preferred: "Monday afternoons", limit: 1 }))[0], "Monday 11 January at 12pm");
  assert.equal(said(freeSlots({ ...base, preferred: "2027-01-14", limit: 1 }))[0], "Thursday 14 January at 9am");
  assert.deepEqual(said(freeSlots({ ...base, daysAhead: 1 })), ["Wednesday 6 January at 10am"]);
  assert.equal(said(freeSlots({ ...base, isHoliday: (date) => date === "2027-01-06", limit: 1 }))[0], "Thursday 7 January at 9am");
  assert.deepEqual(freeSlots({ ...base, openingHours: undefined }), []);
  // Only one day possible: two times on it rather than one.
  assert.equal(freeSlots({ ...base, daysAhead: 2, noticeHours: 30 }).length, 2);
});

test("slots: clocks going forward keep opening time at 9am", () => {
  assert.equal(londonTime("2027-03-26", 9 * 60).toISOString(), "2027-03-26T09:00:00.000Z");
  assert.equal(londonTime("2027-03-29", 9 * 60).toISOString(), "2027-03-29T08:00:00.000Z");
  const slots = freeSlots({ ...base, now: new Date("2027-03-26T18:00:00Z"), limit: 1 });
  assert.equal(said(slots)[0], "Monday 29 March at 9am");
  assert.equal(writtenRange(slots[0]!), "Monday 29 March, 09:00 to 10:00");
});

test("the calendar words are added only when asked for", () => {
  const facts = sampleFacts();
  const input = { base: renderClientScript(facts).instructions, facts, now: NOW, bankHolidays: false };
  const without = instructionsForCall(input);
  const withIt = instructionsForCall({ ...input, calendar: { holds: true } });
  assert.ok(!without.includes("## Calendar"));
  assert.ok(withIt.startsWith(without));
  assert.ok(withIt.includes("hold_provisional_slot"));
  assert.ok(!instructionsForCall({ ...input, calendar: { holds: false } }).includes("hold_provisional_slot"));
});

type Sent = { url: string; method: string; body: string };
type Google = {
  sent: Sent[];
  scopes: string;
  refreshError: boolean;
  down: boolean;
  busy: Array<{ start: string; end: string }>;
  /** The account signing in, and the calendars each account owns. */
  email: string;
  owned: Map<string, Set<string>>;
  made: number;
  getError?: { status: number; reason?: string };
  fetch: typeof fetch;
};

function fakeGoogle(): Google {
  const real = globalThis.fetch;
  const google: Google = {
    sent: [],
    scopes: GOOGLE_SCOPES.join(" "),
    refreshError: false,
    down: false,
    busy: [],
    email: "sam@gmail.test",
    owned: new Map(),
    made: 0,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1")) return real(input, init);
      const method = init?.method ?? "GET";
      google.sent.push({ url, method, body: String(init?.body ?? "") });
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (google.down) throw new Error("network down");
      if (!url.includes("googleapis.com")) return json({ id: "sent" });
      if (url.endsWith("/token")) {
        if (google.refreshError) return json({ error: "invalid_grant" }, 400);
        return json({ access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 3600, scope: google.scopes });
      }
      if (url.endsWith("/freeBusy")) {
        const ids = (JSON.parse(String(init?.body)) as { items: Array<{ id: string }> }).items.map((item) => item.id);
        return json({ calendars: Object.fromEntries(ids.map((id) => [id, { busy: id === "primary" ? google.busy : [] }])) });
      }
      const mine = () => google.owned.get(google.email) ?? google.owned.set(google.email, new Set()).get(google.email)!;
      if (url.endsWith("/calendars")) {
        const id = `cal-${(google.made += 1)}`;
        mine().add(id);
        return json({ id });
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (url.includes("/events")) return json({ id: "event-1", creator: { email: google.email } });
      if (google.getError) {
        const { status, reason } = google.getError;
        return json({ error: { errors: reason ? [{ reason }] : [] } }, status);
      }
      const id = url.split("/calendars/")[1]!;
      return mine().has(id) ? json({ id }) : json({}, 404);
    }) as typeof fetch,
  };
  return google;
}

async function withCalendar(fn: (pool: pg.Pool, google: Google, school: string) => Promise<void>): Promise<void> {
  const saved = { ...process.env };
  const original = globalThis.fetch;
  Object.assign(process.env, {
    CALENDAR_CONNECTIONS_ENABLED: "true",
    GOOGLE_CALENDAR_CLIENT_ID: "client-id",
    GOOGLE_CALENDAR_CLIENT_SECRET: "client-secret",
    PUBLIC_BASE_URL: "https://service.test",
    APP_ENCRYPTION_KEY: KEY.toString("base64"),
    EMAIL_WEBHOOK_URL: "https://mail.test/send",
    DATA_DIR: await fs.mkdtemp(path.join(os.tmpdir(), "cal-")),
  });
  delete process.env.RESEND_API_KEY;
  delete process.env.SMTP_HOST;
  delete process.env.CALENDAR_PLANS;
  const google = fakeGoogle();
  globalThis.fetch = google.fetch;
  resetCompanionLimitsForTests();
  try {
    await withSchema(async (pool) => {
      await fn(pool, google, await seed(pool, "sam@alpha.test"));
    });
  } finally {
    globalThis.fetch = original;
    process.env = saved;
  }
}

async function seed(pool: pg.Pool, email: string): Promise<string> {
  const facts = sampleFacts({ contact_email: email, school_name: "Alpha Driving School", notify_emails: [email] });
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: email,
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    facts,
    notifyEmails: facts.notify_emails,
  });
  await pool.query("update clients set status = 'active', facts = $2::jsonb where id = $1", [id, JSON.stringify(facts)]);
  return id;
}

async function serve(pool: pg.Pool, school: string, now = () => NOW) {
  const runtime: ReceptionistRuntime = { enabled: true, pool, encryptionKey: KEY, now };
  const server = createApp({ receptionist: runtime }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const root = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const call = (method: string, route: string, token?: string, body?: unknown, cookie?: string) =>
    fetch(`${root}${route}`, {
      method,
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const signIn = async (who = school) => {
    const issued = await issueCompanionLink(pool, who, now());
    return ((await (await call("POST", "/api/amber/auth/verify", undefined, { token: issued.token })).json()) as { token: string }).token;
  };
  const token = await signIn();
  /** The link the app is given. */
  const connect = async () => {
    const reply = await call("POST", "/api/amber/calendar/connect", token, { provider: "google" });
    assert.equal(reply.status, 200);
    const url = new URL(((await reply.json()) as { url: string }).url);
    assert.equal(url.origin + url.pathname, "https://service.test/amber/calendar/google/start");
    return `${url.pathname}${url.search}`;
  };
  /** A browser opening that link. */
  const open = async (link: string, cookie?: string) => {
    const reply = await call("GET", link, undefined, undefined, cookie);
    const setCookie = reply.headers.get("set-cookie") ?? "";
    const location = reply.headers.get("location");
    const google = location ? new URL(location) : undefined;
    return { status: reply.status, setCookie, cookie: setCookie.split(";")[0] ?? "", google, state: google?.searchParams.get("state") ?? "" };
  };
  const browse = async () => open(await connect());
  const back = async (query: string, cookie?: string) => {
    const reply = await call("GET", `/amber/calendar/google/callback?${query}`, undefined, undefined, cookie);
    const location = reply.headers.get("location") ?? "";
    return {
      status: reply.status,
      result: location.startsWith("amber://calendar") ? new URL(location).searchParams.get("result") : null,
      completion: location ? (new URL(location).searchParams.get("completion") ?? "") : "",
      page: location ? "" : await reply.text(),
    };
  };
  const finish = async (completion: string, as = token) => (await call("POST", "/api/amber/calendar/finish", as, { completion })).status;
  /** Start, consent and finish, as the school itself would. */
  const all = async () => {
    const browser = await browse();
    const returned = await back(`state=${browser.state}&code=c`, browser.cookie);
    assert.equal(returned.result, "pending");
    assert.equal(await finish(returned.completion), 200);
  };
  const me = async () => (await (await call("GET", "/api/amber/me", token)).json()) as { calendar: Record<string, unknown> };
  return { call, token, signIn, connect, open, browse, back, finish, all, me, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function connectSchool(pool: pg.Pool, school: string): Promise<void> {
  const app = await serve(pool, school);
  await app.all();
  await app.close();
}

const audit = async (pool: pg.Pool, school: string) =>
  JSON.stringify((await pool.query("select action, meta from audit_log where client_id = $1", [school])).rows);

test("flag off: no routes and nothing offered", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, _google, school) => {
    process.env.CALENDAR_CONNECTIONS_ENABLED = "false";
    const app = await serve(pool, school);
    assert.equal((await app.call("POST", "/api/amber/calendar/connect", app.token, { provider: "google" })).status, 404);
    assert.equal((await app.call("GET", "/amber/calendar/google/callback?state=x")).status, 404);
    assert.equal((await app.call("GET", "/amber/calendar/google/start?state=x")).status, 404);
    assert.equal(await app.finish("x"), 404);
    assert.equal((await app.me()).calendar.available, false);
    assert.equal(await calendarForCall(pool, school, { encryptionKey: KEY }), undefined);
    await app.close();
  });
});

test("connecting: one-time state, both scopes, encrypted tokens, settings, disconnect", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    const app = await serve(pool, school);
    const browser = await app.browse();
    const url = browser.google!;
    assert.equal(url.searchParams.get("scope"), GOOGLE_SCOPES.join(" "));
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("access_type"), "offline");
    for (const flag of [/HttpOnly/, /Secure/, /SameSite=Lax/, /Path=\/amber\/calendar\/google(;|$)/, /Max-Age=600/]) {
      assert.match(browser.setCookie, flag);
    }
    assert.doesNotMatch(browser.setCookie, /Domain=/);

    assert.equal((await app.back("state=wrong&code=c", browser.cookie)).status, 400);
    assert.equal(google.sent.length, 0);
    const returned = await app.back(`state=${browser.state}&code=c`, browser.cookie);
    assert.equal(returned.result, "pending");
    assert.equal((await app.back(`state=${browser.state}&code=c`, browser.cookie)).result, "expired");
    // Nothing is attached, and no calendar made, until the app itself finishes.
    assert.equal((await pool.query("select 1 from calendar_connections")).rowCount, 0);
    assert.equal(google.made, 0);
    const [first, second] = await Promise.all([app.finish(returned.completion), app.finish(returned.completion)]);
    assert.deepEqual([first, second].sort(), [200, 403]);
    assert.equal(google.made, 1);
    const row = (await pool.query("select * from calendar_connections")).rows[0] as Record<string, string>;
    assert.ok(!JSON.stringify(row).includes("-secret"));
    assert.equal(row.account_label, "sam@gmail.test");
    const profile = await app.me();
    assert.equal(profile.calendar.status, "connected");
    assert.equal(profile.calendar.calendar_name, "AI Call Assist");
    assert.ok(!JSON.stringify(profile).includes("secret"));
    assert.ok(!(await audit(pool, school)).includes("secret"));

    assert.equal((await app.call("PATCH", "/api/amber/calendar/settings", app.token, { lesson_minutes: 10 })).status, 400);
    assert.equal((await app.call("PATCH", "/api/amber/calendar/settings", app.token, { lesson_minutes: 90, offer_times: false })).status, 200);
    assert.equal((await loadConnection(pool, school))?.lesson_minutes, 90);
    assert.equal(await calendarForCall(pool, school, { encryptionKey: KEY }), undefined);

    assert.equal((await app.call("POST", "/api/amber/calendar/disconnect", app.token)).status, 200);
    assert.equal(await loadConnection(pool, school), undefined);
    assert.ok(google.sent.some((item) => item.url.endsWith("/revoke")));
    assert.ok((await audit(pool, school)).includes("calendar_disconnected"));
    await app.close();
  });
});

const untouched = async (pool: pg.Pool, google: Google) => {
  assert.equal(google.sent.length, 0);
  assert.equal((await pool.query("select 1 from calendar_connect_requests where used_at is not null")).rowCount, 0);
};

test("connecting: a refused scope, a cancel and a late return store nothing", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    let now = NOW;
    const app = await serve(pool, school, () => now);
    const returned = async (query: string) => {
      const browser = await app.browse();
      return (await app.back(`state=${browser.state}&${query}`, browser.cookie)).result;
    };
    google.scopes = GOOGLE_SCOPES[0];
    assert.equal(await returned("code=c"), "denied");
    assert.equal(await returned("error=access_denied"), "cancelled");
    google.scopes = GOOGLE_SCOPES.join(" ");
    const late = await app.browse();
    const pending = await app.browse();
    const done = await app.back(`state=${pending.state}&code=c`, pending.cookie);
    now = new Date(NOW.getTime() + 11 * 60_000);
    assert.equal((await app.back(`state=${late.state}&code=c`, late.cookie)).result, "expired");
    assert.equal(await app.finish(done.completion), 403);
    await purgeExpired(pool, now);
    assert.equal((await pool.query("select 1 from calendar_pending_connections")).rowCount, 0);
    assert.equal((await pool.query("select 1 from calendar_connections")).rowCount, 0);
    await app.close();
  });
});

test("another browser gets the friendly page, consumes nothing, and cannot take over", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    const app = await serve(pool, school);
    const link = await app.connect();
    const never = await app.connect();
    const mine = await app.open(link);
    const other = await app.open(await app.connect());
    for (const query of ["code=c", "error=access_denied"]) {
      for (const cookie of [undefined, `${mine.cookie.split("=")[0]}=wrong`, other.cookie]) {
        const reply = await app.back(`state=${mine.state}&${query}`, cookie);
        assert.equal(reply.status, 400);
        assert.match(reply.page, /Please start again from the app/);
        assert.ok(!reply.page.includes("Alpha"));
      }
    }
    // A request whose start link was never opened has nothing to match.
    const unopened = new URL(never, "https://service.test").searchParams.get("state");
    assert.equal((await app.back(`state=${unopened}&code=c`, mine.cookie)).status, 400);
    await untouched(pool, google);

    const second = await app.open(link);
    assert.equal(second.status, 400);
    assert.equal(second.setCookie, "");
    assert.equal((await app.open(link, mine.cookie)).status, 302);
    assert.equal((await app.back(`state=${mine.state}&code=c`, mine.cookie)).result, "pending");
    await app.close();
  });
});

test("a forwarded link cannot attach someone else's calendar", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    const sender = await serve(pool, school);
    const link = await sender.connect();
    // The other instructor's browser opens it and consents.
    google.email = "bee@gmail.test";
    const browser = await sender.open(link);
    const returned = await sender.back(`state=${browser.state}&code=c`, browser.cookie);
    assert.equal(returned.result, "pending");
    const other = await seed(pool, "bee@beta.test");
    assert.equal(await sender.finish(returned.completion, await sender.signIn(other)), 403);
    assert.equal(await sender.finish(returned.completion, ""), 401);
    // Not even another sign-in of the sending school.
    assert.equal(await sender.finish(returned.completion, await sender.signIn()), 403);
    assert.equal(google.made, 0);
    assert.equal((await pool.query("select 1 from calendar_connections")).rowCount, 0);
    assert.equal((await pool.query("select 1 from calendar_pending_connections where claimed_at is null")).rowCount, 1);
    await sender.close();
  });
});

test("a signed-out, expired or missing app session cannot complete a connection", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    const app = await serve(pool, school);
    const other = await seed(pool, "bee@beta.test");
    const spoil = [
      "update client_app_sessions set revoked_at = now()",
      "update client_app_sessions set expires_at = '2000-01-01Z'",
      "update calendar_connect_requests set app_session_id = null",
      `update client_app_sessions set client_id = '${other}'`,
    ];
    const restore = () => pool.query("update client_app_sessions set revoked_at = null, expires_at = '2030-01-01Z', client_id = $1", [school]);
    for (const sql of spoil) {
      const unopened = await app.connect();
      const browser = await app.browse();
      await pool.query(sql);
      assert.equal((await app.open(unopened)).status, 400, sql);
      assert.equal((await app.back(`state=${browser.state}&code=c`, browser.cookie)).status, 400, sql);
      await restore();
    }
    await untouched(pool, google);

    // Signed out between consent and finishing.
    const browser = await app.browse();
    const returned = await app.back(`state=${browser.state}&code=c`, browser.cookie);
    await pool.query("update client_app_sessions set revoked_at = now()");
    assert.equal(await app.finish(returned.completion), 401);
    assert.equal(google.made, 0);
    await app.close();
  });
});

test("disconnecting, closing or deleting during a pending connection removes it", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool) => {
    const ends = [
      async (app: Awaited<ReturnType<typeof serve>>) => {
        assert.equal((await app.call("POST", "/api/amber/calendar/disconnect", app.token)).status, 200);
      },
      async (_app: unknown, id: string) => {
        await pool.query("update clients set status = 'cancelling' where id = $1", [id]);
        await transitionClient(pool, { clientId: id, to: "closed", actor: "system" });
      },
      async (_app: unknown, id: string) => {
        await pool.query("update clients set status = 'paused' where id = $1", [id]);
        await deleteSchool(pool, { clientId: id, confirm: "Alpha Driving School", actor: "admin" });
      },
    ];
    for (const [index, end] of ends.entries()) {
      const id = await seed(pool, `end${index}@alpha.test`);
      const app = await serve(pool, id);
      const browser = await app.browse();
      const returned = await app.back(`state=${browser.state}&code=c`, browser.cookie);
      await end(app, id);
      assert.equal((await pool.query("select 1 from calendar_pending_connections where client_id = $1", [id])).rowCount, 0);
      assert.ok([401, 403].includes(await app.finish(returned.completion)));
      assert.equal((await pool.query("select 1 from calendar_connections where client_id = $1", [id])).rowCount, 0);
      await app.close();
    }
  });
});

const calendarId = async (pool: pg.Pool, school: string) => (await loadConnection(pool, school))?.calendar_id;
const remembered = async (pool: pg.Pool, school: string) =>
  (await pool.query("select calendar_id from calendar_remembered_calendars where client_id = $1 order by calendar_id", [school])).rows.map(
    (row: { calendar_id: string }) => row.calendar_id,
  );

test("reconnecting reuses each account's calendar, and makes a new one only when it is gone", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    const app = await serve(pool, school);
    const disconnect = () => app.call("POST", "/api/amber/calendar/disconnect", app.token);
    await app.all();
    await disconnect();
    assert.deepEqual(await remembered(pool, school), ["cal-1"]);
    await app.all();
    await pool.query("update calendar_connections set status = 'reconnect_needed'");
    await app.all();
    assert.equal(await calendarId(pool, school), "cal-1");
    assert.equal(google.made, 1);

    google.email = "other@gmail.test";
    await app.all();
    assert.equal(await calendarId(pool, school), "cal-2");
    google.email = "sam@gmail.test";
    await app.all();
    assert.equal(await calendarId(pool, school), "cal-1");
    assert.equal(google.made, 2);

    // Gone (404 above, 410 and a plain 403 here): a new one, which is remembered.
    for (const getError of [{ status: 410 }, { status: 403, reason: "forbidden" }]) {
      google.getError = getError;
      const before: number = google.made;
      await app.all();
      assert.equal(google.made, before + 1);
      assert.equal(await calendarId(pool, school), `cal-${google.made}`);
      assert.ok((await remembered(pool, school)).includes(`cal-${google.made}`));
    }

    // A passing fault makes no calendar and forgets nothing.
    await disconnect();
    const kept = await remembered(pool, school);
    const made = google.made;
    for (const getError of [{ status: 401 }, { status: 429 }, { status: 503 }, { status: 403, reason: "rateLimitExceeded" }, { status: 403, reason: "userRateLimitExceeded" }]) {
      google.getError = getError;
      const browser = await app.browse();
      const returned = await app.back(`state=${browser.state}&code=c`, browser.cookie);
      assert.equal(await app.finish(returned.completion), 502, JSON.stringify(getError));
    }
    assert.equal(google.made, made);
    assert.deepEqual(await remembered(pool, school), kept);
    assert.equal(await calendarId(pool, school), undefined);
    await app.close();
  });
});

test("closing or deleting a school forgets its calendar ids, even when disconnected", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, _google, school) => {
    const other = await seed(pool, "jo@beta.test");
    for (const id of [school, other]) {
      const app = await serve(pool, id);
      await app.all();
      await app.call("POST", "/api/amber/calendar/disconnect", app.token);
      assert.equal((await remembered(pool, id)).length, 1);
      await app.close();
    }
    await pool.query("update clients set status = 'cancelling' where id = $1", [school]);
    await transitionClient(pool, { clientId: school, to: "closed", actor: "system" });
    assert.deepEqual(await remembered(pool, school), []);
    await pool.query("update clients set status = 'paused' where id = $1", [other]);
    await deleteSchool(pool, { clientId: other, confirm: "Alpha Driving School", actor: "admin" });
    assert.deepEqual(await remembered(pool, other), []);
  });
});

test("the migration remembers the calendars already connected and drops old requests", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, _google, school) => {
    await pool.query("drop table calendar_pending_connections, calendar_remembered_calendars");
    await pool.query("alter table calendar_connect_requests drop column browser_nonce_hash");
    await pool.query("delete from schema_migrations where name = '027_calendar_connection_fixes.sql'");
    await pool.query(
      `insert into calendar_connections (client_id, provider, account_label, calendar_id, calendar_name, refresh_token_enc)
       values ($1, 'google', 'sam@gmail.test', 'old-cal', 'AI Call Assist', 'x')`,
      [school],
    );
    await pool.query(
      `insert into calendar_connect_requests (state_hash, client_id, provider, code_verifier_enc, expires_at)
       values ('h', $1, 'google', 'x', now())`,
      [school],
    );
    assert.deepEqual(await migrate(pool), ["027_calendar_connection_fixes.sql"]);
    assert.deepEqual(await remembered(pool, school), ["old-cal"]);
    assert.equal((await pool.query("select 1 from calendar_connect_requests")).rowCount, 0);
  });
});

test("Formula Jon, a reserved number and a plan outside the list cannot connect", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, _google, school) => {
    const app = await serve(pool, school);
    const refused = async () => {
      assert.equal((await app.call("POST", "/api/amber/calendar/connect", app.token, { provider: "google" })).status, 403);
      assert.equal((await app.me()).calendar.available, false);
    };
    process.env.CALENDAR_PLANS = "plan300";
    await refused();
    delete process.env.CALENDAR_PLANS;
    await pool.query(
      "insert into client_numbers (client_id, e164, status, twilio_number_sid, twilio_bundle_sid) values ($1, '+442081941993', 'active', 'PNtest', 'BUtest')",
      [school],
    );
    await refused();
    await app.close();
    await pool.query("update clients set id = $2 where id = $1", [await seed(pool, "jon@fj.test"), FORMULA_JON_APP_CLIENT_ID]);
    const jon = await serve(pool, FORMULA_JON_APP_CLIENT_ID);
    assert.equal((await jon.me()).calendar.available, false);
    await jon.close();
  });
});

test("a token is refreshed near expiry, and a withdrawn one asks the school to reconnect", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    await connectSchool(pool, school);
    const refresh = async () =>
      accessToken(pool, (await loadConnection(pool, school))!, {
        provider: providerFor("google")!,
        encryptionKey: KEY,
        now: new Date(Date.now() + 59 * 60_000),
        signal: AbortSignal.timeout(1000),
      });
    assert.equal(await refresh(), "access-secret");
    assert.ok(google.sent.at(-1)!.body.includes("grant_type=refresh_token"));
    google.refreshError = true;
    await assert.rejects(refresh());
    assert.equal((await loadConnection(pool, school))?.status, "reconnect_needed");
    assert.equal(await calendarForCall(pool, school, { encryptionKey: KEY }), undefined);
  });
});

type ToolResult = Record<string, unknown> & { slots?: Array<{ start: string; say: string }> };

async function ring(pool: pg.Pool, school: string, extra: { preApproval?: boolean; limited?: boolean; isTest?: boolean } = {}) {
  const client = (await getClient(pool, school))!;
  const facts = client.facts as ReturnType<typeof sampleFacts>;
  const callId = `cal-${Math.random()}`;
  const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, sent: [] as string[], send(data: string) { this.sent.push(data); }, close() {} });
  joinClientCall(
    { callId, from: "<sip:+447700900123@pstn.twilio.com>", to: "<sip:+447700900999@sip.voice.x.ai>" },
    {
      pool,
      client,
      facts,
      script: { ...renderClientScript(facts), version: 1 } as never,
      toE164: "+447700900999",
      isTest: false,
      ...extra,
      calendar: await calendarForCall(pool, school, { encryptionKey: KEY }),
      connect: () => socket as unknown as WebSocket,
      now: () => NOW,
      encryptionKey: KEY,
    },
  );
  socket.emit("open");
  const messages = () => socket.sent.map((raw) => JSON.parse(raw) as { type: string; session?: { tools?: Array<{ name?: string }>; instructions?: string }; item?: { type?: string; call_id?: string; output?: string } });
  let next = 0;
  return {
    /** Hang up, and wait until the call's record has been written. */
    async end() {
      socket.emit("close", 1000, Buffer.from(""));
      await until(async () => Boolean((await pool.query("select 1 from calls where xai_call_id = $1 and ended_at is not null", [callId])).rowCount));
    },
    async session() {
      await until(() => messages().some((message) => message.type === "session.update"));
      return messages().find((message) => message.type === "session.update")!.session!;
    },
    async tool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      const id = `tool-${(next += 1)}`;
      socket.emit("message", Buffer.from(JSON.stringify({ type: "response.function_call_arguments.done", call_id: id, name, arguments: JSON.stringify(args) })));
      const find = () => messages().find((message) => message.item?.call_id === id);
      await until(() => Boolean(find()));
      return JSON.parse(find()!.item!.output!) as ToolResult;
    },
  };
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > 5000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const names = (session: { tools?: Array<{ name?: string }> }) => (session.tools ?? []).map((tool) => tool.name);
const LEAD = { name: "Priya Shah", phone: "07700 900123", consent_to_contact: true };

test("a call offers times, holds one tentatively, and tells the school", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    await connectSchool(pool, school);
    await pool.query("insert into client_push_tokens (client_id, expo_push_token, platform) values ($1, 'ExponentPushToken[x]', 'android')", [school]);
    const call = await ring(pool, school);
    const session = await call.session();
    assert.ok(names(session).includes("check_availability") && names(session).includes("hold_provisional_slot"));
    assert.ok(session.instructions?.includes("## Calendar"));

    const found = await call.tool("check_availability", { preferred_days: "Thursday" });
    assert.equal(found.ok, true);
    assert.ok(found.slots!.length >= 2);
    assert.equal(found.slots![0]!.say, "Thursday 7 January at 9am");
    assert.equal((await call.tool("hold_provisional_slot", { start: "2027-01-07T03:00:00.000Z", kind: "lesson_enquiry", ...LEAD })).ok, false);
    const held = await call.tool("hold_provisional_slot", { start: found.slots![0]!.start, kind: "lesson_enquiry", ...LEAD });
    assert.equal(held.ok, true);

    const created = google.sent.filter((item) => item.method === "POST" && item.url.includes("/calendars/cal-1/events")).at(-1)!;
    assert.ok(created.url.endsWith("?sendUpdates=none"));
    const event = JSON.parse(created.body) as Record<string, unknown>;
    assert.equal(event.summary, "PROVISIONAL: Lesson enquiry \u2013 Priya Shah");
    assert.equal(event.status, "tentative");
    assert.equal(event.transparency, "opaque");
    assert.equal(event.attendees, undefined);

    assert.equal((await call.tool("save_lead", LEAD)).ok, true);
    const entry = (await pool.query("select lead_id, status from calendar_entries")).rows[0] as { lead_id: string | null; status: string };
    assert.ok(entry.lead_id);
    const line = "provisional lesson enquiry added to your AI Call Assist calendar for Thursday 7 January, 09:00 to 10:00";
    const mails = () => google.sent.filter((item) => item.url === "https://mail.test/send");
    assert.equal(mails().length, 0, "nothing is emailed during the call");
    await until(() => google.sent.some((item) => item.url.includes("exp.host") && item.body.includes("Calendar: provisional")));

    await call.end();
    await until(() => mails().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(mails().length, 1);
    const mail = JSON.parse(mails()[0]!.body) as { text: string; html: string };
    assert.ok(mail.text.includes(`Calendar: ${line}`));
    assert.ok(mail.html.includes(line));
    // Erasing the caller takes the event off the calendar too.
    const counts = await eraseCaller(pool, school, "+447700900123", "admin");
    assert.equal(counts.calendarEntries, 1);
    assert.ok(google.sent.some((item) => item.method === "DELETE" && item.url.includes("/events/event-1")));
    assert.equal((await pool.query("select 1 from calendar_entries")).rowCount, 0);
    assert.ok(!(await audit(pool, school)).includes("900123"));
  });
});

test("no calendar on limited, pre-approval or test calls", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, _google, school) => {
    await connectSchool(pool, school);
    for (const extra of [{ limited: true }, { preApproval: true }, { isTest: true }]) {
      const call = await ring(pool, school, extra);
      const session = await call.session();
      assert.ok(!names(session).includes("check_availability"), JSON.stringify(extra));
      assert.ok(!session.instructions?.includes("## Calendar"), JSON.stringify(extra));
      await call.end();
    }
  });
});

test("when Google does not answer, the call carries on and the enquiry is still saved", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    await connectSchool(pool, school);
    const call = await ring(pool, school);
    await call.session();
    google.down = true;
    const found = await call.tool("check_availability", {});
    assert.equal(found.ok, false);
    assert.ok(String(found.message_for_caller).includes("Carry on as usual"));
    google.down = false;
    assert.equal((await call.tool("save_lead", LEAD)).ok, true);
    assert.equal((await pool.query("select 1 from leads")).rowCount, 1);
    // An urgent current pupil is never offered a time.
    assert.equal((await call.tool("check_availability", { urgency: "urgent_today" })).ok, false);
    await call.end();
  });
});

test("closing or deleting a school revokes and removes its connection", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    await connectSchool(pool, school);
    await pool.query("update clients set status = 'cancelling' where id = $1", [school]);
    await transitionClient(pool, { clientId: school, to: "closed", actor: "system" });
    assert.equal(await loadConnection(pool, school), undefined);
    await until(() => google.sent.some((item) => item.url.endsWith("/revoke")));

    const other = await seed(pool, "jo@beta.test");
    await connectSchool(pool, other);
    await pool.query(
      `insert into calendar_entries (client_id, provider, kind, starts_at, ends_at, status, purge_after)
       values ($1, 'google', 'callback', now(), now(), 'provisional', $2)`,
      [other, NOW],
    );
    await purgeExpired(pool, new Date(NOW.getTime() + 1000));
    assert.equal((await pool.query("select 1 from calendar_entries")).rowCount, 0);
    google.sent.length = 0;
    await pool.query("update clients set status = 'paused' where id = $1", [other]);
    assert.deepEqual(await deleteSchool(pool, { clientId: other, confirm: "Alpha Driving School", actor: "admin" }), { ok: true });
    assert.ok(google.sent.some((item) => item.url.endsWith("/revoke")));
    assert.equal((await pool.query("select 1 from calendar_connections")).rowCount, 0);
  });
});

test("a time held after the enquiry was saved is still in the one email", { skip: databaseSkip }, async () => {
  await withCalendar(async (pool, google, school) => {
    await connectSchool(pool, school);
    const call = await ring(pool, school);
    const found = await call.tool("check_availability", { preferred_days: "Thursday" });
    assert.equal((await call.tool("save_lead", LEAD)).ok, true);
    assert.equal((await call.tool("hold_provisional_slot", { start: found.slots![0]!.start, kind: "lesson_enquiry", ...LEAD })).ok, true);
    await call.end();
    const mails = () => google.sent.filter((item) => item.url === "https://mail.test/send");
    await until(() => mails().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(mails().length, 1);
    assert.match((JSON.parse(mails()[0]!.body) as { text: string }).text, /Calendar: provisional lesson enquiry added/);
  });
});
