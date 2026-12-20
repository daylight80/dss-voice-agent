import type pg from "pg";
import { toE164 } from "../../caller-number.js";

export type ClientContactDetails = {
  contactName?: string | null;
  schoolName?: string | null;
  contactMobile?: string | null;
  contactEmail?: string | null;
  websiteUrl?: string | null;
  gbpUrl?: string | null;
};

export function shownDetail(value: string | null | undefined): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text || "Not provided";
}

/** The six client details Grant needs, with blank values shown as Not provided. */
export function formatClientDetails(details: ClientContactDetails): string {
  return [
    `Client's name: ${shownDetail(details.contactName)}`,
    `Driving school name: ${shownDetail(details.schoolName)}`,
    `Mobile number: ${shownDetail(details.contactMobile)}`,
    `Email address: ${shownDetail(details.contactEmail)}`,
    `Website: ${shownDetail(details.websiteUrl)}`,
    `Google Business Profile: ${shownDetail(details.gbpUrl)}`,
  ].join("\n");
}

export function checkMobileNumber(raw: string): { ok: true; e164: string } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  const e164 = toE164(trimmed);
  if (!e164 || !e164.startsWith("+447") || e164.startsWith("+4470") || e164.startsWith("+4476")) return { ok: false };
  if (e164.slice(1).length !== 12) return { ok: false };
  return { ok: true, e164 };
}

export async function loadClientContactDetails(
  db: pg.Pool | pg.PoolClient,
  clientId: string,
): Promise<ClientContactDetails> {
  const found = await db.query<{
    contact_name: string | null;
    school_name: string | null;
    contact_mobile: string | null;
    contact_email: string | null;
    website_url: string | null;
    gbp_url: string | null;
    facts: Record<string, unknown> | null;
  }>(
    `select contact_name, school_name, contact_mobile, contact_email, website_url, gbp_url, facts
     from clients where id = $1`,
    [clientId],
  );
  const row = found.rows[0];
  if (!row) return {};
  const facts = row.facts && typeof row.facts === "object" ? row.facts : {};
  return {
    contactName: firstText(row.contact_name, facts.contact_name),
    schoolName: firstText(row.school_name, facts.school_name),
    contactMobile: firstText(row.contact_mobile, facts.contact_mobile),
    contactEmail: firstText(row.contact_email, facts.contact_email),
    websiteUrl: firstText(row.website_url, facts.website_url),
    gbpUrl: firstText(row.gbp_url, facts.gbp_url),
  };
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}
