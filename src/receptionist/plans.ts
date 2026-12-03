/** Minutes included in each plan, each billing period. */
export const ALLOWANCE_MINUTES = { entry: 100, plan200: 200, plan300: 300 } as const;

export type PlanKey = keyof typeof ALLOWANCE_MINUTES;
