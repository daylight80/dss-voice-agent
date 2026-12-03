import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type { SendEmail } from "../../src/receptionist/calls/usage.js";
import * as repo from "../../src/receptionist/clients/repo.js";
import { encryptSecret } from "../../src/receptionist/db/crypto.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { formKey } from "../../src/receptionist/leads/dualcontrol.js";
import { dialable, whatsappLink } from "../../src/receptionist/leads/layout.js";
import {
  emailDueLeads, emailFinishedCall, emailLead, postToDualControl, type HandOffDeps,
} from "../../src/receptionist/leads/save.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const KEY = crypto.randomBytes(32);
const NOW = new Date("2027-01-15T12:00:00Z");
const later = (minutes: number) => () => new Date(NOW.getTime() + minutes * 60_000);

type World = {
  pool: Pool;
  deps: HandOffDeps;
  sent: Parameters<SendEmail>[0][];
  posts: Array<{ url: string; body: Record<string, string> }>;
  client: (name: string, key?: string) => Promise<{ id: string; callRowId: string }>;
  lead: (
    client: { id: string; callRowId: string },
    over?: Partial<repo.NewLead>,
  ) => Promise<string>;
};

async function withWorld(fn: (world: World) => Promise<void>) {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const sent: World["sent"] = [];
    const posts: World["posts"] = [];
    const deps: HandOffDeps = {
      pool,
      encryptionKey: KEY,
      sendEmail: async (message) => (sent.push(message), true),
      dualControlBase: "https://dc.example.test/api",
      fetchImpl: (async (url: string, init: RequestInit) => {
        posts.push({ url, body: JSON.parse(String(init.body)) });
        return new Response("{}", { status: 201 });
      }) as unknown as typeof fetch,
      now: () => NOW,
    };
    let numbers = 0;
    await fn({
      pool, deps, sent, posts,
      client: async (name, key) => {
        const id = (await pool.query(
          `insert into clients (plan, status, school_name, assistant_name, contact_email, notify_emails, dualcontrol_form_key_enc)
           values ('entry', 'active', $1, 'Poppy', $2, $3, $4) returning id`,
          [name, `${name}@example.test`, [`${name}@example.test`, `office.${name}@example.test`],
            key ? encryptSecret(key, KEY) : null],
        )).rows[0].id as string;
        const callRowId = (await repo.startCall(pool, {
          clientId: id, xaiCallId: `call-${++numbers}`, from: "+447700900111", to: "+447700900001",
          isTest: false, startedAt: NOW, retentionDays: 30,
        }))!;
        return { id, callRowId };
      },
      lead: (client, over) =>
        repo.saveLead(pool, {
          clientId: client.id, callRowId: client.callRowId, type: "lead", isTest: false, name: "Jane Smith",
          phone: "07700 900111", retentionDays: 30,
          details: { consent_to_contact: true, area: "Sutton", lesson_type: "automatic" },
          ...over,
        }, NOW),
    });
  });
}

/** What a call does for one enquiry: post it at once, then email it. */
const handOff = async (deps: HandOffDeps, id: string) => {
  await Promise.all([emailLead(deps, id).catch(() => undefined), postToDualControl(deps, id)]);
};

const row = async (pool: Pool, id: string) => (await pool.query("select * from leads where id = $1", [id])).rows[0];

test("an enquiry goes to every address of its own school, and to DualControl with its own key", { skip }, async () => {
  await withWorld(async ({ pool, deps, sent, posts, client, lead }) => {
    const alpha = await client("alpha", "alpha-key");
    await client("bravo", "bravo-key");
    const id = await lead(alpha);
    await Promise.all([handOff(deps, id), emailDueLeads(deps)]);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "alpha@example.test, office.alpha@example.test");
    assert.equal(sent[0].copyGrant, false);
    assert.equal(sent[0].subject, "New enquiry for alpha: Jane Smith");
    for (const shown of ["07700 900111", "+447700900111", "Sutton", "15", "Poppy, the AI receptionist for alpha"]) {
      assert.ok(sent[0].text.includes(shown), shown);
    }
    assert.doesNotMatch(sent[0].text, /bravo|Driving School Solutions|Grant|https?:/);
    assert.deepEqual(posts, [{
      url: "https://dc.example.test/api/public/enquiries/alpha-key",
      body: {
        name: "Jane Smith", phone: "07700 900111", email: "", transmission: "Automatic",
        message: "Via AI receptionist phone call. Area: Sutton", consent: "Happy to be contacted", company_website: "",
      },
    }]);
    const saved = await row(pool, id);
    assert.deepEqual([saved.emailed_at, saved.dualcontrol_status], [NOW, "sent"]);
  });
});

test("no consent, key or number at all means no post, and a failed post is recorded", { skip }, async () => {
  await withWorld(async ({ pool, deps, sent, posts, client, lead }) => {
    const alpha = await client("alpha", "alpha-key");
    const refused = await lead(alpha, { details: { consent_to_contact: false } });
    const noPhone = await lead(alpha, { phone: undefined });
    await pool.query("update calls set from_e164 = null");
    const unkeyed = await lead(await client("bravo"));
    for (const id of [refused, noPhone, unkeyed]) await handOff(deps, id);
    assert.equal(posts.length, 0);
    // Everything saved on one call goes in one email.
    assert.match(sent[0].text, /not sent to DualControl because they did not agree/);
    assert.equal((await row(pool, noPhone)).emailed_at !== null, true);
    assert.equal((await row(pool, refused)).dualcontrol_status, "skipped");

    deps.fetchImpl = (async () => { throw new Error("timeout"); }) as unknown as typeof fetch;
    const failing = await lead(alpha, { details: { consent_to_contact: true, area: "SM1 1AA" } });
    await handOff(deps, failing);
    const saved = await row(pool, failing);
    assert.deepEqual([saved.dualcontrol_status, saved.emailed_at], ["failed", NOW]);
  });
});

test("no number given sends the caller's own, and a message is not an enquiry", { skip }, async () => {
  await withWorld(async ({ pool, deps, sent, posts, client, lead }) => {
    const alpha = await client("alpha", "alpha-key");
    const noPhone = await lead(alpha, { phone: undefined });
    const callback = await lead(alpha, { type: "callback" });
    const message = await lead(alpha, { type: "message", details: { consent_to_contact: true, message: "Running late" } });
    for (const id of [noPhone, callback, message]) await handOff(deps, id);
    assert.deepEqual(posts.map((post) => post.body.phone), ["+447700900111", "07700 900111"]);
    assert.equal((await row(pool, message)).dualcontrol_status, "skipped");
    assert.match(sent[0].text, /Running late/);
  });
});

test("the key is taken out of a pasted address", () => {
  const key = "0123456789abcdef".repeat(2);
  for (const pasted of [
    key, ` ${key.toUpperCase()} `,
    `https://adiapp-backend.onrender.com/api/public/enquiries/${key}`,
    `https://webapp.example.test/enquiry-form-screen?k=${key}`,
  ]) assert.equal(formKey(pasted), key);
  assert.equal(formKey(""), "");
  assert.equal(formKey("form-key-1"), "form-key-1");
});

test("a failed email is kept and tried three more times, further apart", { skip }, async () => {
  await withWorld(async ({ pool, deps, client, lead }) => {
    const id = await lead(await client("alpha"));
    let tries = 0;
    deps.sendEmail = async () => { tries++; throw new Error("mail is down"); };
    await handOff(deps, id);
    await emailDueLeads(deps);
    assert.equal(tries, 1);
    for (const minutes of [1, 6, 31, 500]) {
      deps.now = later(minutes);
      await emailDueLeads(deps);
    }
    assert.equal(tries, 4);
    assert.equal((await row(pool, id)).emailed_at, null);
  });
});

test("a test enquiry is never sent", { skip }, async () => {
  await withWorld(async ({ deps, sent, posts, client, lead }) => {
    await handOff(deps, await lead(await client("alpha", "alpha-key"), { isTest: true }));
    await emailDueLeads(deps);
    assert.deepEqual([sent.length, posts.length], [0, 0]);
  });
});

test("the call summary goes to the school, with no unconfirmed price in it", { skip }, async () => {
  await withWorld(async ({ pool, deps, sent, client }) => {
    const alpha = await client("alpha");
    let reader: string | undefined;
    await emailFinishedCall(
      { ...deps, summarise: async (_input, options) => {
        reader = options?.reader;
        return { summary: "Lessons are £25 an hour.", source: "model" };
      } },
      {
        clientId: alpha.id, callRowId: alpha.callRowId, callerNumber: "+447700900111", startedAt: NOW,
        endedAt: later(2)(), outcome: "None", lines: ["Caller: Hello"], tools: [], facts: { areas: ["Sutton"] },
      },
    );
    assert.match(reader!, /driving school/);
    assert.equal(sent[0].subject, "Call summary for alpha: +447700900111");
    assert.match(sent[0].text, /mentioned a price you have not confirmed[\s\S]*Caller: Hello[\s\S]*Poppy, the AI receptionist for alpha$/);
    assert.doesNotMatch(sent[0].text, /£25|Grant|Driving School Solutions/);
    assert.match((await pool.query("select summary from calls")).rows[0].summary, /not confirmed/);
  });
});

test("an enquiry is held until its call ends, then sent once with the summary and buttons", { skip }, async () => {
  await withWorld(async ({ pool, deps, sent, client, lead }) => {
    const alpha = await client("alpha");
    const held = { emailDueAt: later(12)() };
    await lead(alpha, { ...held, name: "<script>Jo</script>" });
    await lead(alpha, { ...held, type: "callback", name: "Jo" });
    await emailDueLeads(deps);
    assert.equal(sent.length, 0);

    await emailFinishedCall(
      { ...deps, summarise: async () => ({ summary: "Wants lessons.", source: "model" }) },
      {
        clientId: alpha.id, callRowId: alpha.callRowId, callerNumber: "+447700900111", startedAt: NOW,
        endedAt: later(2)(), outcome: "Lead saved", lines: ["Caller: Hello"], facts: { areas: ["Sutton"] },
        tools: [{ name: "leave_message", args: { message: "Ring after 6" }, result: { ok: false }, at: "" }],
      },
    );
    await emailDueLeads(deps);

    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /CALL SUMMARY\nWants lessons\.[\s\S]*Driving lessons[\s\S]*A call back[\s\S]*Ring after 6/);
    assert.match(sent[0].html!, /href="tel:07700900111"[\s\S]*href="https:\/\/wa\.me\/447700900111"/);
    assert.doesNotMatch(sent[0].html!, /<script|<img|<link/);
    assert.equal((await pool.query("select 1 from leads where emailed_at is null")).rowCount, 0);
  });
});

test("if the call never ends, the enquiry is still sent", { skip }, async () => {
  await withWorld(async ({ deps, sent, client, lead }) => {
    await lead(await client("alpha"), { emailDueAt: later(12)() });
    deps.now = later(13);
    await emailDueLeads(deps);
    assert.equal(sent.length, 1);
  });
});

test("only a real number goes on a button, and WhatsApp only for UK mobiles", () => {
  assert.equal(dialable("+44 (0)7700 900111"), "+447700900111");
  for (const bad of ["after six", "07700 900111 or 999", "javascript:alert(1)", "999", undefined]) {
    assert.equal(dialable(bad), undefined, String(bad));
  }
  assert.equal(whatsappLink("07700900111"), "https://wa.me/447700900111");
  assert.equal(whatsappLink("02081941993"), undefined);
});
