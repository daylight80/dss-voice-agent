/**
 * Which receptionist answers this call. The inbound Twilio number is the
 * SIP To header. The DSS number stays on Amber. Any other number, including
 * a missing To header, stays on Amber so existing calls are unchanged.
 * Formula Jon is selected only when FORMULA_JON_TWILIO_NUMBER matches.
 */

import { callerNumberFrom, toE164 } from "./caller-number.js";
import { config } from "./config.js";

export type VoiceClientId = "amber" | "formula_jon";

export function selectVoiceClient(to: string | undefined): VoiceClientId {
  const dialled = callerNumberFrom(to);
  if (!dialled) return "amber";

  const dss = toE164(config.dssPhoneNumber) ?? callerNumberFrom(config.dssPhoneNumber);
  if (dss && dialled === dss) return "amber";

  const formulaJon = config.formulaJonTwilioNumber;
  if (formulaJon && dialled === formulaJon) return "formula_jon";
  return "amber";
}
