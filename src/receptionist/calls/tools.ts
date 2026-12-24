const QUALIFICATION_PROPERTIES = {
  transmission: { type: "string", enum: ["manual", "automatic", "either"], description: "Preferred gearbox, only if they said" },
  postcode: { type: "string", description: "Short UK postcode or outward area, such as SM1 or SM1 4DP, only if they gave it" },
  provisional_licence: { type: "string", enum: ["yes", "no", "unsure"], description: "Whether they hold a UK provisional licence" },
  experience: {
    type: "string",
    enum: ["beginner", "some_lessons", "nearly_ready", "refresher", "full_licence"],
    description: "Prior driving experience",
  },
  test_date: { type: "string", description: "Booked test date as YYYY-MM-DD, or a short phrase such as March 2027. Leave out if none is booked" },
  preferred_days: { type: "string", description: "Days or times that suit them, such as weekday evenings" },
};

const SHORT_NOTICE_PROPERTY = {
  short_notice_test: { type: "boolean", description: "True when their test is inside the school's short-notice window" },
};

const OUT_OF_AREA_PROPERTY = {
  out_of_area: { type: "boolean", description: "True when their postcode is outside the school's covered postcodes" },
};

const URGENCY_PROPERTIES = {
  urgency: {
    type: "string",
    enum: ["normal", "urgent_today"],
    description: "urgent_today only when a current pupil is late, stuck, ill, or cancelling or moving a lesson that is today",
  },
  call_category: {
    type: "string",
    enum: ["new_enquiry", "existing_pupil_urgent", "existing_pupil_general", "other"],
    description: "What kind of caller this is",
  },
};

/** Tools for a school's receptionist. transfer_call never receives a destination. */
export const CLIENT_TOOLS = [
  {
    type: "function" as const,
    name: "save_lead",
    description:
      "Save an enquiry from a pupil or parent who wants lessons. Call this after you have a name and a phone number, and after you have asked whether they are happy to be contacted on that number.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Caller's name" },
        phone: { type: "string", description: "Best phone number" },
        email: { type: "string", description: "Email address, if they gave one" },
        area: { type: "string", description: "Area they want lessons in" },
        interest: { type: "string", description: "What they need, in a few words" },
        consent_to_contact: {
          type: "boolean",
          description: "True only when the caller agreed to be contacted on this number",
        },
        notes: { type: "string" },
        ...QUALIFICATION_PROPERTIES,
        ...SHORT_NOTICE_PROPERTY,
        ...OUT_OF_AREA_PROPERTY,
        ...URGENCY_PROPERTIES,
      },
      required: ["name", "phone", "consent_to_contact"],
    },
  },
  {
    type: "function" as const,
    name: "book_callback",
    description: "Book a callback from the school. Need a name, a phone number, and when they would like the call.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        phone: { type: "string" },
        preferred_time: { type: "string", description: "When the school should ring back" },
        consent_to_contact: { type: "boolean" },
        notes: { type: "string" },
        ...QUALIFICATION_PROPERTIES,
        ...SHORT_NOTICE_PROPERTY,
        ...OUT_OF_AREA_PROPERTY,
        ...URGENCY_PROPERTIES,
      },
      required: ["name", "phone"],
    },
  },
  {
    type: "function" as const,
    name: "leave_message",
    description: "Take a message for the school.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        phone: { type: "string" },
        message: { type: "string" },
        postcode: QUALIFICATION_PROPERTIES.postcode,
        ...OUT_OF_AREA_PROPERTY,
        ...URGENCY_PROPERTIES,
        consent_to_contact: { type: "boolean" },
      },
      required: ["name", "message"],
    },
  },
  {
    type: "function" as const,
    name: "transfer_call",
    description:
      "Transfer this live call to the school, only during opening hours. Do not pass a phone number. Tell the caller you are putting them through, then call this tool. If it is closed, take a message instead.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short reason for the transfer" },
      },
      required: [],
    },
  },
];
