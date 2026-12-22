/**
 * The availability setting a school has right now. A setting with an end time that has passed
 * counts as answering, so nothing has to run to switch it back and a restart cannot leave a
 * school stuck away. Used wherever the setting is read, so every place agrees.
 */
export const EFFECTIVE_AVAILABILITY_SQL = `case
  when availability_until is not null and availability_until <= now() then 'answering'
  else availability_override end`;

/** The end time, only while it still applies. */
export const EFFECTIVE_AVAILABILITY_UNTIL_SQL = `case
  when availability_until is not null and availability_until > now() and availability_override <> 'answering'
  then availability_until else null end`;

/** The longest a school can be away for in one go. */
export const MAX_AWAY_DAYS = 60;

export function checkAwayUntil(value: unknown, now: Date): { ok: true; at: Date } | { ok: false; error: string } {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return { ok: false, error: "Choose a date and time." };
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return { ok: false, error: "Choose a date and time." };
  if (at.getTime() <= now.getTime()) return { ok: false, error: "Choose a time in the future." };
  if (at.getTime() > now.getTime() + MAX_AWAY_DAYS * 24 * 60 * 60 * 1000) {
    return { ok: false, error: `Choose a time within the next ${MAX_AWAY_DAYS} days.` };
  }
  return { ok: true, at };
}
