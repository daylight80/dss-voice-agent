const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 10_000;

export type ResendAddress = string | string[];

export type ResendMessage = {
  from: string;
  to: ResendAddress;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: ResendAddress;
  cc?: ResendAddress;
  bcc?: ResendAddress;
};

/** Trimmed API key, or empty when Resend is not configured. Never log this value. */
export function resendApiKey(): string {
  return process.env.RESEND_API_KEY?.trim() || "";
}

export function resendConfigured(): boolean {
  return Boolean(resendApiKey());
}

/**
 * Caller `from` wins when present, including a display name. Otherwise
 * `RESEND_FROM_EMAIL`, then the fallback sender (`NOTIFY_FROM_EMAIL` or a
 * business override already resolved by the caller).
 */
export function resendFromEmail(fallbackFrom: string, callerFrom?: string): string {
  const passed = callerFrom?.trim();
  if (passed) return passed;
  const configured = process.env.RESEND_FROM_EMAIL?.trim();
  if (configured) return configured;
  return fallbackFrom;
}

export async function sendViaResend(
  message: ResendMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const apiKey = resendApiKey();
  if (!apiKey) {
    throw new Error("RESEND_API_KEY is not set");
  }

  const payload: Record<string, unknown> = {
    from: message.from,
    to: message.to,
    subject: message.subject,
  };
  if (message.html) payload.html = message.html;
  if (message.text) payload.text = message.text;
  if (message.replyTo) payload.reply_to = message.replyTo;
  if (message.cc) payload.cc = message.cc;
  if (message.bcc) payload.bcc = message.bcc;

  const res = await fetchImpl(RESEND_EMAILS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    const detail = resendErrorMessage(raw);
    throw new Error(`Resend request failed: ${res.status}${detail ? ` ${detail}` : ""}`);
  }
}

function resendErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; error?: unknown; name?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
  } catch {
    // Keep the raw body when Resend does not return JSON.
  }
  return trimmed;
}
