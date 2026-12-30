/**
 * The calendar during one call: two tools, the words that go with them, and the provisional entry.
 * Every provider request has a short deadline and no retry. Nothing here may delay or fail a call.
 */

import type pg from "pg";
import { isBankHoliday } from "../../bank-holidays.js";
import { resolveToolPhone } from "../../caller-number.js";
import { receptionistConfig } from "../config.js";
import type { ClientFacts } from "../clients/facts.js";
import { isOutOfArea } from "../calls/coverage.js";
import { isShortNoticeTest } from "../calls/short-notice.js";
import { isUrgent } from "../calls/urgency.js";
import { accessToken, calendarAllowed, loadConnection, noteError, providerFor, type Connection } from "./connections.js";
import { freeSlots, spokenTime, writtenRange, type Slot } from "./slots.js";
import { errorCode, type CalendarProvider } from "./types.js";

export type CalendarCall = {
  connection: Connection;
  provider: CalendarProvider;
  encryptionKey: Buffer;
};

/** The calendar for this call, or undefined. A problem here means the call carries on without one. */
export async function calendarForCall(
  pool: pg.Pool,
  clientId: string,
  input: { encryptionKey: Buffer; fetchImpl?: typeof fetch },
): Promise<CalendarCall | undefined> {
  if (!receptionistConfig.calendarEnabled) return undefined;
  try {
    if (!(await calendarAllowed(pool, clientId))) return undefined;
    const connection = await loadConnection(pool, clientId);
    if (!connection || connection.status !== "connected" || !connection.offer_times) return undefined;
    const provider = providerFor(connection.provider, input.fetchImpl);
    return provider && { connection, provider, encryptionKey: input.encryptionKey };
  } catch (err) {
    console.error("[calendar] not used for this call", errorCode(err));
    return undefined;
  }
}

export function calendarInstructions(holds: boolean): string {
  return [
    "## Calendar",
    "This school has connected its calendar. If a caller asks when the instructor is free, or wants lessons or a callback, you may use check_availability and offer two or three of the times it returns. Only offer times that check_availability returns. Always say that the instructor will confirm the time. " +
      (holds
        ? "If the caller chooses one, use hold_provisional_slot before you save the enquiry or callback, then say the time has been noted for the instructor to confirm. "
        : "If the caller chooses one, put it in the preferred days of the enquiry or callback, and say the instructor will confirm it. ") +
      "If a calendar tool fails or returns nothing, carry on as usual: take the enquiry or callback request and say the school will be in touch. Never say a lesson is booked. Do not offer times to a caller you have been told to decline, or to a current pupil with an urgent problem today.",
  ].join("\n");
}

const CARRY_ON = "Do not offer a time. Carry on as usual: take the enquiry or callback request and say the school will be in touch.";

export function calendarTools(holds: boolean) {
  const check = {
    type: "function" as const,
    name: "check_availability",
    description: "Free times in the instructor's calendar. Offer only the times this returns.",
    parameters: {
      type: "object",
      properties: {
        preferred_days: { type: "string", description: "Days or times that suit the caller, such as Tuesday or weekday evenings" },
        day: { type: "string", description: "One date they asked for, as YYYY-MM-DD" },
        out_of_area: { type: "boolean", description: "True when their postcode is outside the covered postcodes" },
        short_notice_test: { type: "boolean", description: "True when their test is inside the short-notice window" },
        urgency: { type: "string", enum: ["normal", "urgent_today"] },
      },
      required: [],
    },
  };
  const hold = {
    type: "function" as const,
    name: "hold_provisional_slot",
    description: "Note one offered time in the school's calendar, for the instructor to confirm. It is not a booking.",
    parameters: {
      type: "object",
      properties: {
        start: { type: "string", description: "The start value of one time returned by check_availability" },
        kind: { type: "string", enum: ["lesson_enquiry", "callback"] },
        name: { type: "string", description: "Caller's name" },
        phone: { type: "string", description: "Best phone number" },
      },
      required: ["start", "kind", "name", "phone"],
    },
  };
  return holds ? [check, hold] : [check];
}

export type HeldTime = { note: string };

/** One call's calendar state. */
export function calendarSession(
  calendar: CalendarCall,
  input: {
    pool: pg.Pool;
    facts: ClientFacts;
    retentionDays: number;
    callRowId: (callerNumber?: string) => Promise<string>;
  },
) {
  const { connection, provider } = calendar;
  const offered = new Map<string, Slot>();
  let preferredDays = "";
  let declined = false;
  let entry: { eventId: string | null; rowId: string } | undefined;
  let held: HeldTime | undefined;

  const deadline = () => AbortSignal.timeout(receptionistConfig.calendarLookupTimeoutMs);
  const token = (now: Date, signal: AbortSignal) =>
    accessToken(input.pool, connection, { provider, encryptionKey: calendar.encryptionKey, now, signal });
  /** The deadline covers the whole answer, database included. */
  const within = <T>(signal: AbortSignal, work: Promise<T>): Promise<T> =>
    Promise.race([work, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
  const failed = (err: unknown) => {
    const code = errorCode(err);
    console.error("[calendar] call request failed", code);
    void noteError(input.pool, connection.client_id, code).catch(() => undefined);
    return { ok: false, message_for_caller: CARRY_ON };
  };
  const slotsFor = async (now: Date, preferred: string, signal: AbortSignal, limit: number) => {
    const busy = await provider.busyPeriods(
      await token(now, signal),
      connection.calendar_id,
      now,
      new Date(now.getTime() + (connection.days_ahead + 1) * 86_400_000),
      signal,
    );
    return {
      busy,
      slots: freeSlots({
        now,
        openingHours: input.facts.opening_hours,
        busy,
        lessonMinutes: connection.lesson_minutes,
        gapMinutes: connection.gap_minutes,
        daysAhead: connection.days_ahead,
        noticeHours: connection.minimum_notice_hours,
        isHoliday: receptionistConfig.bankHolidaysEnabled ? (date) => isBankHoliday(date, "england-and-wales") : undefined,
        preferred,
        limit,
      }),
    };
  };

  return {
    /** Told about each lead saved, so a caller the school declines is offered nothing afterwards. */
    noteCaller(value: { declined: boolean; urgent: boolean }) {
      declined ||= value.declined || value.urgent;
    },
    /** The line for the school's email and push, when something was held or could not be. */
    held: (): HeldTime | undefined => held,
    async linkLead(callRowId: string, leadId: string): Promise<void> {
      await input.pool.query("update calendar_entries set lead_id = $2 where call_id = $1 and lead_id is null", [callRowId, leadId]);
    },
    async checkAvailability(args: Record<string, unknown>, now: Date): Promise<Record<string, unknown>> {
      const outside = isOutOfArea(args, input.facts) === true && input.facts.out_of_area_policy === "polite_decline";
      const tooSoon = isShortNoticeTest(args, input.facts, now) && input.facts.short_notice_test_policy === "decline";
      if (declined || outside || tooSoon || isUrgent(args)) {
        return { ok: false, message_for_caller: CARRY_ON };
      }
      preferredDays = [args.day, args.preferred_days].filter((value): value is string => typeof value === "string").join(" ").slice(0, 200);
      try {
        const signal = deadline();
        const { slots } = await within(signal, slotsFor(now, preferredDays, signal, 3));
        offered.clear();
        for (const slot of slots) offered.set(slot.start.toISOString(), slot);
        if (!slots.length) return { ok: false, message_for_caller: CARRY_ON };
        return {
          ok: true,
          slots: slots.map((slot) => ({ start: slot.start.toISOString(), say: spokenTime(slot.start) })),
          message_for_caller: "Offer these times and say the instructor will confirm. Nothing is booked.",
        };
      } catch (err) {
        return failed(err);
      }
    },
    async hold(args: Record<string, unknown>, callerNumber: string | undefined, now: Date): Promise<Record<string, unknown>> {
      const slot = offered.get(typeof args.start === "string" ? args.start : "");
      if (!slot || declined || !connection.add_provisional_entries) return { ok: false, message_for_caller: CARRY_ON };
      const kind = args.kind === "callback" ? "callback" : "lesson_enquiry";
      const name = (typeof args.name === "string" ? args.name : "").trim().slice(0, 100) || "Caller";
      const phone = resolveToolPhone(typeof args.phone === "string" ? args.phone : undefined, callerNumber);
      const label = kind === "callback" ? "callback" : "lesson enquiry";
      try {
        const signal = deadline();
        const callRowId = await input.callRowId(callerNumber);
        const eventId = await within(
          signal,
          (async () => {
            const { busy } = await slotsFor(now, preferredDays, signal, 1);
            const gap = connection.gap_minutes * 60_000;
            if (busy.some((period) => +period.start < +slot.end + gap && +period.end > +slot.start - gap)) return undefined;
            return provider.createProvisionalEntry(
              await token(now, signal),
              connection.calendar_id,
              {
                title: `PROVISIONAL: ${kind === "callback" ? "Call back" : "Lesson enquiry"} \u2013 ${name}`,
                description: [
                  `Callback number: ${phone || "not given"}`,
                  ...(preferredDays ? [`Preferred days: ${preferredDays}`] : []),
                  "Added by AI Call Assist. Please confirm with the caller.",
                ].join("\n"),
                start: slot.start,
                end: slot.end,
              },
              signal,
            );
          })(),
        );
        if (!eventId) {
          return { ok: false, message_for_caller: "That time has just been taken. Check availability again, or take the enquiry as usual." };
        }
        const previous = entry;
        const row = await input.pool.query<{ id: string }>(
          `insert into calendar_entries (client_id, call_id, provider, provider_event_id, kind, starts_at, ends_at, caller_phone, status, purge_after)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 'provisional', $9) returning id`,
          [connection.client_id, callRowId, provider.provider, eventId, kind, slot.start, slot.end, phone ?? null, new Date(now.getTime() + input.retentionDays * 86_400_000)],
        );
        entry = { eventId, rowId: row.rows[0]!.id };
        held = {
          note: `provisional ${label} added to your AI Call Assist calendar for ${writtenRange(slot)}. Please confirm with the caller.`,
        };
        // The caller changed their mind: the earlier time is taken off again, behind the call.
        if (previous?.eventId) {
          void (async () => {
            const cleanup = deadline();
            await provider.deleteEntry(await token(now, cleanup), connection.calendar_id, previous.eventId!, cleanup);
            await input.pool.query("delete from calendar_entries where id = $1", [previous.rowId]);
          })().catch((err: unknown) => console.error("[calendar] earlier entry not removed", errorCode(err)));
        }
        return { ok: true, time: spokenTime(slot.start), message_for_caller: "Say the time has been noted for the instructor to confirm. It is not booked." };
      } catch (err) {
        held = { note: "the provisional entry could not be added." };
        return failed(err);
      }
    },
  };
}
