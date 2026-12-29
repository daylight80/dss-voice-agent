/** Optional reasoning.effort for each voice line. Unset leaves the session as xAI defaults it. */

export type VoiceLine = "dss" | "formula_jon" | "multi_school";
export type Reasoning = { effort?: "high" | "none"; source: "default" | "env" | "invalid_fallback" };

const VARIABLES: Record<VoiceLine, string> = {
  dss: "DSS_VOICE_REASONING_EFFORT",
  formula_jon: "FORMULA_JON_VOICE_REASONING_EFFORT",
  multi_school: "MULTI_SCHOOL_VOICE_REASONING_EFFORT",
};

export function voiceReasoning(line: VoiceLine): Reasoning {
  const value = process.env[VARIABLES[line]]?.trim();
  if (!value) return { source: "default" };
  if (value === "high" || value === "none") return { effort: value, source: "env" };
  // The value itself is never printed: it could be anything.
  console.warn(`[voice] ${VARIABLES[line]} must be high or none; ignoring it`);
  return { source: "invalid_fallback" };
}

export function logVoiceReasoning(): void {
  for (const line of Object.keys(VARIABLES) as VoiceLine[]) {
    const { effort, source } = voiceReasoning(line);
    console.log(`[voice] line=${line} reasoning=${effort ?? "null"} reasoning_source=${source}`);
  }
}
