/** Emailed links: single-use ones are stored hashed; top-up links are signed. */

import crypto from "node:crypto";
import type { Pool } from "../db/pool.js";

export const hashToken = (token: string): string => crypto.createHash("sha256").update(token).digest("hex");

export async function createMagicLink(
  pool: Pool,
  clientId: string | null,
  purpose: "onboarding" | "admin" | "approval",
  expiresAt: Date,
): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  await pool.query("insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, $2, $3, $4)", [
    clientId,
    purpose,
    hashToken(token),
    expiresAt,
  ]);
  return token;
}

const sign = (body: string, secret: string) => crypto.createHmac("sha256", secret).update(body).digest("base64url");

/** Lets the holder buy minutes for one client, until it expires. */
export function signTopupToken(clientId: string, expiresAt: Date, secret: string): string {
  const body = `topup.${clientId}.${Math.floor(expiresAt.getTime() / 1000)}`;
  return `${body}.${sign(body, secret)}`;
}

export function verifyTopupToken(token: string, secret: string, now: Date): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "topup") return undefined;
  const given = Buffer.from(parts[3]);
  const expected = Buffer.from(sign(parts.slice(0, 3).join("."), secret));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return undefined;
  return Number(parts[2]) * 1000 > now.getTime() ? parts[1] : undefined;
}

/** Grant's link for one request to approve one script version. */
export function signApprovalToken(
  claim: { approvalId: string; clientId: string; version: number },
  expiresAt: Date,
  secret: string,
): string {
  const body = `approval.${claim.approvalId}.${claim.clientId}.${claim.version}.${Math.floor(expiresAt.getTime() / 1000)}`;
  return `${body}.${sign(body, secret)}`;
}

export function verifyApprovalToken(token: string, secret: string, now: Date) {
  const parts = token.split(".");
  if (parts.length !== 6 || parts[0] !== "approval") return undefined;
  const given = Buffer.from(parts[5]);
  const expected = Buffer.from(sign(parts.slice(0, 5).join("."), secret));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return undefined;
  if (Number(parts[4]) * 1000 <= now.getTime()) return undefined;
  return { approvalId: parts[1], clientId: parts[2], version: Number(parts[3]) };
}
