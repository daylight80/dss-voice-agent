import assert from "node:assert/strict";
import test from "node:test";
import { createTwilioProvider } from "../../src/receptionist/provisioning/twilio.js";
import { createXaiRegistrar } from "../../src/receptionist/provisioning/xai.js";
import { fakeTelephony, LIVE, type FakeTelephony } from "../helpers/fake-telephony.js";

const twilio = (fake: FakeTelephony) =>
  createTwilioProvider({
    accountSid: "ACtest",
    keySid: "SKtest",
    keySecret: "test-secret",
    fetchImpl: fake.fetchImpl,
    sleep: async () => {},
  });
const xai = (fake: FakeTelephony) => createXaiRegistrar({ apiKey: "test-key", fetchImpl: fake.fetchImpl, sleep: async () => {} });
const posts = (fake: FakeTelephony) => fake.requests.filter((r) => r.method === "POST");

test("a read is retried after a network error or 503, and gives up without repeating the response", async () => {
  const fake = fakeTelephony();
  fake.faults.push({ method: "GET", path: /Bundles/ }, { method: "GET", path: /Bundles/, status: 503 });
  assert.equal((await twilio(fake).checkBundle("BUlocal")).status, "twilio-approved");
  assert.equal(fake.requests.length, 3);

  for (let i = 0; i < 5; i += 1) fake.faults.push({ method: "GET", path: /Bundles/, status: 500 });
  await assert.rejects(twilio(fake).checkBundle("BUlocal"), (err: Error) => {
    assert.match(err.message, /500/);
    assert.doesNotMatch(err.message, /secret/);
    return true;
  });
});

test("a purchase whose reply is lost is not sent twice", async () => {
  const fake = fakeTelephony();
  fake.faults.push({ method: "POST", path: /IncomingPhoneNumbers/, after: true });
  await assert.rejects(twilio(fake).buy({ e164: "+441737000001", bundleSid: "BUlocal", friendlyName: "amber-client-1" }));
  assert.equal(posts(fake).length, 1);
  assert.deepEqual(await twilio(fake).findOwned!("amber-client-1"), { sid: fake.numbers[1].sid, e164: "+441737000001" });
});

test("the trunk copies the live trunk's Secure setting by reading it only, and is made once", async () => {
  const fake = fakeTelephony();
  fake.numbers.push({ sid: "PN9", phone_number: "+441737000009", friendly_name: "x", trunk_sid: null });
  const input = { name: "amber-client-1", e164: "+441737000009", numberSid: "PN9" };
  const first = await twilio(fake).createTrunk(input);
  const second = await twilio(fake).createTrunk(input);
  assert.equal(second.sid, first.sid);
  const made = fake.trunks.find((t) => t.sid === first.sid)!;
  assert.equal(made.secure, true);
  assert.equal(made.transfer_mode, "enable-all");
  assert.deepEqual(made.urls, ["sip:+441737000009@sip.voice.x.ai;transport=tls"]);
  assert.deepEqual(made.numbers, ["PN9"]);
  assert.equal(fake.trunks.length, 2);
  assert.equal(posts(fake).filter((r) => r.url.href.includes("TKlive")).length, 0);
});

test("the live DSS number is refused before anything is changed", async () => {
  const fake = fakeTelephony();
  await assert.rejects(twilio(fake).buy({ e164: LIVE, bundleSid: "BUlocal", friendlyName: "x" }), /live/i);
  await assert.rejects(twilio(fake).createTrunk({ name: "x", e164: LIVE, numberSid: "PNlive" }), /live/i);
  await assert.rejects(twilio(fake).placeCall({ to: LIVE, from: "+441737000002", twiml: "<Response/>" }), /live/i);
  await assert.rejects(twilio(fake).releaseNumber({ e164: LIVE, numberSid: "PNlive", trunkSid: "TKlive" }), /live/i);
  await assert.rejects(xai(fake).register({ e164: LIVE, name: "x", webhookUrl: "https://a.test/h" }), /live/i);
  assert.equal(fake.requests.filter((r) => r.method !== "GET").length, 0);
  assert.equal(fake.numbers.some((n) => n.sid === "PNlive"), true);
});

test("releasing a number detaches its trunk and deletes it, and a second release is safe", async () => {
  const fake = fakeTelephony();
  fake.numbers.push({ sid: "PN9", phone_number: "+441737000009", friendly_name: "x", trunk_sid: "TK9" });
  fake.trunks.push({ sid: "TK9", friendly_name: "amber-client-1", secure: true, transfer_mode: "enable-all", urls: [], numbers: ["PN9"] });
  await twilio(fake).releaseNumber({ e164: "+441737000009", numberSid: "PN9", trunkSid: "TK9" });
  assert.equal(fake.numbers.some((n) => n.sid === "PN9"), false);
  assert.deepEqual(fake.trunks.find((t) => t.sid === "TK9")?.numbers, []);
  await twilio(fake).releaseNumber({ e164: "+441737000009", numberSid: "PN9", trunkSid: "TK9" });
  assert.equal(fake.numbers.some((n) => n.sid === "PNlive"), true);
});

test("registering a number that already has a registration replaces it, so one remains", async () => {
  const fake = fakeTelephony();
  const input = { e164: "+441737000009", name: "amber-1", webhookUrl: "https://a.test/webhooks/xai/incoming/1" };
  await xai(fake).register(input);
  const again = await xai(fake).register({ ...input, name: "amber-2" });
  assert.equal(fake.registrations.length, 1);
  assert.equal(fake.registrations[0].name, "amber-2");
  assert.equal(again.secret, `whsec_${again.id}`);
});
