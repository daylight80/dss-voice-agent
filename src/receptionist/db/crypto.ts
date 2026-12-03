/**
 * AES-256-GCM for secrets kept in the database (xAI webhook secrets,
 * DualControl form keys). Stored as v1:<iv>:<tag>:<ciphertext>, base64.
 */

import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const TAG_BYTES = 16;

export function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
}

export function decryptSecret(stored: string, key: Buffer): string {
  const [version, iv, tag, body] = stored.split(":");
  if (version !== "v1" || !iv || !tag || body === undefined) {
    throw new Error("Stored secret is not in the expected format");
  }
  // authTagLength makes Node refuse a shortened tag, which would be easier to forge.
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(iv, "base64"), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
}
