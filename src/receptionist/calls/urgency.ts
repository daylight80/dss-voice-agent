/**
 * Messages from pupils about a lesson happening today. Values are whitelisted and
 * anything else is dropped, so an odd value never refuses a tool call.
 */

export const URGENCIES = ["normal", "urgent_today"] as const;
export const CALL_CATEGORIES = ["new_enquiry", "existing_pupil_urgent", "existing_pupil_general", "other"] as const;

export const URGENT_CHANNEL_ID = "urgent-calls";
export const URGENT_PUSH_TITLE = "Urgent: pupil message for today";

export function urgencyFields(source: Record<string, unknown>): { urgency?: string; call_category?: string } {
  const pick = (value: unknown, allowed: readonly string[]) => {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    return allowed.includes(text) ? text : undefined;
  };
  const urgency = pick(source.urgency, URGENCIES);
  const category = pick(source.call_category, CALL_CATEGORIES);
  return { ...(urgency ? { urgency } : {}), ...(category ? { call_category: category } : {}) };
}

export function isUrgent(source: Record<string, unknown>): boolean {
  return urgencyFields(source).urgency === "urgent_today";
}

export function urgentHeadline(name: string | undefined): string {
  return `Urgent: ${name?.trim() || "a caller"} has a message about today`;
}

/** The phone alert. Short, and never carries the caller's number. */
export function urgentPush(name: string | undefined, message: unknown) {
  const text = typeof message === "string" ? message.replace(/\s+/g, " ").trim() : "";
  const short = text.length > 120 ? `${text.slice(0, 117)}...` : text;
  return {
    title: URGENT_PUSH_TITLE,
    body: `${name?.trim() || "A caller"} — ${short || "Please check your calls."}`,
    priority: "high" as const,
    channelId: URGENT_CHANNEL_ID,
  };
}
