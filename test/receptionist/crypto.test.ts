import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { decryptSecret, encryptSecret, encryptionKeyFromEncoded } from "../../src/receptionist/db/crypto.js";

test("a stored secret round-trips and is not the plaintext", () => {
  const key = crypto.randomBytes(32);
  const plaintext = "webhook-secret-round-trip";
  const stored = encryptSecret(plaintext, key);
  assert.equal(stored.startsWith("v1:"), true);
  assert.equal(stored.includes(plaintext), false);
  assert.equal(decryptSecret(stored, key), plaintext);
  assert.notEqual(encryptSecret(plaintext, key), stored);
});

test("a tampered secret or the wrong key does not decrypt", () => {
  const key = crypto.randomBytes(32);
  const stored = encryptSecret("one-secret", key);
  const parts = stored.split(":");
  parts[3] = Buffer.from("tampered").toString("base64");
  assert.throws(() => decryptSecret(parts.join(":"), key), /could not be read/);
  assert.throws(() => decryptSecret(stored, crypto.randomBytes(32)), /could not be read/);
  assert.throws(() => decryptSecret("nope", key), /could not be read/);
});

test("the encryption key must be 32 bytes and is never echoed", () => {
  const encoded = crypto.randomBytes(32).toString("base64");
  assert.equal(encryptionKeyFromEncoded(encoded).length, 32);
  assert.throws(() => encryptionKeyFromEncoded(""), /APP_ENCRYPTION_KEY/);
  try {
    encryptionKeyFromEncoded("aaaa");
    assert.fail("expected a short key to be refused");
  } catch (err) {
    assert.match(String(err), /32 bytes/);
    assert.equal(String(err).includes("aaaa"), false);
  }
});
