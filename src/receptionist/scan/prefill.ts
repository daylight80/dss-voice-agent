import { checkMobileNumber } from "../clients/contact-details.js";
import type { KeptFact } from "./rules.js";

export type OnboardingDraft = {
  school_name?: string;
  areas?: string[];
  lesson_types?: Record<string, boolean>;
  prices?: Array<{ label: string; amount_pence: number }>;
  opening_hours?: unknown;
  transfer_number?: string;
  contact_mobile?: string;
  notify_emails?: string[];
  instructors?: string[];
  faqs?: Array<{ question: string; answer: string }>;
  website_url?: string;
  gbp_url?: string;
  checks: Array<{ field: string; sourceUrl: string; evidence: string; confidence: string; flag?: string; note: string }>;
};

/** Map kept scan facts onto the form. Low confidence and flags must be checked. */
export function prefillFromFacts(facts: KeptFact[], websiteUrl?: string, gbpUrl?: string): OnboardingDraft {
  const draft: OnboardingDraft = { checks: [], ...(websiteUrl ? { website_url: websiteUrl } : {}), ...(gbpUrl ? { gbp_url: gbpUrl } : {}) };
  for (const fact of facts) {
    const mustBlock = fact.confidence === "low" || Boolean(fact.flag);
    const note = fact.flag === "transfer_not_allowed"
      ? "Found, but not allowed as a transfer number."
      : mustBlock || fact.confidence === "medium"
        ? "Please check"
        : "Found on your website";
    draft.checks.push({
      field: fact.field,
      sourceUrl: fact.sourceUrl,
      evidence: fact.evidence,
      confidence: fact.confidence,
      ...(fact.flag ? { flag: fact.flag } : {}),
      note,
    });
    if (fact.flag === "call_for_prices" || fact.flag === "image_only" || fact.flag === "conflict" || fact.flag === "hours_unclear") {
      continue;
    }
    if (fact.field === "school_name" && typeof fact.value === "string") draft.school_name = fact.value;
    if (fact.field === "areas" && Array.isArray(fact.value)) draft.areas = fact.value as string[];
    if (fact.field === "lesson_types" && Array.isArray(fact.value)) {
      draft.lesson_types = { manual: false, automatic: false, intensive: false, refresher: false, pass_plus: false, motorway: false };
      for (const key of fact.value) if (key in draft.lesson_types) draft.lesson_types[key as string] = true;
    }
    if (fact.field === "prices" && Array.isArray(fact.value)) draft.prices = fact.value as OnboardingDraft["prices"];
    if (fact.field === "opening_hours") draft.opening_hours = fact.value;
    if (fact.field === "phone" && fact.flag !== "transfer_not_allowed" && typeof fact.value === "string") {
      draft.transfer_number = fact.value;
      const mobile = checkMobileNumber(fact.value);
      if (mobile.ok) draft.contact_mobile = mobile.e164;
    }
    if (fact.field === "email" && typeof fact.value === "string") draft.notify_emails = [fact.value];
    if (fact.field === "instructors" && Array.isArray(fact.value)) draft.instructors = fact.value as string[];
    if (fact.field === "faqs" && Array.isArray(fact.value)) draft.faqs = fact.value as OnboardingDraft["faqs"];
  }
  return draft;
}

export function blockingChecks(draft: OnboardingDraft, confirmed: ReadonlySet<string>): string[] {
  return draft.checks
    .filter((check) => (check.confidence === "low" || check.flag) && !confirmed.has(check.field))
    .map((check) => check.field);
}
