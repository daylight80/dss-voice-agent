import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type { SendEmail } from "../../src/receptionist/calls/usage.js";
import { provisioningConfig } from "../../src/receptionist/config.js";
import { decryptSecret } from "../../src/receptionist/db/crypto.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { dryRunTwilio, dryRunXai } from "../../src/receptionist/provisioning/dry-run.js";
import { ProviderError, request } from "../../src/receptionist/provisioning/http.js";
import { createProvisioner, type ProvisionDeps } from "../../src/receptionist/provisioning/run.js";
import { twilioApi, type TwilioApi } from "../../src/receptionist/provisioning/twilio.js";
import { xaiPhones, type XaiPhones } from "../../src/receptionist/provisioning/xai.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const KEY = crypto.randomBytes(32);
const DSS = "+442081941993";
const NOW = new Date("2027-01-15T12:00:00Z");

test("it is a dry run unless switched off on purpose, and live needs the Twilio settings", () => {
  for (const value of [undefined, "", "no", "0", "true"]) {
    assert.equal(provisioningConfig({ PROVISIONING_DRY_RUN: value }).dryRun, true);
  }
  assert.throws(() => provisioningConfig({ PROVISIONING_DRY_RUN: "false" }), /TWILIO_ACCOUNT_SID.*TWILIO_TEST_CALLER_NUMBER.*TWILIO_MOBILE_BUNDLE_SID/);
  assert.throws(() => provisioningConfig({ NUMBER_TYPE: "satellite" }), /NUMBER_TYPE/);
  assert.equal(provisioningConfig({}).maxPurchasesPerDay, 3);
});

type Call = { method: string; url: string; body: string };

function fakeFetch(answer: (call: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const call = { method: init.method!, url, body: String(init.body ?? "") };
    calls.push(call);
    const [status, body] = answer(call);
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

test("only reads are retried, and error text carries no response body", async () => {
  const { calls, fetcher } = fakeFetch(() => [503, { message: "private detail" }]);
  const send = (method: string) =>
    request(fetcher, "Twilio", "https://x.test", { method, headers: {} }, async () => {});
  await assert.rejects(send("GET"), (err: ProviderError) => err.transient && !err.message.includes("private"));
  assert.equal(calls.length, 3);
  await assert.rejects(send("POST"));
  assert.equal(calls.length, 4);
});

test("the trunk points at this number, allows transfers, and is completed rather than repeated", async () => {
  const state = { trunks: [] as unknown[], urls: [] as unknown[], numbers: [] as unknown[] };
  const { calls, fetcher } = fakeFetch(({ method, url, body }) => {
    const form = new URLSearchParams(body);
    const kind = url.includes("OriginationUrls") ? "urls" : url.includes("PhoneNumbers") ? "numbers" : "trunks";
    if (method === "GET") {
      return [200, { trunks: state.trunks, origination_urls: state.urls, phone_numbers: state.numbers, meta: {} }];
    }
    if (kind === "trunks") state.trunks.push({ sid: "TK1", friendly_name: form.get("FriendlyName") });
    if (kind === "urls") state.urls.push({ sip_url: form.get("SipUrl") });
    if (kind === "numbers") state.numbers.push({ sid: form.get("PhoneNumberSid") });
    return [201, { sid: "TK1" }];
  });
  const api = twilioApi({ accountSid: "acc", keySid: "key", keySecret: "s" }, fetcher);
  const trunk = {
    friendlyName: "amber-client-1", secure: false,
    originationUrl: "sip:+447700900001@sip.voice.x.ai;transport=tls", numberSid: "PN1",
  };
  assert.equal(await api.ensureTrunk(trunk), "TK1");
  assert.equal(await api.ensureTrunk(trunk), "TK1");
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 3);
  assert.match(posts[0].body, /TransferMode=enable-all&TransferCallerId=from-transferee/);
  assert.equal(new URLSearchParams(posts[1].body).get("SipUrl"), trunk.originationUrl);
});

test("xAI gets the number and this client's webhook, and an orphan can be found and removed", async () => {
  const { calls, fetcher } = fakeFetch(({ method }) => {
    if (method === "DELETE") return [204, null];
    if (method === "GET") return [200, { phone_numbers: [{ phone_number_id: "phone_old", phone_number: "+447700900001" }] }];
    return [200, { phone_number: { phone_number_id: "phone_new" }, webhook: { dispatch_signing_secret: "shown-once" } }];
  });
  const api = xaiPhones(() => "k", fetcher);
  assert.equal(await api.findByNumber("+447700900001"), "phone_old");
  await api.remove("phone_old");
  const made = await api.create({
    e164: "+447700900001", name: "amber-1", webhookUrl: "https://a.test/webhooks/xai/incoming/1", allowedAddresses: [],
  });
  assert.deepEqual(made, { id: "phone_new", secret: "shown-once" });
  assert.deepEqual(JSON.parse(calls[2].body), {
    origin: "byo_trunk", name: "amber-1", phone_number: "+447700900001",
    webhook: { name: "amber-1", url: "https://a.test/webhooks/xai/incoming/1" },
  });
});

type World = {
  pool: Pool;
  deps: ProvisionDeps;
  log: string[];
  sent: Parameters<SendEmail>[0][];
  client: () => Promise<string>;
  run: (id: string) => Promise<void>;
  status: (id: string) => Promise<string>;
};

async function withWorld(
  fn: (world: World) => Promise<void>,
  options: { twilio?: Partial<TwilioApi>; xai?: Partial<XaiPhones> } = {},
) {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const log: string[] = [];
    const sent: Parameters<SendEmail>[0][] = [];
    let numbers = 0;
    const registrations = new Map<string, string>();
    const owned = new Map<string, { sid: string; e164: string; status: string }>();
    const twilio: TwilioApi = {
      bundleStatus: async () => "twilio-approved",
      findOwned: async (name) => owned.get(name),
      findAvailable: async () => `+44770090010${numbers}`,
      buy: async (order) => {
        log.push(`buy ${order.e164}`);
        numbers++;
        const number = { sid: `PN${numbers}`, e164: order.e164, status: "in-use" };
        owned.set(order.friendlyName, number);
        return number;
      },
      getNumber: async (sid) => ({ sid, e164: "", status: "in-use" }),
      placeCall: async () => "CA1",
      release: async () => {},
      ensureTrunk: async (trunk) => (log.push(`trunk ${trunk.originationUrl}`), "TK1"),
      ...options.twilio,
    };
    const xai: XaiPhones = {
      findByNumber: async (e164) => registrations.get(e164),
      create: async (phone) => {
        log.push(`register ${phone.e164} ${phone.webhookUrl}`);
        registrations.set(phone.e164, "phone_1");
        return { id: "phone_1", secret: "shown-once" };
      },
      remove: async (id) => {
        log.push(`remove ${id}`);
        registrations.clear();
      },
      ...options.xai,
    };
    const deps: ProvisionDeps = {
      pool, twilio, xai, encryptionKey: KEY, publicBaseUrl: "https://amber.example.test",
      config: provisioningConfig({}), protectedNumbers: [DSS], notifyEmail: "agency@example.test",
      approvalEmail: "approve@example.test", approvalSecret: "s".repeat(32),
      sendEmail: async (message) => (sent.push(message), true), now: () => NOW,
    };
    const client = async () =>
      (await pool.query(
        `insert into clients (plan, contact_email, status, school_name, assistant_name, facts)
         values ('entry', 'school@example.test', 'details_submitted', 'Oak Driving School', 'Poppy', '{"areas":["Sutton"]}')
         returning id`,
      )).rows[0].id as string;
    const status = async (id: string) => (await pool.query("select status from clients where id = $1", [id])).rows[0].status;
    // A provisioner reads deps as it goes, so a test can change them between runs.
    const provisioner = createProvisioner(deps);
    await fn({ pool, deps, log, sent, client, status, run: provisioner.provision });
  });
}

test("a full run buys, trunks and registers once, however often it is run", { skip }, async () => {
  await withWorld(async ({ pool, log, sent, client, run, status }) => {
    const id = await client();
    await Promise.all([run(id), run(id)]);
    await run(id);
    assert.deepEqual(log, [
      "buy +447700900100",
      "trunk sip:+447700900100@sip.voice.x.ai;transport=tls",
      `register +447700900100 https://amber.example.test/webhooks/xai/incoming/${id}`,
    ]);
    assert.equal(await status(id), "awaiting_approval");
    const row = (await pool.query("select * from client_numbers")).rows[0];
    assert.deepEqual([row.status, row.twilio_trunk_sid, row.xai_phone_id], ["registered", "TK1", "phone_1"]);
    assert.equal(decryptSecret(row.xai_webhook_secret_enc, KEY), "shown-once");
    assert.equal((await pool.query("select 1 from script_versions")).rowCount, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /\/amber\/approve\//);
  });
});

test("a registration whose secret was never saved is removed and made again", { skip }, async () => {
  await withWorld(async ({ pool, deps, log, client, run, status }) => {
    const id = await client();
    // A key of the wrong size makes saving the secret fail after xAI has answered.
    deps.encryptionKey = Buffer.alloc(3);
    await run(id);
    assert.equal(log.at(-1), "remove phone_1");
    assert.equal(await status(id), "provisioning");
    deps.encryptionKey = KEY;
    await run(id);
    assert.equal(await status(id), "awaiting_approval");
    assert.equal(log.filter((line) => line.startsWith("buy")).length, 1);
    assert.equal((await pool.query("select 1 from client_numbers where xai_webhook_secret_enc is not null")).rowCount, 1);
  });
});

test("an unapproved bundle blocks, tells Grant once, buys nothing, and recovers", { skip }, async () => {
  let bundle = "pending-review";
  await withWorld(async ({ log, sent, client, run, status }) => {
    const id = await client();
    await run(id);
    await run(id);
    assert.equal(await status(id), "provisioning_blocked");
    assert.deepEqual(log, []);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /not approved \(status: pending-review\)/);
    bundle = "twilio-approved";
    await run(id);
    assert.equal(await status(id), "awaiting_approval");
  }, { twilio: { bundleStatus: async () => bundle } });
});

test("the daily purchase limit holds", { skip }, async () => {
  await withWorld(async ({ deps, log, client, run, status }) => {
    deps.config = { ...deps.config, maxPurchasesPerDay: 1 };
    const [first, second] = [await client(), await client()];
    await run(first);
    await run(second);
    assert.equal(await status(second), "provisioning_blocked");
    assert.equal(log.filter((line) => line.startsWith("buy")).length, 1);
  });
});

test("a refused step waits for Grant and is not retried by the sweep", { skip }, async () => {
  let tries = 0;
  await withWorld(async ({ deps, client, run, status }) => {
    const id = await client();
    await run(id);
    await createProvisioner(deps).sweep();
    assert.equal(await status(id), "provisioning_blocked");
    assert.equal(tries, 1);
  }, { twilio: { ensureTrunk: async () => { tries++; throw new ProviderError("Twilio returned 403", false); } } });
});

test("DSS's own number is never touched", { skip }, async () => {
  await withWorld(async ({ log, client, run, status }) => {
    const id = await client();
    await run(id);
    assert.deepEqual(log, []);
    assert.equal(await status(id), "provisioning_blocked");
  }, { twilio: { findAvailable: async () => DSS } });
});

test("a closed subscription buys nothing", { skip }, async () => {
  await withWorld(async ({ pool, log, client, run }) => {
    const id = await client();
    await pool.query("update clients set status = 'closed'");
    await run(id);
    assert.deepEqual(log, []);
  });
});

test("a dry run completes without any network request", { skip }, async () => {
  await withWorld(async ({ pool, deps, sent, client, status }) => {
    const real = globalThis.fetch;
    globalThis.fetch = () => assert.fail("a dry run must call nobody");
    try {
      deps.twilio = dryRunTwilio(pool);
      deps.xai = dryRunXai;
      const [first, second] = [await client(), await client()];
      const provisioner = createProvisioner(deps);
      await provisioner.sweep();
      assert.deepEqual([await status(first), await status(second)], ["awaiting_approval", "awaiting_approval"]);
      const numbers = await pool.query("select e164 from client_numbers order by e164");
      assert.deepEqual(numbers.rows.map((r) => r.e164), ["+447700900000", "+447700900001"]);
      assert.ok(sent.length === 2 && sent.every((m) => m.text.startsWith("DRY RUN")));
    } finally {
      globalThis.fetch = real;
    }
  });
});
