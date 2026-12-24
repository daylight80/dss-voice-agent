/** Whether a caller's postcode is in the area the school covers. */

export const OUT_OF_AREA_POLICIES = ["take_details", "polite_decline"] as const;
export type OutOfAreaPolicy = (typeof OUT_OF_AREA_POLICIES)[number];
export const MAX_COVERED_POSTCODES = 50;

const OUTWARD = /^[A-Z]{1,2}[0-9][A-Z0-9]?$/;
const FULL = /^[A-Z]{1,2}[0-9][A-Z0-9]?[0-9][A-Z]{2}$/;

export function isOutOfAreaPolicy(value: unknown): value is OutOfAreaPolicy {
  return (OUT_OF_AREA_POLICIES as readonly unknown[]).includes(value);
}

/** "sm1 4dp" and "SM1" both give SM1. Anything else gives nothing. */
export function outwardCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.toUpperCase().replace(/\s+/g, "");
  if (FULL.test(text)) return text.slice(0, -3);
  return OUTWARD.test(text) ? text : undefined;
}

/** Uppercase outward codes without repeats. Undefined when any entry is not a postcode. */
export function coveredPostcodeList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const codes = new Set<string>();
  for (const item of value) {
    const code = outwardCode(item);
    if (!code) return undefined;
    codes.add(code);
  }
  return codes.size <= MAX_COVERED_POSTCODES ? [...codes] : undefined;
}

/**
 * Undefined when the school has no list. A readable postcode decides it, matched on the whole
 * outward code so SM1 never matches SM10. Otherwise the receptionist's own answer is used.
 */
export function isOutOfArea(args: Record<string, unknown>, facts: { covered_postcodes?: string[] }): boolean | undefined {
  const covered = facts.covered_postcodes;
  if (!covered?.length) return undefined;
  const code = outwardCode(args.postcode);
  return code ? !covered.includes(code) : args.out_of_area === true;
}
