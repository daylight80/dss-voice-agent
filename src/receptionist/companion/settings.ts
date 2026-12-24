import type pg from "pg";
import { assistantNameError, cleanText, parseFacts, WEEKDAYS, type ClientFacts, type DayHours } from "../clients/facts.js";
import { checkAwayUntil, EFFECTIVE_AVAILABILITY_SQL } from "../clients/availability.js";
import { ownNumbers } from "../clients/repo.js";
import { checkTransferNumber, transferRejectionMessage } from "../clients/transfer-number.js";
import { receptionistConfig } from "../config.js";
import { assertSpendingLimitPence, SpendingLimitError } from "../plans.js";
import {
  DEFAULT_SHORT_NOTICE_WEEKS,
  isShortNoticePolicy,
  isShortNoticeWeeks,
} from "../calls/short-notice.js";
import { coveredPostcodeList, isOutOfAreaPolicy } from "../calls/coverage.js";
import { encryptSecret } from "../db/crypto.js";
import { formKeyFrom } from "../leads/handoff.js";
import { SERVICE_KEYS } from "./scan.js";
import { isAvailabilityOverride, isVoiceId } from "./voices.js";

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export type SettingsPatch = {
  voice_id?: unknown;
  receptionist_name?: unknown;
  availability_override?: unknown;
  availability_until?: unknown;
  opening_hours?: unknown;
  transfer_number?: unknown;
  overage_spend_limit_gbp?: unknown;
  push_notifications_enabled?: unknown;
  email_notifications_enabled?: unknown;
  live_view_enabled?: unknown;
  takeover_enabled?: unknown;
  callback_nudges_enabled?: unknown;
  weekly_summary_enabled?: unknown;
  areas?: unknown;
  prices?: unknown;
  services?: unknown;
  short_notice_test_weeks?: unknown;
  short_notice_test_policy?: unknown;
  covered_postcodes?: unknown;
  out_of_area_policy?: unknown;
  /** A DualControl enquiry form link or key. An empty string disconnects. Never returned by the API. */
  dualcontrol_form_key?: unknown;
};

export async function applyCompanionSettings(
  pool: pg.Pool,
  clientId: string,
  patch: SettingsPatch,
  now: Date = new Date(),
  encryptionKey?: Buffer,
): Promise<{ ok: true } | { ok: false; errors: Record<string, string> }> {
  const errors: Record<string, string> = {};
  const current = await pool.query<{
    assistant_name: string | null;
    transfer_number: string | null;
    facts: unknown;
    voice_id: string;
    availability_override: string;
  }>(
    `select assistant_name, transfer_number, facts, voice_id, ${EFFECTIVE_AVAILABILITY_SQL} as availability_override
     from clients where id = $1`,
    [clientId],
  );
  const row = current.rows[0];
  if (!row) return { ok: false, errors: { form: "This school could not be found." } };

  const parsed = parseFacts(row.facts);
  const facts: Record<string, unknown> =
    row.facts && typeof row.facts === "object" && !Array.isArray(row.facts)
      ? { ...(row.facts as Record<string, unknown>) }
      : {};

  let voiceId: string | undefined;
  if (patch.voice_id !== undefined) {
    const value = typeof patch.voice_id === "string" ? patch.voice_id.trim().toLowerCase() : "";
    if (!isVoiceId(value)) errors.voice_id = "Choose eve, sal, rex, leo, ara or aurora.";
    else voiceId = value;
  }

  let receptionist: string | undefined;
  if (patch.receptionist_name !== undefined) {
    receptionist = cleanText(patch.receptionist_name, 20);
    const nameError = assistantNameError(receptionist, receptionistConfig.reservedAssistantNames);
    if (nameError) errors.receptionist_name = nameError;
  }

  let availability: string | undefined;
  if (patch.availability_override !== undefined) {
    const value = typeof patch.availability_override === "string" ? patch.availability_override.trim() : "";
    if (!isAvailabilityOverride(value)) {
      errors.availability_override = "Choose answering, on_lesson or out_of_hours.";
    } else availability = value;
  }

  // An end time goes with the setting it belongs to. A new setting without one clears any old end time,
  // and Answering never has one.
  let untilTouched = false;
  let until: Date | null = null;
  const resultingAvailability = availability ?? row.availability_override;
  if (patch.availability_override !== undefined || patch.availability_until !== undefined) {
    if (patch.availability_until !== undefined && patch.availability_until !== null && resultingAvailability !== "answering") {
      const checked = checkAwayUntil(patch.availability_until, now);
      if (!checked.ok) errors.availability_until = checked.error;
      else until = checked.at;
    } else if (
      patch.availability_until !== undefined &&
      patch.availability_until !== null &&
      patch.availability_override === undefined
    ) {
      errors.availability_until = "Choose On a lesson or Out of hours first.";
    }
    untilTouched = !errors.availability_until;
  }

  let hours: ClientFacts["opening_hours"] | undefined;
  if (patch.opening_hours !== undefined) {
    const checked = parseOpeningHours(patch.opening_hours);
    if (!checked.ok) errors.opening_hours = checked.error;
    else hours = checked.hours;
  }

  let transfer: string | null | undefined;
  if (patch.transfer_number !== undefined) {
    if (patch.transfer_number === null || patch.transfer_number === "") transfer = null;
    else if (typeof patch.transfer_number !== "string") errors.transfer_number = "Enter a UK phone number.";
    else {
      const checked = checkTransferNumber(patch.transfer_number, {
        ownNumbers: await ownNumbers(pool, clientId),
        verifyOwnership: receptionistConfig.verifyTransferNumber,
      });
      if (!checked.ok) errors.transfer_number = transferRejectionMessage(checked.reason);
      else transfer = checked.e164;
    }
  }

  let spending: number | null | undefined;
  if (patch.overage_spend_limit_gbp !== undefined) {
    if (patch.overage_spend_limit_gbp === null) spending = null;
    else if (typeof patch.overage_spend_limit_gbp !== "number" || !Number.isInteger(patch.overage_spend_limit_gbp)) {
      errors.overage_spend_limit_gbp = "Enter a whole number of pounds from £0 to £100.";
    } else {
      try {
        spending = assertSpendingLimitPence(patch.overage_spend_limit_gbp * 100);
      } catch (err) {
        errors.overage_spend_limit_gbp =
          err instanceof SpendingLimitError ? err.message : "Enter a whole number of pounds from £0 to £100.";
      }
    }
  }

  let push: boolean | undefined;
  if (patch.push_notifications_enabled !== undefined) {
    if (typeof patch.push_notifications_enabled !== "boolean") {
      errors.push_notifications_enabled = "Use true or false.";
    } else push = patch.push_notifications_enabled;
  }

  let email: boolean | undefined;
  if (patch.email_notifications_enabled !== undefined) {
    if (typeof patch.email_notifications_enabled !== "boolean") {
      errors.email_notifications_enabled = "Use true or false.";
    } else email = patch.email_notifications_enabled;
  }

  let liveView: boolean | undefined;
  if (patch.live_view_enabled !== undefined) {
    if (typeof patch.live_view_enabled !== "boolean") errors.live_view_enabled = "Use true or false.";
    else liveView = patch.live_view_enabled;
  }

  let takeover: boolean | undefined;
  if (patch.takeover_enabled !== undefined) {
    if (typeof patch.takeover_enabled !== "boolean") errors.takeover_enabled = "Use true or false.";
    else takeover = patch.takeover_enabled;
  }

  let nudges: boolean | undefined;
  if (patch.callback_nudges_enabled !== undefined) {
    if (typeof patch.callback_nudges_enabled !== "boolean") errors.callback_nudges_enabled = "Use true or false.";
    else nudges = patch.callback_nudges_enabled;
  }

  let weekly: boolean | undefined;
  if (patch.weekly_summary_enabled !== undefined) {
    if (typeof patch.weekly_summary_enabled !== "boolean") errors.weekly_summary_enabled = "Use true or false.";
    else weekly = patch.weekly_summary_enabled;
  }

  let areas: string[] | undefined;
  if (patch.areas !== undefined) {
    const checked = checkAreas(patch.areas);
    if (!checked.ok) errors.areas = checked.error;
    else areas = checked.areas;
  }

  let prices: ClientFacts["prices"] | undefined;
  if (patch.prices !== undefined) {
    const checked = checkPrices(patch.prices);
    if (!checked.ok) errors.prices = checked.error;
    else prices = checked.prices;
  }

  let lessons: Record<string, unknown> | undefined;
  if (patch.services !== undefined) {
    const value = patch.services;
    if (!value || typeof value !== "object" || Array.isArray(value)) errors.services = "Choose your services.";
    else {
      const current = (facts.lesson_types ?? {}) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...current };
      for (const [key, on] of Object.entries(value)) {
        if (!(SERVICE_KEYS as readonly string[]).includes(key) || typeof on !== "boolean") {
          errors.services = "Choose from the listed services.";
        } else next[key] = on;
      }
      if (!errors.services && !SERVICE_KEYS.some((key) => next[key] === true) && !next.other) {
        errors.services = "Keep at least one service switched on.";
      }
      lessons = next;
    }
  }

  const weeksPatch = patch.short_notice_test_weeks;
  if (weeksPatch !== undefined && weeksPatch !== null && !isShortNoticeWeeks(weeksPatch)) {
    errors.short_notice_test_weeks = "Choose a whole number of weeks from 1 to 12.";
  }
  const policyPatch = patch.short_notice_test_policy;
  if (policyPatch !== undefined && !isShortNoticePolicy(policyPatch)) {
    errors.short_notice_test_policy = "Choose allow, assessment_required or decline.";
  }

  let covered: string[] | undefined;
  if (patch.covered_postcodes !== undefined) {
    covered = coveredPostcodeList(patch.covered_postcodes);
    if (!covered) errors.covered_postcodes = "Enter up to 50 postcode districts, such as SM1 or CR0.";
  }
  const areaPolicy = patch.out_of_area_policy;
  if (areaPolicy !== undefined && !isOutOfAreaPolicy(areaPolicy)) {
    errors.out_of_area_policy = "Choose take_details or polite_decline.";
  }

  // Undefined leaves the link alone, null removes it.
  let formKeyCipher: string | null | undefined;
  if (patch.dualcontrol_form_key !== undefined) {
    const raw = patch.dualcontrol_form_key;
    if (raw === null || (typeof raw === "string" && !raw.trim())) formKeyCipher = null;
    else {
      const key = typeof raw === "string" ? formKeyFrom(raw) : undefined;
      if (!key) errors.dualcontrol_form_key = "Paste your DualControl enquiry form link or key.";
      else if (!encryptionKey) errors.dualcontrol_form_key = "DualControl cannot be connected just now.";
      else formKeyCipher = encryptSecret(key, encryptionKey);
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };

  if (formKeyCipher !== undefined) facts.uses_dualcontrol = formKeyCipher !== null;
  if (covered) facts.covered_postcodes = covered;
  if (areaPolicy !== undefined) facts.out_of_area_policy = areaPolicy;

  if (weeksPatch !== undefined) facts.short_notice_test_weeks = weeksPatch;
  if (policyPatch !== undefined) {
    facts.short_notice_test_policy = policyPatch;
    if (policyPatch !== "allow" && weeksPatch === undefined && !isShortNoticeWeeks(facts.short_notice_test_weeks)) {
      facts.short_notice_test_weeks = DEFAULT_SHORT_NOTICE_WEEKS;
    }
  }

  if (lessons) facts.lesson_types = lessons;
  if (areas) facts.areas = areas;
  if (prices) facts.prices = prices;
  if (receptionist) {
    facts.assistant_name = receptionist;
  }
  if (hours) facts.opening_hours = hours;
  if (transfer !== undefined) facts.transfer_number = transfer ?? undefined;

  await pool.query(
    `update clients set
       voice_id = coalesce($2, voice_id),
       voice = coalesce($2, voice),
       assistant_name = coalesce($3, assistant_name),
       availability_override = coalesce($4, availability_override),
       transfer_number = case when $5::boolean then $6 else transfer_number end,
       spending_limit_pence = case when $7::boolean then $8 else spending_limit_pence end,
       push_notifications_enabled = coalesce($9, push_notifications_enabled),
       email_notifications_enabled = coalesce($10, email_notifications_enabled),
       live_view_enabled = coalesce($12, live_view_enabled),
       takeover_enabled = coalesce($13, takeover_enabled),
       availability_until = case when $15::boolean then $16::timestamptz else availability_until end,
       callback_nudges_enabled_at = case
         when $14::boolean is null then callback_nudges_enabled_at
         when $14::boolean then coalesce(callback_nudges_enabled_at, now())
         else null end,
       weekly_summary_enabled_at = case
         when $17::boolean is null then weekly_summary_enabled_at
         when $17::boolean then coalesce(weekly_summary_enabled_at, now())
         else null end,
       facts = $11::jsonb,
       dualcontrol_form_key_enc = case when $18::boolean then $19 else dualcontrol_form_key_enc end,
       dualcontrol_linked = case when $18::boolean then $19 is not null else dualcontrol_linked end,
       updated_at = now()
     where id = $1`,
    [
      clientId,
      voiceId ?? null,
      receptionist ?? null,
      availability ?? null,
      transfer !== undefined,
      transfer ?? null,
      spending !== undefined,
      spending ?? null,
      push ?? null,
      email ?? null,
      JSON.stringify(parsed.ok ? { ...parsed.facts, ...facts } : facts),
      liveView ?? null,
      takeover ?? null,
      nudges ?? null,
      untilTouched,
      until,
      weekly ?? null,
      formKeyCipher !== undefined,
      formKeyCipher ?? null,
    ],
  );
  return { ok: true };
}

function checkAreas(value: unknown): { ok: true; areas: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "Areas must be a list." };
  const areas: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return { ok: false, error: "Each area must be text." };
    const area = cleanText(item, 61);
    if (!area) continue;
    if (area.length > 60) return { ok: false, error: "Each area can be at most 60 characters." };
    if (!areas.some((existing) => existing.toLowerCase() === area.toLowerCase())) areas.push(area);
  }
  if (areas.length < 1) return { ok: false, error: "Enter at least one area." };
  if (areas.length > 20) return { ok: false, error: "Enter at most 20 areas." };
  return { ok: true, areas };
}

function checkPrices(value: unknown): { ok: true; prices: ClientFacts["prices"] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "Prices must be a list." };
  if (value.length > 30) return { ok: false, error: "Enter at most 30 prices." };
  const prices: ClientFacts["prices"] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Each price needs a label and an amount in pence." };
    }
    const record = item as Record<string, unknown>;
    const label = cleanText(record.label, 81);
    const amount = record.amount_pence;
    if (!label) return { ok: false, error: "Each price needs a label." };
    if (label.length > 80) return { ok: false, error: "Each price label can be at most 80 characters." };
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 0) {
      return { ok: false, error: "Each price needs a whole number of pence, not below zero." };
    }
    if (amount > 1_000_000) return { ok: false, error: "A price cannot be more than £10,000." };
    prices.push({ label, amount_pence: amount });
  }
  return { ok: true, prices };
}

function parseOpeningHours(
  value: unknown,
): { ok: true; hours: ClientFacts["opening_hours"] } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "Enter opening hours for each day." };
  }
  const source = value as Record<string, unknown>;
  const hours = {} as ClientFacts["opening_hours"];
  for (const day of WEEKDAYS) {
    const entry = source[day];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: "Enter opening hours for each day." };
    }
    const record = entry as Record<string, unknown>;
    if (record.closed === true) {
      hours[day] = { closed: true };
      continue;
    }
    if (record.closed !== false || typeof record.open !== "string" || typeof record.close !== "string") {
      return { ok: false, error: "Enter opening hours for each day." };
    }
    if (!TIME.test(record.open) || !TIME.test(record.close) || record.open >= record.close) {
      return { ok: false, error: "Opening hours must use 24-hour times, and close after open." };
    }
    hours[day] = { closed: false, open: record.open, close: record.close } satisfies DayHours;
  }
  return { ok: true, hours };
}
