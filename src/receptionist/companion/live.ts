import type pg from "pg";
import { EFFECTIVE_AVAILABILITY_SQL } from "../clients/availability.js";
import { parseFacts } from "../clients/facts.js";
import { receptionistConfig } from "../config.js";
import { transferToSchool } from "../calls/transfer.js";
import { clientOfficeOpen } from "../script/render.js";
import type { TranscriptTurn } from "./transcripts.js";

/** A call with no new turn for this long is treated as over, whatever the row says. */
export const LIVE_STALE_MINUTES = 30;
/** Pause between telling the caller they are being connected and sending the transfer. */
export const DEFAULT_ANNOUNCE_DELAY_MS = 3000;

export type LiveControls = {
  /** Asks the receptionist to say something to the caller now. */
  say: (instructions: string) => void;
};

const controlsByCall = new Map<string, LiveControls>();

export function registerLiveControls(callSid: string, controls: LiveControls): void {
  controlsByCall.set(callSid, controls);
}

export function unregisterLiveControls(callSid: string): void {
  controlsByCall.delete(callSid);
}

export async function startLiveCall(
  pool: pg.Pool,
  input: { clientId: string; callSid: string; callerNumber?: string; startedAt: Date },
): Promise<void> {
  await pool.query(
    `insert into live_calls (call_sid, client_id, caller_number, started_at, updated_at)
     values ($1, $2, $3, $4, $4)
     on conflict (call_sid) do nothing`,
    [input.callSid, input.clientId, input.callerNumber ?? null, input.startedAt],
  );
}

export async function publishLiveTurns(
  pool: pg.Pool,
  input: { clientId: string; callSid: string; callerNumber?: string; turns: TranscriptTurn[]; now: Date },
): Promise<void> {
  await pool.query(
    `update live_calls
     set turns = $3::jsonb,
         caller_number = coalesce($4, caller_number),
         updated_at = $5
     where call_sid = $1 and client_id = $2`,
    [input.callSid, input.clientId, JSON.stringify(input.turns), input.callerNumber ?? null, input.now],
  );
}

/** Removes the live row and says when, if ever, the school took the call over. */
export async function endLiveCall(pool: pg.Pool, callSid: string): Promise<Date | null> {
  unregisterLiveControls(callSid);
  const result = await pool.query<{ taken_over_at: Date | null }>(
    "delete from live_calls where call_sid = $1 returning taken_over_at",
    [callSid],
  );
  return result.rows[0]?.taken_over_at ?? null;
}

type LiveRow = {
  call_sid: string;
  caller_number: string | null;
  started_at: Date;
  turns: unknown;
  take_state: string;
};

function staleBefore(now: Date): Date {
  return new Date(now.getTime() - LIVE_STALE_MINUTES * 60_000);
}

function turnsOf(row: LiveRow): TranscriptTurn[] {
  return Array.isArray(row.turns) ? (row.turns as TranscriptTurn[]) : [];
}

export async function listLiveCalls(pool: pg.Pool, clientId: string, now: Date) {
  const result = await pool.query<LiveRow>(
    `select call_sid, caller_number, started_at, turns, take_state
     from live_calls
     where client_id = $1 and updated_at > $2
     order by started_at desc`,
    [clientId, staleBefore(now)],
  );
  const availability = await takeAvailability(pool, clientId, now);
  return result.rows.map((row) => ({
    call_sid: row.call_sid,
    caller_number: row.caller_number,
    started_at: new Date(row.started_at).toISOString(),
    turn_count: turnsOf(row).length,
    ...takeFields(availability, row.take_state),
  }));
}

export async function getLiveCall(pool: pg.Pool, clientId: string, callSid: string, now: Date, since: number) {
  const result = await pool.query<LiveRow>(
    `select call_sid, caller_number, started_at, turns, take_state
     from live_calls
     where client_id = $1 and call_sid = $2 and updated_at > $3`,
    [clientId, callSid, staleBefore(now)],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const turns = turnsOf(row);
  const availability = await takeAvailability(pool, clientId, now);
  return {
    call_sid: row.call_sid,
    caller_number: row.caller_number,
    started_at: new Date(row.started_at).toISOString(),
    turn_count: turns.length,
    since,
    turns: turns.slice(Math.max(0, since)),
    ...takeFields(availability, row.take_state),
  };
}

type Availability = { allowed: boolean; reason?: string };

function takeFields(availability: Availability, takeState: string) {
  if (takeState === "in_progress") {
    return { can_take: false, take_state: takeState, take_unavailable_reason: "The call is being passed to you now." };
  }
  if (takeState === "done") {
    return { can_take: false, take_state: takeState, take_unavailable_reason: "This call has been passed to you." };
  }
  return {
    can_take: availability.allowed,
    take_state: takeState,
    ...(availability.allowed ? {} : { take_unavailable_reason: availability.reason }),
  };
}

async function takeAvailability(pool: pg.Pool, clientId: string, now: Date): Promise<Availability> {
  const loaded = await loadSchool(pool, clientId);
  if (!loaded) return { allowed: false, reason: "This school could not be found." };
  if (!loaded.takeoverEnabled) return { allowed: false, reason: "Take this call is switched off in Settings." };
  if (!loaded.transferNumber) return { allowed: false, reason: "Add a transfer number in Settings first." };
  const office = clientOfficeOpen(now, loaded.facts, receptionistConfig.bankHolidaysEnabled, loaded.availability);
  if (!office.open) {
    return {
      allowed: false,
      reason: office.bankHoliday
        ? "The office is closed for a bank holiday, so calls cannot be passed to you."
        : "The office is closed, so calls cannot be passed to you.",
    };
  }
  return { allowed: true };
}

async function loadSchool(pool: pg.Pool, clientId: string) {
  const result = await pool.query<{
    facts: unknown;
    transfer_number: string | null;
    availability_override: string;
    takeover_enabled: boolean;
  }>(`select facts, transfer_number, ${EFFECTIVE_AVAILABILITY_SQL} as availability_override, takeover_enabled from clients where id = $1`, [clientId]);
  const row = result.rows[0];
  if (!row) return undefined;
  const parsed = parseFacts(row.facts, {
    reservedNames: receptionistConfig.reservedAssistantNames,
    verifyOwnership: receptionistConfig.verifyTransferNumber,
  });
  if (!parsed.ok) return undefined;
  return {
    facts: parsed.facts,
    transferNumber: row.transfer_number,
    availability: row.availability_override,
    takeoverEnabled: row.takeover_enabled,
    client: { transfer_number: row.transfer_number, availability_override: row.availability_override },
  };
}

export type TakeResult = { status: number; body: Record<string, unknown> };

/**
 * Sends the live call to the school's own saved transfer number. The target never
 * comes from the app: it is read from the school's record, as the receptionist does.
 */
export async function takeLiveCall(
  pool: pg.Pool,
  input: {
    clientId: string;
    callSid: string;
    now: Date;
    fetchImpl?: typeof fetch;
    announceDelayMs?: number;
  },
): Promise<TakeResult> {
  const live = await getLiveCall(pool, input.clientId, input.callSid, input.now, 0);
  if (!live) return { status: 404, body: { error: "not found" } };
  if (live.take_state === "in_progress" || live.take_state === "done") {
    return { status: 409, body: { error: live.take_unavailable_reason, take_state: live.take_state } };
  }
  const availability = await takeAvailability(pool, input.clientId, input.now);
  if (!availability.allowed) return { status: 409, body: { error: availability.reason, take_state: live.take_state } };

  // Only one tap goes through. A second tap while the first is running finds no row to claim.
  const claimed = await pool.query(
    `update live_calls set take_state = 'in_progress'
     where call_sid = $1 and client_id = $2 and take_state in ('none', 'failed')`,
    [input.callSid, input.clientId],
  );
  if ((claimed.rowCount ?? 0) === 0) {
    return { status: 409, body: { error: "The call is being passed to you now.", take_state: "in_progress" } };
  }

  const fail = async (status: number, message: string): Promise<TakeResult> => {
    await pool.query("update live_calls set take_state = 'failed' where call_sid = $1 and client_id = $2", [
      input.callSid,
      input.clientId,
    ]);
    return { status, body: { error: message, take_state: "failed" } };
  };

  const controls = controlsByCall.get(input.callSid);
  if (!controls) {
    return fail(409, "This call cannot be reached from here. Please ring the caller back instead.");
  }
  const school = await loadSchool(pool, input.clientId);
  if (!school) return fail(404, "This school could not be found.");

  try {
    controls.say(
      "Tell the caller in one short sentence that you are connecting them to the school now. Do not ask anything else and do not call any tool.",
    );
  } catch {
    return fail(502, "The caller could not be told about the transfer, so it was not sent.");
  }
  await new Promise((resolve) => setTimeout(resolve, input.announceDelayMs ?? DEFAULT_ANNOUNCE_DELAY_MS));

  let outcome: Record<string, unknown>;
  try {
    outcome = await transferToSchool(
      input.callSid,
      { client: school.client, facts: school.facts },
      {},
      input.now,
      input.fetchImpl ?? fetch,
    );
  } catch (err) {
    console.error(`[call ${input.callSid}] app take-over failed`, err instanceof Error ? err.message : "error");
    outcome = { ok: false, transferred: false };
  }

  if (outcome.transferred === true) {
    await pool.query(
      "update live_calls set take_state = 'done', taken_over_at = $3 where call_sid = $1 and client_id = $2",
      [input.callSid, input.clientId, input.now],
    );
    await pool.query(
      `insert into audit_log (actor, action, client_id, meta) values ($1, 'takeover', $2, $3::jsonb)`,
      [`app:${input.clientId}`, input.clientId, JSON.stringify({ call_sid: input.callSid, at: input.now.toISOString() })],
    );
    return { status: 200, body: { ok: true, take_state: "done" } };
  }

  try {
    controls.say(
      typeof outcome.message_for_caller === "string"
        ? outcome.message_for_caller
        : "The transfer did not go through. Apologise, stay on the line, and offer to take a message or book a callback.",
    );
  } catch {
    // The call is gone. The school is told below either way.
  }
  return fail(502, "The call could not be passed to you. The receptionist is still with the caller.");
}
