/** The DSS line that is already answering calls. Provisioning must never change it. */
export const LIVE_DSS_NUMBER = "+442081941993";

export function refuseLiveNumber(e164: string): void {
  if (e164 === LIVE_DSS_NUMBER) throw new Error("Refused: that is the live DSS number");
}
