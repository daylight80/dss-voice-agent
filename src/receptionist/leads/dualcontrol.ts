/** Post a client's enquiry into their own DualControl form. */

import {
  sendAdiEnquiryToDualControl,
  type AdiEnquirySource,
  type DualControlSendResult,
} from "../../adi-dualcontrol.js";

const POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?(\s*\d[A-Z]{2})?$/i;

/** The app shows whole addresses, so take the key out of a pasted one. */
export function formKey(pasted: string): string {
  const value = pasted.trim();
  return value.match(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/i)?.[0].toLowerCase() ?? value.slice(0, 200);
}

export type ClientEnquiry = {
  name?: string;
  phone?: string;
  email?: string;
  details: Record<string, string | boolean>;
};

export async function sendClientEnquiry(
  enquiry: ClientEnquiry,
  options: { key: string; base: string; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<DualControlSendResult> {
  const text = (field: string) => {
    const value = enquiry.details[field];
    return typeof value === "string" ? value : undefined;
  };
  // Never without the caller's agreement, and never falling back to anyone else's key.
  if (!options.key || enquiry.details.consent_to_contact !== true) return "skipped";
  const area = text("area");
  const isPostcode = Boolean(area && POSTCODE.test(area));
  const source: AdiEnquirySource = {
    name: enquiry.name,
    phone: enquiry.phone,
    email: enquiry.email,
    lesson_type: text("lesson_type"),
    pickup_postcode: isPostcode ? area : undefined,
    notes: [area && !isPostcode ? `Area: ${area}` : "", text("notes") ?? ""].filter(Boolean).join(". "),
    message: text("message"),
    preferred_time: text("preferred_time"),
  };
  return sendAdiEnquiryToDualControl(source, { ...options, via: "Via AI receptionist phone call" });
}
