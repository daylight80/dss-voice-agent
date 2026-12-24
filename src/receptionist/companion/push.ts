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
    return { sent: messages.length };
  } catch (err) {
    console.error("[push] Expo push failed", err instanceof Error ? err.name : "error");
    return { sent: 0 };
  }
}
