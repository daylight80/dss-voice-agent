import fs from "node:fs/promises";
import path from "node:path";
import nodemailer from "nodemailer";
import { config, hasEmailConfigured, mailProfile, type MailBusiness } from "./config.js";
import { resendConfigured, resendFromEmail, sendViaResend } from "./resend.js";
import { withDataLock } from "./data-lock.js";
import { DSS_LEADS_FILE, resolveDataRelative } from "./data-layout.js";
import { brandedHtml } from "./receptionist/email-design.js";
import { formulaJonLeadHtml } from "./formula-jon-email.js";

const EMAIL_TIMEOUT_MS = 10_000;

export const LEAD_TYPES =["lead", "callback", "message", "gbp_audit"] as const;
export type LeadType = (typeof LEAD_TYPES)[number];

export const LEAD_SOURCES = ["phone", "website_chat"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

export type LeadRecord = {
  type: LeadType;
  /** Absent on Amber's phone records, which are treated as phone. */
  source?: LeadSource;
  callId: string;
  conversationId?: string;
  from?: string;
  to?: string;
  receivedAt: string;
  name?: string;
  phone?: string;
  email?: string;
  interest?: string;
  school_or_area?: string;
  /** "solo ADI" or "driving school" when the visitor said which they are. */
  business_type?: string;
  business_name?: string;
  town?: string;
  gbp_url?: string;
  preferred_time?: string;
  message?: string;
  notes?: string;
  reason?: string;
  /**
   * Website-chat client. Absent on Amber's phone records and on Mirra's
   * lines, which stay exactly as they were. ADI sets "adi".
   */
  client?: string;
  /** "manual", "automatic", or "not sure" when a pupil said which they want. */
  transmission?: string;
  /**
   * Client-configured enquiry answers, in the order that client asks them.
   * Absent on Amber and Mirra records.
   */
  details?: Array<{ key: string; label: string; value: string }>;
  /**
   * Formula Jon phone lesson enquiries only. Absent on Amber, Mirra, ADI,
   * and on Formula Jon messages that are not copied.
   */
  dualcontrol?: "sent" | "skipped" | "failed";
};

export function leadTypeLabel(type: string | undefined): string {
  if (type === "gbp_audit") return "GBP audit request";
  if (type === "lead" || type === "callback" || type === "message") return type;
  return type || "lead";
}

/** Phone records written before Mirra have no source field. */
export function leadSourceOf(record: { source?: unknown }): LeadSource {
  return record.source === "website_chat" ? "website_chat" : "phone";
}

export async function persistRecord(record: LeadRecord, filename = "leads.jsonl"): Promise<string> {
  return appendDataFile(filename, record);
}

/** One JSON line per call, including hangups. Amber uses calls.jsonl. */
export async function persistCallRecord(record: unknown, filename = "calls.jsonl"): Promise<string> {
  return appendDataFile(filename, record);
}

export type LeadQuery = {
  source?: LeadSource;
  type?: LeadType;
  /**
   * "mirra" keeps phone records and Mirra lines (no client, or client mirra)
   * and skips other clients. Any other value matches that client only.
   */
  client?: string;
  /** Include records whose receivedAt is at or after this ISO time. */
  since?: string;
  limit?: number;
  dataDir?: string;
  /**
   * JSONL paths relative to dataDir. Defaults to the DSS lead file.
   * ADI passes the chat file and then the legacy root file.
   */
  files?: string[];
  /** Drop a later row that is the same enquiry as an earlier one. */
  dedupe?: boolean;
};

/**
 * Newest matching lines from DATA_DIR/leads.jsonl.
 * Used by the authenticated follow-up read, and safe to call while calls are appending.
 */
export async function listLeads(query: LeadQuery = {}): Promise<Record<string, unknown>[]> {
  const limit = clampLimit(query.limit);
  const sinceMs = query.since ? Date.parse(query.since) : Number.NaN;
  const files = query.files?.length ? query.files : [DSS_LEADS_FILE];
  return withDataLock(async () => {
    const matched: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const relative of files) {
      const records = await readLeadFile(path.join(query.dataDir ?? config.dataDir, relative));
      for (const record of records) {
        if (query.type && record.type !== query.type) continue;
        if (query.source && leadSourceOf(record) !== query.source) continue;
        if (query.client && !clientMatches(record, query.client)) continue;
        if (query.since) {
          const at = typeof record.receivedAt === "string" ? Date.parse(record.receivedAt) : Number.NaN;
          if (!Number.isFinite(at) || !Number.isFinite(sinceMs) || at < sinceMs) continue;
        }
        if (query.dedupe) {
          const key = leadDedupeKey(record);
          if (seen.has(key)) continue;
          seen.add(key);
        }
        matched.push(record);
      }
    }
    if (query.dedupe) matched.sort((a, b) => leadTime(b) - leadTime(a));
    else matched.reverse();
    return matched.slice(0, limit);
  });
}

async function readLeadFile(file: string): Promise<Record<string, unknown>[]> {
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const records: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    records.push(parsed as Record<string, unknown>);
  }
  return records;
}

function leadDedupeKey(record: Record<string, unknown>): string {
  const client = typeof record.client === "string" ? record.client : "";
  const type = typeof record.type === "string" ? record.type : "";
  const id =
    (typeof record.conversationId === "string" && record.conversationId) ||
    (typeof record.callId === "string" && record.callId) ||
    "";
  const at = typeof record.receivedAt === "string" ? record.receivedAt : "";
  if (id && at) return `${client}|${type}|${id}|${at}`;
  return JSON.stringify(record);
}

function leadTime(record: Record<string, unknown>): number {
  const at = typeof record.receivedAt === "string" ? Date.parse(record.receivedAt) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

function clampLimit(limit: number | undefined): number {
  if (limit == null || !Number.isFinite(limit)) return 50;
  return Math.max(0, Math.min(200, Math.floor(limit)));
}

async function appendDataFile(filename: string, record: unknown): Promise<string> {
  return withDataLock(async () => {
    const file = path.join(config.dataDir, resolveDataRelative(filename));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
    return file;
  });
}

type EmailAddress = string | string[];

type EmailMessage = {
  subject: string;
  text: string;
  record: unknown;
  logContext: Record<string, unknown>;
  /** Overrides NOTIFY_TO_EMAIL for this message. Amber leaves it unset. */
  to?: EmailAddress;
  /** Extra copy. Omitted when empty or the same as To. Amber sends none. */
  bcc?: EmailAddress;
  /** Carbon copy. Omitted when empty. */
  cc?: EmailAddress;
  /** Reply-To address. Omitted when empty. */
  replyTo?: EmailAddress;
  /** Overrides the resolved sender, including a display name. */
  from?: string;
  /** Which sender and transport to use. Defaults from the record, otherwise DSS. */
  business?: MailBusiness;
  /** Optional HTML body. Formula Jon phone leads set it; Amber stays plain text. */
  html?: string;
};

export async function deliverEmail(
  message: EmailMessage,
): Promise<{ emailed: boolean; detail: string }> {
  const { subject, text: body, record } = message;
  const recipient = recipientOf(message.to) || config.notifyToEmail || undefined;
  const bcc = bccBesides(recipient, message.bcc);
  const cc = addressBesides(recipient, message.cc);
  const replyTo = addressValue(message.replyTo);
  const business = message.business ?? businessOf(record);
  const profile = mailProfile(business);
  // Every AI Call Assist email to a school gets the shared design. The plain text is still sent.
  const html =
    business === "receptionist" && recipient
      ? ((await brandedHtml({ to: String(recipient), subject, text: body, html: message.html })) ?? message.html)
      : message.html;

  if (resendConfigured() && recipient) {
    // AI Call Assist's own address, when set, is not replaced by the shared RESEND_FROM_EMAIL.
    const ownFrom = business === "receptionist" ? process.env.RECEPTIONIST_NOTIFY_FROM_EMAIL : undefined;
    const from = resendFromEmail(profile.from, message.from?.trim() || ownFrom);
    await sendViaResend({
      from,
      to: recipient,
      subject,
      text: body,
      ...(html ? { html } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(cc ? { cc } : {}),
      ...(bcc ? { bcc } : {}),
    });
    return { emailed: true, detail: bcc ? `Resend to ${formatAddress(recipient)} bcc ${formatAddress(bcc)}` : `Resend to ${formatAddress(recipient)}` };
  }

  if (profile.webhookUrl) {
    const res = await fetch(profile.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // A live caller is waiting on this, so give up fast instead of hanging.
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      body: JSON.stringify({
        to: recipient,
        ...(bcc ? { bcc } : {}),
        from: profile.from,
        subject,
        text: body,
        ...(html ? { html } : {}),
        record,
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`EMAIL_WEBHOOK_URL failed: ${res.status} ${text}`);
    }
    return { emailed: true, detail: `Posted to EMAIL_WEBHOOK_URL (${res.status})` };
  }

  if (profile.smtp.host && recipient) {
    const transporter = nodemailer.createTransport({
      host: profile.smtp.host,
      port: profile.smtp.port,
      secure: profile.smtp.secure,
      connectionTimeout: EMAIL_TIMEOUT_MS,
      greetingTimeout: EMAIL_TIMEOUT_MS,
      socketTimeout: EMAIL_TIMEOUT_MS,
      auth:
        profile.smtp.user && profile.smtp.pass
          ? { user: profile.smtp.user, pass: profile.smtp.pass }
          : undefined,
    });
    await transporter.sendMail({
      from: profile.from,
      to: recipient,
      bcc,
      subject,
      text: body,
      ...(html ? { html } : {}),
    });
    return { emailed: true, detail: bcc ? `SMTP to ${formatAddress(recipient)} bcc ${formatAddress(bcc)}` : `SMTP to ${formatAddress(recipient)}` };
  }

  console.warn(
    "[notify] No email configured (set RESEND_API_KEY, EMAIL_WEBHOOK_URL or SMTP_* + NOTIFY_TO_EMAIL). Record saved to disk only.",
    message.logContext,
  );
  return {
    emailed: false,
    detail: "Logged only — configure RESEND_API_KEY, EMAIL_WEBHOOK_URL or SMTP_*",
  };
}

export async function notifyGrant(
  record: LeadRecord,
  options?: { to?: string; bcc?: string },
): Promise<{ emailed: boolean; detail: string }> {
  return deliverEmail({
    subject: subjectFor(record),
    text: bodyFor(record),
    // Formula Jon phone calls only; every other sender here stays plain text.
    html: record.client === "formula_jon" && record.source !== "website_chat" ? formulaJonLeadHtml(record) : undefined,
    record,
    to: options?.to,
    bcc: options?.bcc,
    logContext: { type: record.type, client: record.client },
  });
}

function businessOf(record: unknown): MailBusiness {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "dss";
  const client = (record as { client?: unknown }).client;
  if (client === "adi" || client === "formula_jon") return "formula_jon";
  return "dss";
}

function recipientOf(to: EmailAddress | undefined): EmailAddress | undefined {
  return addressValue(to);
}

function addressValue(value: EmailAddress | undefined): EmailAddress | undefined {
  if (Array.isArray(value)) {
    const addresses = value.map((item) => item.trim()).filter(Boolean);
    if (addresses.length === 0) return undefined;
    return addresses.length === 1 ? addresses[0] : addresses;
  }
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function formatAddress(value: EmailAddress): string {
  return Array.isArray(value) ? value.join(", ") : value;
}

function addressBesides(to: EmailAddress | undefined, extra: EmailAddress | undefined): EmailAddress | undefined {
  const copy = addressValue(extra);
  if (!copy) return undefined;
  if (!to) return copy;
  const taken = new Set((Array.isArray(to) ? to : [to]).map((item) => item.toLowerCase()));
  if (Array.isArray(copy)) {
    const kept = copy.filter((item) => !taken.has(item.toLowerCase()));
    if (kept.length === 0) return undefined;
    return kept.length === 1 ? kept[0] : kept;
  }
  if (taken.has(copy.toLowerCase())) return undefined;
  return copy;
}

function bccBesides(to: EmailAddress | undefined, bcc: EmailAddress | undefined): EmailAddress | undefined {
  return addressBesides(to, bcc);
}

function subjectFor(record: LeadRecord): string {
  const who = subjectPrefix(record);
  const whoFrom = oneLine(record.name ?? record.business_name) || (record.source === "website_chat" ? "visitor" : "caller");
  switch (record.type) {
    case "callback":
      return `${who}: callback request from ${whoFrom}`;
    case "message":
      return `${who}: message from ${whoFrom}`;
    case "gbp_audit":
      return `${who}: Google Business Profile audit request from ${whoFrom}`;
    default:
      return `${who}: new lead — ${whoFrom}`;
  }
}

function subjectPrefix(record: LeadRecord): string {
  if (record.client === "formula_jon") return "Formula Jon call";
  if (record.client === "adi") return "ADI (Formula Jon)";
  return record.source === "website_chat" ? "Mirra" : "Amber";
}

function clientMatches(record: Record<string, unknown>, client: string): boolean {
  const value = typeof record.client === "string" ? record.client : "";
  if (client === "mirra") return value === "" || value === "mirra";
  return value === client;
}

function detailHas(record: LeadRecord, key: string): boolean {
  return record.details?.some((detail) => detail.key === key) ?? false;
}

function areaLine(record: LeadRecord): string | null {
  if (!record.school_or_area) return null;
  const pickup = record.details?.find((detail) => detail.key === "pickup_postcode");
  if (pickup && pickup.value === record.school_or_area) return null;
  const label = record.client === "adi" || record.client === "formula_jon" ? "Area" : "School / area";
  return `${label}: ${record.school_or_area}`;
}

function oneLine(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/\s+/g, " ").trim().slice(0, 80);
}

function dualControlLine(status: LeadRecord["dualcontrol"]): string | null {
  if (status === "sent") return "DualControl: copied";
  if (status === "skipped") return "DualControl: not copied";
  if (status === "failed") return "DualControl: could not be reached";
  return null;
}

function bodyFor(record: LeadRecord): string {
  const website = record.source === "website_chat";
  const lines = [
    `Type: ${leadTypeLabel(record.type)}`,
    website ? "Source: website chat" : null,
    `Received (UTC): ${record.receivedAt}`,
    website ? `Conversation: ${record.conversationId ?? record.callId}` : `Call ID: ${record.callId}`,
    record.from ? `Caller From: ${record.from}` : null,
    ...(record.details ?? []).map((detail) => `${detail.label}: ${detail.value}`),
    record.name && !detailHas(record, "name") ? `Name: ${record.name}` : null,
    record.phone && !detailHas(record, "phone") ? `Phone: ${record.phone}` : null,
    record.email ? `Email: ${record.email}` : null,
    record.business_type ? `Business: ${record.business_type}` : null,
    record.business_name ? `Business name: ${record.business_name}` : null,
    record.town ? `Town: ${record.town}` : null,
    record.gbp_url ? `Google Business Profile: ${record.gbp_url}` : null,
    areaLine(record),
    record.transmission ? `Manual or automatic: ${record.transmission}` : null,
    record.interest ? `Interest: ${record.interest}` : null,
    record.preferred_time ? `Preferred callback: ${record.preferred_time}` : null,
    record.message ? `Message: ${record.message}` : null,
    record.notes ? `Notes: ${record.notes}` : null,
    record.reason ? `Transfer reason: ${record.reason}` : null,
    dualControlLine(record.dualcontrol),
    "",
    record.client === "formula_jon"
      ? `— ${config.formulaJonAgentName}, Formula Jon Driving School`
      : record.client === "adi"
        ? "— ADI, Formula Jon Driving School website chat"
        : website
          ? "— Mirra, Driving School Solutions website chat"
          : "— Amber, Driving School Solutions",
  ];
  return lines.filter((l) => l !== null).join("\n");
}

export { hasEmailConfigured };
