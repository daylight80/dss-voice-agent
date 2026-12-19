/**
 * Plan prices, allowances and overage rates. All money is integer pence.
 * Display copy is built here so a page cannot add VAT or a set-up fee on its own.
 * No VAT is added while Driving School Solutions is not VAT-registered.
 * There is no set-up fee.
 */

export const PLAN_KEYS = ["entry", "plan200", "plan300"] as const;
export type PlanKey = (typeof PLAN_KEYS)[number];

export type Plan = {
  key: PlanKey;
  label: string;
  pricePence: number;
  allowanceMinutes: number;
  /** Pence charged for each overage minute. */
  overagePence: number;
};

export const PLANS: Record<PlanKey, Plan> = {
  entry: { key: "entry", label: "Entry", pricePence: 2999, allowanceMinutes: 100, overagePence: 30 },
  plan200: { key: "plan200", label: "200 Minutes", pricePence: 4499, allowanceMinutes: 200, overagePence: 25 },
  plan300: { key: "plan300", label: "300 Minutes", pricePence: 5999, allowanceMinutes: 300, overagePence: 20 },
};

const TOPUP_MINUTES = [50, 100] as const;
export type TopupMinutes = (typeof TOPUP_MINUTES)[number];

/** Decided 14 December 2026. Pence, by plan, for a 50-minute pack and a 100-minute pack. */
export const DEFAULT_TOPUP_PRICES: Record<PlanKey, Record<TopupMinutes, number>> = {
  entry: { 50: 1500, 100: 3000 },
  plan200: { 50: 1250, 100: 2500 },
  plan300: { 50: 1000, 100: 2000 },
};

export function isPlanKey(value: string): value is PlanKey {
  return (PLAN_KEYS as readonly string[]).includes(value);
}

export function planByKey(key: string): Plan | undefined {
  return isPlanKey(key) ? PLANS[key] : undefined;
}

/** "£29.99 a month". No VAT wording and no set-up fee. */
export function formatMonthlyPrice(pricePence: number): string {
  return `${formatPence(pricePence)} a month`;
}

export function formatPence(pence: number): string {
  const negative = pence < 0;
  const abs = Math.abs(Math.trunc(pence));
  const pounds = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}£${pounds}.${rest}`;
}

export function topupPricePence(plan: PlanKey, minutes: TopupMinutes, raw = process.env.TOPUP_PRICES_JSON): number {
  const table = raw?.trim() ? parseTopupPrices(raw) : DEFAULT_TOPUP_PRICES;
  return table[plan][minutes];
}

export function overagePence(plan: PlanKey, raw = process.env.OVERAGE_RATES_PENCE_JSON): number {
  if (!raw?.trim()) return PLANS[plan].overagePence;
  const parsed = parseOverage(raw);
  return parsed[plan];
}

export function parseTopupPrices(raw: string): Record<PlanKey, Record<TopupMinutes, number>> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("TOPUP_PRICES_JSON is not valid JSON");
  }
  if (!value || typeof value !== "object") {
    throw new Error("TOPUP_PRICES_JSON is not valid JSON");
  }
  const record = value as Record<string, unknown>;
  const result = {} as Record<PlanKey, Record<TopupMinutes, number>>;
  for (const plan of PLAN_KEYS) {
    const packs = record[plan];
    if (!packs || typeof packs !== "object") {
      throw new Error("TOPUP_PRICES_JSON is missing a plan");
    }
    const packRecord = packs as Record<string, unknown>;
    result[plan] = { 50: penceValue(packRecord["50"]), 100: penceValue(packRecord["100"]) };
  }
  return result;
}

export function parseOverage(raw: string): Record<PlanKey, number> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("OVERAGE_RATES_PENCE_JSON is not valid JSON");
  }
  if (!value || typeof value !== "object") {
    throw new Error("OVERAGE_RATES_PENCE_JSON is not valid JSON");
  }
  const record = value as Record<string, unknown>;
  const result = {} as Record<PlanKey, number>;
  for (const plan of PLAN_KEYS) {
    result[plan] = penceValue(record[plan]);
  }
  return result;
}

function penceValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error("A price in pence must be a whole number of pence");
  }
  return value;
}

/** A school may set £0 to £100, in whole pounds. Stored as pence. */
export const SPENDING_LIMIT_MAX_PENCE = 10_000;

export class SpendingLimitError extends Error {
  constructor(message = "Enter a whole number of pounds from £0 to £100.") {
    super(message);
    this.name = "SpendingLimitError";
  }
}

/**
 * Null means the school has not set a limit, so overage can continue.
 * £0 is stored as 0 and means no overage at all.
 * Rejects pence that are not a whole number of pounds, and anything outside £0 to £100.
 */
export function assertSpendingLimitPence(pence: number | null | undefined): number | null {
  if (pence == null) return null;
  if (!Number.isInteger(pence) || pence < 0 || pence > SPENDING_LIMIT_MAX_PENCE || pence % 100 !== 0) {
    throw new SpendingLimitError();
  }
  return pence;
}
