/** The DSS line that is already answering calls. Provisioning must never change it. */
export const LIVE_DSS_NUMBER = "+442081941993";

/** Formula Jon's live line. Pool assignment must never take it. */
export const LIVE_FORMULA_JON_NUMBER = "+441737301674";

export function refuseLiveNumber(e164: string): void {
  if (e164 === LIVE_DSS_NUMBER) throw new Error("Refused: that is the live DSS number");
  if (e164 === LIVE_FORMULA_JON_NUMBER) throw new Error("Refused: that is the live Formula Jon number");
}

export function isReservedLiveNumber(e164: string): boolean {
  return e164 === LIVE_DSS_NUMBER || e164 === LIVE_FORMULA_JON_NUMBER;
}
