import type pg from "pg";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

export type PushNotice = {
  title: string;
  body: string;
  data?: Record<string, string>;
  priority?: "high";
  /** Android notification channel. The app must have created it, or Android hides the alert. */
  channelId?: string;
};

/**
 * Send an Expo push to every registered device for this school.
 * No token, or push turned off, is a quiet no-op.
 */
export async function sendClientPush(
  pool: pg.Pool,
  clientId: string,
  notice: PushNotice,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: number }> {
  const enabled = await pool.query<{ push_notifications_enabled: boolean }>(
    "select push_notifications_enabled from clients where id = $1",
    [clientId],
  );
  if (!enabled.rows[0]?.push_notifications_enabled) return { sent: 0 };

  const tokens = await pool.query<{ expo_push_token: string }>(
    "select expo_push_token from client_push_tokens where client_id = $1",
    [clientId],
  );
  if (!tokens.rows.length) return { sent: 0 };

  const messages = tokens.rows.map((row) => ({
    to: row.expo_push_token,
    title: notice.title,
    body: notice.body,
    sound: "default" as const,
    data: notice.data ?? {},
    ...(notice.priority ? { priority: notice.priority } : {}),
    ...(notice.channelId ? { channelId: notice.channelId } : {}),
  }));

  try {
    const response = await fetchImpl(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      console.error("[push] Expo push was not accepted", response.status);
      return { sent: 0 };
    }
    // Expo answers per phone, in order. A phone that has gone is removed so it is not mistaken for a delivery.
    const reply = (await response.json().catch(() => undefined)) as
      | { data?: Array<{ status?: string; details?: { error?: string } }> }
      | undefined;
    const tickets = Array.isArray(reply?.data) ? reply.data : [];
    const gone = messages.filter((_, i) => tickets[i]?.details?.error === "DeviceNotRegistered").map((message) => message.to);
    if (gone.length) await pool.query("delete from client_push_tokens where expo_push_token = any($1)", [gone]);
    const failed = tickets.filter((ticket) => ticket.status === "error").length;
    if (failed) console.error("[push] Expo refused messages", failed);
    return { sent: messages.length - failed };
  } catch (err) {
    console.error("[push] Expo push failed", err instanceof Error ? err.name : "error");
    return { sent: 0 };
  }
}
