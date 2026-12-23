export const VOICE_IDS = ["eve", "sal", "rex", "leo", "ara", "aurora"] as const;
export type VoiceId = (typeof VOICE_IDS)[number];

export const AVAILABILITY_OVERRIDES = ["answering", "on_lesson", "out_of_hours"] as const;
export type AvailabilityOverride = (typeof AVAILABILITY_OVERRIDES)[number];

export function isVoiceId(value: string): value is VoiceId {
  return (VOICE_IDS as readonly string[]).includes(value);
}

export function isAvailabilityOverride(value: string): value is AvailabilityOverride {
  return (AVAILABILITY_OVERRIDES as readonly string[]).includes(value);
}

/** Live session voice for a provisioned school. Unknown values fall back to Eve. */
export function clientVoiceId(client: { voice_id?: string | null; voice?: string | null }): VoiceId {
  const raw = (client.voice_id || client.voice || "eve").trim().toLowerCase();
  return isVoiceId(raw) ? raw : "eve";
}
