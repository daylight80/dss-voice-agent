import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { receptionistDbConfig, receptionistEnabled } from "../../src/receptionist/config.js";
import { decryptSecret, encryptSecret } from "../../src/receptionist/db/crypto.js";
import { startReceptionist } from "../../src/receptionist/startup.js";

const key = () => crypto.randomBytes(32);

test("the module is off unless switched on, and then starts nothing", async () => {
  assert.equal(receptionistEnabled({}), false);
  assert.equal(receptionistEnabled({ RECEPTIONIST_ENABLED: "yes" }), false);
  assert.equal(receptionistEnabled({ RECEPTIONIST_ENABLED: " TRUE " }), true);
  assert.equal(await startReceptionist({}), undefined);
});

test("missing or wrong settings are named without their values", () => {
  assert.throws(() => receptionistDbConfig({}), /DATABASE_URL, APP_ENCRYPTION_KEY/);
  const short = Buffer.from("too short").toString("base64");
  assert.throws(
    () => receptionistDbConfig({ DATABASE_URL: "postgres://u:hidden@h/db", APP_ENCRYPTION_KEY: short }),
    (err: Error) => /APP_ENCRYPTION_KEY/.test(err.message) && !err.message.includes(short) && !err.message.includes("hidden"),
  );
  const good = receptionistDbConfig({ DATABASE_URL: "postgres://h/db", APP_ENCRYPTION_KEY: key().toString("base64") });
  assert.equal(good.encryptionKey.length, 32);
});

test("a stored secret round-trips and does not contain the plain text", () => {
  const k = key();
  const plain = `fake-secret-${crypto.randomUUID()}`;
  const stored = encryptSecret(plain, k);
  assert.match(stored, /^v1:/);
  assert.equal(stored.includes(plain), false);
  assert.notEqual(stored, encryptSecret(plain, k));
  assert.equal(decryptSecret(stored, k), plain);
});

test("a tampered secret, a shortened tag or the wrong key is refused", () => {
  const k = key();
  const [version, iv, tag, body] = encryptSecret("fake-secret", k).split(":");
  const flipped = Buffer.from(body, "base64");
  flipped[0] ^= 1;
  assert.throws(() => decryptSecret([version, iv, tag, flipped.toString("base64")].join(":"), k));
  const shortTag = Buffer.from(tag, "base64").subarray(0, 4).toString("base64");
  assert.throws(() => decryptSecret([version, iv, shortTag, body].join(":"), k));
  assert.throws(() => decryptSecret([version, iv, tag, body].join(":"), key()));
  assert.throws(() => decryptSecret("plain text", k));
});
