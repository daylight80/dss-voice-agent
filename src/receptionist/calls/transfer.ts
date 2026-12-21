import { config } from "../../config.js";
import type { ClientFacts } from "../clients/facts.js";
import type { ClientRow } from "../clients/repo.js";
import { receptionistConfig } from "../config.js";
import { clientOfficeOpen } from "../script/render.js";

/**
 * Sends a live call to the school's own saved transfer number. The receptionist's
 * transfer tool and the app's Take this call button both use this, so the rules
 * (office hours, bank holidays, saved number only) are the same.
 */
export async function transferToSchool(
  callId: string,
  deps: { client: Pick<ClientRow, "transfer_number" | "availability_override">; facts: ClientFacts },
  args: Record<string, unknown>,
  now: Date,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const office = clientOfficeOpen(now, deps.facts, receptionistConfig.bankHolidaysEnabled, deps.client.availability_override);
  if (!office.open) {
    return {
      ok: false,
      transferred: false,
      error: "out_of_hours",
      message_for_caller: office.bankHoliday
        ? "The office is closed for a bank holiday. Do not transfer. Explain that the office is closed and offer to take a message or book a callback."
        : "The office is closed. Do not transfer. Explain that the office is closed and offer to take a message or book a callback.",
    };
  }
  const target = deps.client.transfer_number;
  if (!target) {
    return {
      ok: false,
      transferred: false,
      error: "no_transfer_number",
      message_for_caller: "Apologise and offer to take a message or book a callback instead.",
    };
  }
  void args;
  const targetUri = `tel:${target}`;
  const response = await fetchImpl(`https://api.x.ai/v1/realtime/calls/${encodeURIComponent(callId)}/refer`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.xaiApiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ target_uri: targetUri }),
  });
  if (response.status === 200) {
    return {
      ok: true,
      transferred: true,
      message_for_caller: "Transfer completed. You may briefly confirm they are being connected.",
    };
  }
  return {
    ok: false,
    transferred: false,
    status: response.status,
    message_for_caller:
      "The transfer did not go through. Apologise, stay on the line, and offer to take a message or book a callback.",
  };
}
