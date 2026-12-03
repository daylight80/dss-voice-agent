/** Tools offered to a client's receptionist. */

const person = {
  name: { type: "string", description: "Caller's full name" },
  phone: { type: "string", description: "Best phone number" },
  consent_to_contact: { type: "boolean", description: "True only if they said they are happy to be contacted" },
};

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return { type: "function" as const, name, description, parameters: { type: "object", properties, required } };
}

export const CLIENT_TOOLS = [
  tool(
    "save_lead",
    "Save a person interested in driving lessons.",
    {
      ...person,
      email: { type: "string" },
      area: { type: "string", description: "Town or postcode area" },
      lesson_type: { type: "string" },
      notes: { type: "string" },
    },
    ["name", "consent_to_contact"],
  ),
  tool(
    "book_callback",
    "Ask the school to ring the caller back.",
    { ...person, preferred_time: { type: "string" }, notes: { type: "string" } },
    ["name", "phone", "consent_to_contact"],
  ),
  tool(
    "leave_message",
    "Leave a message for the school.",
    { ...person, message: { type: "string" } },
    ["name", "message", "consent_to_contact"],
  ),
  tool(
    "transfer_call",
    "Put the caller through to the school, only inside opening hours.",
    { reason: { type: "string" } },
    [],
  ),
];
