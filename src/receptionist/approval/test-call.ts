/** The automated test call: what the pretend pupil says, and what must be true afterwards. */

/** Reserved by Ofcom for fiction. */
const PUPIL_PHONE = "07700 900999";
const CONNECT_SECONDS = 20;

export type Check = { name: string; ok: boolean; required: boolean };

const xml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function testCallTwiml(area: string): string {
  const say = (words: string) => `<Say voice="Polly.Amy" language="en-GB">${xml(words)}</Say>`;
  return [
    "<Response>",
    '<Pause length="12"/>',
    say(`Hello, my name is Test Pupil. My number is ${PUPIL_PHONE.split("").join(" ")}. I live in ${area}. Can someone call me back about lessons?`),
    '<Pause length="10"/>',
    say("Yes, that is right, and I am happy to be contacted. Thank you, goodbye."),
    '<Pause length="8"/>',
    "<Hangup/>",
    "</Response>",
  ].join("");
}

const plain = (value: string) => ` ${value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

export function runChecks(call: {
  transcript: string[];
  schoolName: string;
  assistantName: string;
  connectedAfterSeconds: number;
  leadSaved: boolean;
}): Check[] {
  const opening = call.transcript.find((line) => !line.startsWith("Caller: "));
  const spoken = plain(opening?.replace(/^[^:]*: /, "") ?? "");
  const says = (words: string) => spoken.includes(plain(words));
  const required = (name: string, ok: boolean) => ({ name, ok, required: true });
  return [
    required(`Connected within ${CONNECT_SECONDS} seconds`, call.connectedAfterSeconds <= CONNECT_SECONDS),
    required("The receptionist spoke", Boolean(opening)),
    required("The greeting gives the school name", says(call.schoolName)),
    required("The greeting gives the receptionist's name", says(call.assistantName)),
    required('The greeting says "AI receptionist"', says("AI receptionist")),
    required("The greeting says calls are recorded", says("calls are recorded")),
    required("The caller was heard", call.transcript.some((line) => line.startsWith("Caller: "))),
    { name: "An enquiry or callback was saved", ok: call.leadSaved, required: false },
  ];
}

export const describeChecks = (checks: Check[]): string =>
  checks.map((c) => `${c.ok ? "PASS" : c.required ? "FAIL" : "WARNING"}  ${c.name}`).join("\n");
