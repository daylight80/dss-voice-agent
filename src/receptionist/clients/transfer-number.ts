import { toE164 } from "../../caller-number.js";

export type TransferCheck =
  | { ok: true; e164: string; ownership: "not_checked" | "not_available" }
  | { ok: false; reason: TransferRejectReason };

export type TransferRejectReason =
  | "empty"
  | "not_uk"
  | "premium"
  | "directory"
  | "personal"
  | "pager"
  | "freephone"
  | "service_number"
  | "not_accepted"
  | "own_number";

const SERVICE_PREFIXES = ["+44843", "+44844", "+44845", "+44870", "+44871", "+44872", "+44873"];

/**
 * UK transfer numbers only: mobile (not personal 070 or pagers 076),
 * geographic 01 and 02, and 03. Premium, directory enquiries, freephone
 * and the listed service prefixes are refused. A number already on
 * client_numbers is refused so a call cannot loop.
 *
 * VERIFY_TRANSFER_NUMBER does not call Twilio. Ownership checks are not
 * built yet, so a valid number is still accepted and marked not_available.
 *
 * Directory enquiries are 118 plus 3 digits (+44118XXX). Reading geographic
 * numbers are +44118 plus 7 digits, and those are allowed.
 */
export function checkTransferNumber(
  raw: string,
  options?: { ownNumbers?: readonly string[]; verifyOwnership?: boolean },
): TransferCheck {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  const e164 = toE164(trimmed);
  if (!e164 || !e164.startsWith("+44")) return { ok: false, reason: "not_uk" };
  if (isDirectoryEnquiry(e164)) return { ok: false, reason: "directory" };
  if (e164.slice(1).length !== 12) return { ok: false, reason: "not_uk" };

  const reason = classify(e164);
  if (reason) return { ok: false, reason };

  const own = new Set((options?.ownNumbers ?? []).map((number) => toE164(number) ?? number));
  if (own.has(e164)) return { ok: false, reason: "own_number" };

  return {
    ok: true,
    e164,
    ownership: options?.verifyOwnership ? "not_available" : "not_checked",
  };
}

export function transferRejectionMessage(reason: TransferRejectReason): string {
  switch (reason) {
    case "empty":
      return "Enter a UK phone number.";
    case "not_uk":
      return "Enter a UK phone number.";
    case "premium":
      return "Premium-rate numbers are not allowed.";
    case "directory":
      return "Directory-enquiry numbers are not allowed.";
    case "personal":
      return "Personal numbering numbers are not allowed.";
    case "pager":
      return "Pager numbers are not allowed.";
    case "freephone":
      return "Freephone numbers are not allowed.";
    case "service_number":
      return "This service number is not allowed.";
    case "not_accepted":
      return "Enter a UK mobile, geographic or 03 number.";
    case "own_number":
      return "That number is one of your receptionist numbers, so it cannot be used for transfers.";
  }
}

/** 118 plus exactly 3 digits, such as 118500. Not a Reading 0118 number. */
function isDirectoryEnquiry(e164: string): boolean {
  return /^\+44118\d{3}$/.test(e164);
}

function classify(e164: string): TransferRejectReason | undefined {
  if (e164.startsWith("+449")) return "premium";
  if (e164.startsWith("+4470")) return "personal";
  if (e164.startsWith("+4476")) return "pager";
  if (e164.startsWith("+44800") || e164.startsWith("+44808")) return "freephone";
  if (SERVICE_PREFIXES.some((prefix) => e164.startsWith(prefix))) return "service_number";
  if (e164.startsWith("+447") || e164.startsWith("+441") || e164.startsWith("+442") || e164.startsWith("+443")) {
    return undefined;
  }
  return "not_accepted";
}
