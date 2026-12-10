/** Tools sent in session.update for Formula Jon calls. Amber keeps her own list. */

export const FORMULA_JON_TOOLS = [
  {
    type: "function" as const,
    name: "save_enquiry",
    description:
      "Save an enquiry or message for Formula Jon Driving School, and email it to the school. Call only after the caller has agreed you may store their details. If they refuse, do not call this. Pass the details they actually gave. Omit anything they skipped.",
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: [
            "new_enquiry",
            "price_question",
            "test_day",
            "reschedule",
            "cancellation",
            "complaint",
            "urgent_lesson_day",
            "other",
          ],
          description: "What the call was mainly about",
        },
        urgent: {
          type: "boolean",
          description: "True for a complaint, a lesson today or within 48 hours, or anything that cannot wait until the next opening",
        },
        name: { type: "string", description: "Caller's name. For an under-18, their first name is enough." },
        callback_number: { type: "string", description: "Best number for the callback, as confirmed digit by digit" },
        postcode_or_area: {
          type: "string",
          description: "Pickup postcode or area, for example SM5 or Mitcham. Do not store a child's postcode unless a parent is on the line or has agreed.",
        },
        transmission: {
          type: "string",
          enum: ["manual", "automatic", "not_sure"],
          description: "Manual, automatic, or not sure yet",
        },
        experience: {
          type: "string",
          enum: ["complete_beginner", "some_lessons", "returning", "full_licence_refresher"],
        },
        provisional_licence: {
          type: "string",
          enum: ["yes", "no", "applying", "not_asked"],
        },
        theory_passed: {
          type: "string",
          enum: ["yes", "no", "not_asked"],
          description: "Whether they have passed the theory test",
        },
        test_booked: { type: "string", description: "yes, no, or the date and test centre if they gave one" },
        preferred_times: { type: "string", description: "Days and times they can do lessons, or when to call back" },
        age_under_18: { type: "boolean" },
        parent_name: { type: "string", description: "Parent or guardian name when the caller is under 18" },
        parent_number: { type: "string", description: "Parent or guardian phone number when the caller is under 18" },
        consent_to_store: {
          type: "boolean",
          description: "True only after they agreed we may keep their details to deal with the enquiry. False means store nothing.",
        },
        message: { type: "string", description: "One or two sentences for Jon's team" },
        call_outcome: {
          type: "string",
          enum: ["message_taken", "transferred", "transfer_failed_message_taken", "answered_only"],
        },
      },
      required: ["consent_to_store"],
    },
  },
  {
    type: "function" as const,
    name: "transfer_to_jon",
    description:
      "Transfer this live call to Jon's mobile. Only while the school is open (seven days, 8am to 8pm UK time, including bank holidays), and only if the caller asks for Jon or a person, is upset, has a complaint, it is urgent, or you cannot answer. Tell them you are trying Jon first. If the result is no_answer, take a message and do not try again on this call. Never use this when the school is closed.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short reason for the transfer" },
      },
      required: [],
    },
  },
  {
    type: "function" as const,
    name: "end_call",
    description:
      "End the call after you have said goodbye. Use this once, only when the caller has nothing else and you have already finished speaking.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
];
