import type pg from "pg";
import { sendClientPush } from "./push.js";

/** A call still labelled New after this long gets one nudge. */
export const NUDGE_DELAY_MS = 2 * 60 * 60 * 1000;
/** Nudges go out from 8am until 8pm London time. */
export const NUDGE_FIRST_HOUR = 8;
export const NUDGE_LAST_HOUR = 20;
/** Calls older than this are never nudged, so a long outage cannot cause a burst. */
const NUDGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const LONDON_HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "numeric", hourCycle: "h23" });

export function londonHour(at: Date): number {
  return Number(LONDON_HOUR.format(at));
}

export function withinNudgeHours(at: Date): boolean {
  const hour = londonHour(at);
  return hour >= NUDGE_FIRST_HOUR && hour < NUDGE_LAST_HOUR;
}

type Claimed = { id: string; client_id: string; call_sid: string; caller_number: string | null };

/**
 * Send one push for each enquiry that is still New after the delay.
 * A call is claimed in the same statement that selects it, so it is nudged at most once,
 * even if the job runs twice or the server restarts. Nothing here touches call handling.
 */
export async function sendDueNudges(
  pool: pg.Pool,
  now: Date,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: number }> {
  if (!withinNudgeHours(now)) return { sent: 0 };
  const claimed = await pool.query<Claimed>(
    `update call_transcripts t set nudged_at = $1
     where t.id in (
       select ct.id
       from call_transcripts ct
       join clients c on c.id = ct.client_id
       where ct.nudged_at is null
         and ct.outcome = 'enquiry'
         and ct.lead_label = 'new'
         and ct.expires_at > $1
         and ct.started_at <= $1::timestamptz - $2::bigint * interval '1 millisecond'
         and ct.started_at > $1::timestamptz - $3::bigint * interval '1 millisecond'
         and c.callback_nudges_enabled_at is not null
         and ct.started_at >= c.callback_nudges_enabled_at
         and c.push_notifications_enabled = true
         -- A test call never buzzes the school.
         and not exists (
           select 1 from calls k where k.xai_call_id = ct.call_sid and k.client_id = ct.client_id and k.is_test
         )
         -- No reminder for a caller the school told it could not take on.
         and not (
           coalesce(c.facts->>'out_of_area_policy', '') = 'polite_decline'
           and exists (
             select 1 from leads l join calls k on k.id = l.call_id
              where k.xai_call_id = ct.call_sid and k.client_id = ct.client_id
                and l.details->>'out_of_area' = 'true'
           )
         )
       order by ct.started_at
       limit 200
       for update of ct skip locked
     )
     returning t.id, t.client_id, t.call_sid, t.caller_number`,
    [now, NUDGE_DELAY_MS, NUDGE_MAX_AGE_MS],
  );
  let sent = 0;
  for (const call of claimed.rows) {
    try {
      const who = call.caller_number?.trim() || "A caller";
      const result = await sendClientPush(
        pool,
        call.client_id,
        {
          title: "Callback needed",
          body: `${who} still needs a callback`,
          data: { kind: "nudge", callId: call.id, callSid: call.call_sid },
        },
        fetchImpl,
      );
      sent += result.sent > 0 ? 1 : 0;
    } catch (err) {
      console.error("[nudge] push failed", err instanceof Error ? err.name : "error");
    }
  }
  return { sent };
}

/** Checks every ten minutes. A failure is logged and never reaches anything else. */
export function startNudgeJob(pool: pg.Pool, everyMs = 10 * 60 * 1000): () => void {
  const run = () => {
    void sendDueNudges(pool, new Date()).catch((err: unknown) => {
      console.error("[nudge] job failed", err instanceof Error ? err.message : "error");
    });
  };
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
