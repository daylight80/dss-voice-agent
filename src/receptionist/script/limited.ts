import { URGENT_RULE } from "./template.js";
/** A stopped school still answers, but only long enough to take a message. */
export const LIMITED_CALL_SECONDS = 90;

/**
 * Spoken when the trial minutes or the spending limit have been reached.
 * The AI disclosure and the transcription notice stay in the fixed line.
 */
export function limitedCallLine(schoolName: string, assistantName: string): string {
  const school = schoolName.replace(/"/g, "'");
  const assistant = assistantName.replace(/"/g, "'");
  return `I'm ${assistant}, the AI receptionist for ${school}. I can't take a full enquiry right now. Calls are transcribed and monitored for quality and training. Please tell me your name, your number and a short message, and I will pass it to the school.`;
}

export function limitedInstructions(schoolName: string, assistantName: string): string {
  return `${limitedCallLine(schoolName, assistantName)}

You cannot take a full enquiry on this call. Do not quote prices, availability, pass rates or lesson details. Ask for the caller's name, number and a short message, use leave_message, then end the call. If they ask, say you are the school's AI receptionist.

${URGENT_RULE}`;
}

export function limitedGreetingHint(schoolName: string, assistantName: string): string {
  return `Open with this exact script and no other words: "${limitedCallLine(schoolName, assistantName)}"`;
}
