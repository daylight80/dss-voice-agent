/** Whole minutes, rounded up. A test call is never billed. Zero seconds is zero minutes. */
export function billableMinutes(durationSeconds: number, isTest: boolean): number {
  if (isTest) return 0;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.ceil(durationSeconds / 60);
}
