/** The three plans. Prices are shown here only, with no VAT and no set-up fee. */
export const PLANS = {
  entry: { name: "Entry", monthlyPence: 2499, minutes: 100 },
  plan200: { name: "200 Minutes", monthlyPence: 4499, minutes: 200 },
  plan300: { name: "300 Minutes", monthlyPence: 5999, minutes: 300 },
} as const;

export type PlanKey = keyof typeof PLANS;
export const PLAN_KEYS = Object.keys(PLANS) as PlanKey[];

export function isPlanKey(value: unknown): value is PlanKey {
  return typeof value === "string" && (PLAN_KEYS as string[]).includes(value);
}

export const PACK_SIZES = [50, 100] as const;
export type PackSize = (typeof PACK_SIZES)[number];
