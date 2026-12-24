/**
 * Optional pupil qualification captured on an enquiry. Every field is optional.
 * Anything that does not validate is dropped, never an error, so a tool call
 * is never refused because the model sent an odd value.
 */

export const TRANSMISSIONS = ["manual", "automatic", "either"] as const;
export const LICENCE_ANSWERS = ["yes", "no", "unsure"] as const;
export const EXPERIENCE_LEVELS = ["beginner", "some_lessons", "nearly_ready", "refresher", "full_licence"] as const;

export type Qualification = {
  transmission: string | null;
  postcode: string | null;
  provisional_licence: string | null;
  experience: string | null;
  test_date: string | null;
  preferred_days: string | null;
};

const KEYS = ["transmission", "postcode", "provisional_licence", "experience", "test_date", "preferred_days"] as const;

const LABELS: Record<(typeof KEYS)[number], string> = {
  transmission: "Gearbox",
  postcode: "Postcode",
  provisional_licence: "Provisional licence",
  experience: "Experience",
  test_date: "Test date",
  preferred_days: "Preferred days",
};

const EXPERIENCE_TEXT: Record<string, string> = {
  beginner: "Complete beginner",
  some_lessons: "Has had some lessons",
  nearly_ready: "Nearly test ready",
  refresher: "Refresher",
  full_licence: "Already has a full licence",
};

const POSTCODE = /^[A-Z]{1,2}[0-9][A-Z0-9]?( ?[0-9][A-Z]{2})?$/;

function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}

function oneOf(value: unknown, allowed: readonly string[]): string | undefined {
  const text = clean(value, 40)?.toLowerCase();
  return text && allowed.includes(text) ? text : undefined;
}

function postcode(value: unknown): string | undefined {
  const text = clean(value, 12)?.toUpperCase();
  if (!text || !POSTCODE.test(text)) return undefined;
  // A full postcode is stored with its usual space, an outward area as given.
  return text.length > 4 && !text.includes(" ") ? `${text.slice(0, -3)} ${text.slice(-3)}` : text;
}

/** Whitelist and validate. Only fields that pass are returned. */
export function qualificationFields(source: Record<string, unknown>): Partial<Record<(typeof KEYS)[number], string>> {
  const out: Partial<Record<(typeof KEYS)[number], string>> = {};
  const transmission = oneOf(source.transmission, TRANSMISSIONS);
  const licence = oneOf(source.provisional_licence, LICENCE_ANSWERS);
  const experience = oneOf(source.experience, EXPERIENCE_LEVELS);
  const code = postcode(source.postcode);
  const testDate = clean(source.test_date, 40);
  const days = clean(source.preferred_days, 120);
  if (transmission) out.transmission = transmission;
  if (code) out.postcode = code;
  if (licence) out.provisional_licence = licence;
  if (experience) out.experience = experience;
  if (testDate) out.test_date = testDate;
  if (days) out.preferred_days = days;
  return out;
}

/** The API shape: all six keys, or null when nothing was captured (including old rows). */
export function qualificationFromDetails(details: unknown): Qualification | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const fields = qualificationFields(details as Record<string, unknown>);
  if (Object.keys(fields).length === 0) return null;
  return {
    transmission: fields.transmission ?? null,
    postcode: fields.postcode ?? null,
    provisional_licence: fields.provisional_licence ?? null,
    experience: fields.experience ?? null,
    test_date: fields.test_date ?? null,
    preferred_days: fields.preferred_days ?? null,
  };
}

/** Label and readable value pairs, blank fields omitted. Values are plain text, not HTML. */
export function qualificationLines(details: unknown): Array<[string, string]> {
  const q = qualificationFromDetails(details);
  if (!q) return [];
  const lines: Array<[string, string]> = [];
  for (const key of KEYS) {
    const value = q[key];
    if (!value) continue;
    const text =
      key === "experience"
        ? (EXPERIENCE_TEXT[value] ?? value)
        : key === "transmission" || key === "provisional_licence"
          ? value.charAt(0).toUpperCase() + value.slice(1)
          : value;
    lines.push([LABELS[key], text]);
  }
  return lines;
}

/** The same details in the shape the DualControl enquiry uses. */
export function qualificationForDualControl(details: unknown) {
  const q = qualificationFromDetails(details);
  const extras = qualificationLines(details)
    .filter(([label]) => label === "Provisional licence" || label === "Experience" || label === "Test date")
    .map(([label, value]) => `${label}: ${value}`);
  return {
    pickup_postcode: q?.postcode ?? undefined,
    lesson_type: q?.transmission ?? undefined,
    lesson_availability: q?.preferred_days ?? undefined,
    notes: extras.join(". ") || undefined,
  };
}
