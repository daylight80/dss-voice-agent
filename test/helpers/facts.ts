import type { ClientFacts, Weekday } from "../../src/receptionist/clients/facts.js";
import { WEEKDAYS } from "../../src/receptionist/clients/facts.js";

const OPEN: Weekday[] = ["monday", "tuesday", "wednesday", "thursday", "friday"];

export function sampleFacts(overrides: Partial<ClientFacts> = {}): ClientFacts {
  const opening_hours = {} as ClientFacts["opening_hours"];
  for (const day of WEEKDAYS) {
    opening_hours[day] = OPEN.includes(day)
      ? { closed: false, open: "09:00", close: "17:00" }
      : { closed: true };
  }
  return {
    school_name: "Alpha Driving School",
    contact_name: "Sam Taylor",
    contact_email: "sam@alpha.test",
    contact_mobile: "+447700900123",
    assistant_name: "Amy",
    areas: ["Reigate"],
    lesson_types: {
      manual: true,
      automatic: false,
      intensive: false,
      refresher: false,
      pass_plus: false,
      motorway: false,
    },
    prices: [],
    transfer_number: "+447700900123",
    notify_emails: ["sam@alpha.test"],
    instructors: [],
    faqs: [],
    uses_dualcontrol: false,
    terms_accepted: true,
    ...overrides,
    opening_hours: overrides.opening_hours ?? opening_hours,
  };
}
