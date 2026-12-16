import { config } from "../../config.js";

/** Hang up an xAI call. No request body. The response body is not logged. */
export async function hangupXaiCall(callId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const response = await fetchImpl(
    `https://api.x.ai/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.xaiApiKey()}` },
    },
  );
  if (!response.ok) {
    throw new Error(`xAI hangup failed: ${response.status}`);
  }
}
