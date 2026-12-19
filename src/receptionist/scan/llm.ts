import { receptionistConfig } from "../config.js";
import type { ScanModel } from "./schema.js";

/**
 * Calls the configured text model. Tests pass a fake, so the suite never
 * spends money on a model. The live call is only made when a scan runs
 * with no fake and a key is set.
 */
export function liveScanModel(fetchImpl: typeof fetch = fetch): ScanModel {
  return {
    async extract(input) {
      const key = process.env.XAI_API_KEY?.trim() ?? "";
      if (!key) throw new Error("model_unavailable");
      const body = JSON.stringify({
        model: receptionistConfig.scanModel,
        messages: [
          { role: "system", content: input.instruction },
          { role: "user", content: input.pages.map((page) => `URL: ${page.url}\n${page.text}`).join("\n\n") },
        ],
        response_format: { type: "json_object" },
      });
      const response = await fetchImpl("https://api.x.ai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(receptionistConfig.scanTimeoutMs),
      });
      if (!response.ok) throw new Error("model_error");
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const content = payload.choices?.[0]?.message?.content ?? "{}";
      return {
        facts: JSON.parse(content) as unknown,
        inputTokens: payload.usage?.prompt_tokens ?? 0,
        outputTokens: payload.usage?.completion_tokens ?? 0,
      };
    },
  };
}
