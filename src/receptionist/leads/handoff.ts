import { mapAdiEnquiryToDualControl, type AdiEnquirySource, type DualControlEnquiryBody } from "../../adi-dualcontrol.js";
import { deliverEmail } from "../../notify.js";
import { receptionistConfig } from "../config.js";
import { queueMail } from "../stripe/outbox.js";
import { decryptSecret } from "../db/crypto.js";
import type pg from "pg";

export function formKeyFrom(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const segment = trimmed.includes("/") ? (trimmed.split("/").filter(Boolean).pop() ?? "") : trimmed;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(segment)) return undefined;
  return segment;
}

/** One email to each of the school's addresses, three tries each. Marks every lead it covers. */
export async function emailLeads(
  pool: pg.Pool,
  input: { leadIds: string[]; clientId: string; recipients: string[]; subject: string; text: string; html?: string },
): Promise<void> {
  const addresses = input.recipients.map((item) => item.trim()).filter(Boolean);
  let emailed = false;
  for (const to of addresses) {
    let failed = false;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const sent = await deliverEmail({
          business: "receptionist",
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
          record: { type: "lead", client: input.clientId, leadId: input.leadIds[0] },
          to,
          logContext: { type: "lead", client: input.clientId, attempt },
        });
        failed = false;
        if (sent.emailed) {
          emailed = true;
          break;
        }
      } catch (err) {
        failed = true;
        console.error("[lead] enquiry email failed", err instanceof Error ? err.name : "error");
      }
    }
    if (failed) {
      await queueMail(pool, {
        to,
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
      }).catch(() => console.error("[lead] enquiry email could not be queued"));
    }
  }
  if (emailed) {
    await pool.query("update leads set emailed_at = now() where id = any($1) and client_id = $2", [input.leadIds, input.clientId]);
  }
}

export async function handoffLead(
  pool: pg.Pool,
  input: {
    leadId: string;
    clientId: string;
    school: string;
    recipients: string[];
    subject: string;
    text: string;
    html?: string;
    emailEnabled?: boolean;
    name?: string;
    phone?: string;
    consent: boolean;
    linked: boolean;
    keyCipher: string | null;
    encryptionKey?: Buffer;
    fetchImpl?: typeof fetch;
    /** Pupil details for DualControl, beyond the name and number. */
    enquiry?: AdiEnquirySource;
  },
): Promise<void> {
  if (input.emailEnabled !== false) await emailLeads(pool, { ...input, leadIds: [input.leadId] });

  const status = await postDualControl(input);
  await pool.query("update leads set dualcontrol_status = $3 where id = $1 and client_id = $2", [
    input.leadId,
    input.clientId,
    status,
  ]);
}

async function postDualControl(input: {
  name?: string;
  phone?: string;
  consent: boolean;
  linked: boolean;
  keyCipher: string | null;
  encryptionKey?: Buffer;
  fetchImpl?: typeof fetch;
  enquiry?: AdiEnquirySource;
}): Promise<"sent" | "failed" | "skipped"> {
  if (!input.linked || !input.keyCipher || !input.encryptionKey) return "skipped";
  if (!input.consent || !input.name?.trim() || !input.phone?.trim()) return "skipped";
  let key = "";
  try {
    key = formKeyFrom(decryptSecret(input.keyCipher, input.encryptionKey)) ?? "";
  } catch {
    return "failed";
  }
  if (!key) return "skipped";
  const body = mapAdiEnquiryToDualControl(
    { message: "Phone enquiry", ...input.enquiry, name: input.name, phone: input.phone },
    "Via AI Call Assist",
  );
  if (!body) return "skipped";
  const base = receptionistConfig.dualControlApiBase.replace(/\/$/, "");
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${base}/public/enquiries/${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, source: "ai_receptionist" } satisfies DualControlEnquiryBody),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      console.error("[amber] DualControl enquiry was not accepted", response.status);
      return "failed";
    }
    return "sent";
  } catch (err) {
    console.error("[amber] DualControl enquiry failed", err instanceof Error ? err.name : "error");
    return "failed";
  }
}
