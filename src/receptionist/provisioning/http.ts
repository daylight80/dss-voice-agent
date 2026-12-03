/** Calls to Twilio and xAI: timed out, and errors that carry no response bodies. */

export class ProviderError extends Error {
  constructor(
    message: string,
    /** Worth trying again later: network trouble, rate limit or a server fault. */
    readonly transient: boolean,
    readonly code?: number,
  ) {
    super(message);
  }
}

export type Fetch = typeof fetch;

/** Only reads are retried here. A repeated create could buy or register twice. */
export async function request<T>(
  fetcher: Fetch,
  service: string,
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string | URLSearchParams },
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  const method = init.method ?? "GET";
  const attempts = method === "GET" ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    let error: ProviderError;
    try {
      const response = await fetcher(url, { ...init, method, signal: AbortSignal.timeout(15_000) });
      const text = await response.text();
      if (response.ok) return (text ? JSON.parse(text) : {}) as T;
      let code: number | undefined;
      try {
        code = Number((JSON.parse(text) as { code?: unknown }).code) || undefined;
      } catch {
        code = undefined;
      }
      error = new ProviderError(
        `${service} returned ${response.status}${code ? ` (code ${code})` : ""}`,
        response.status === 429 || response.status >= 500,
        code,
      );
    } catch (err) {
      error = new ProviderError(`${service} could not be reached: ${(err as Error).name}`, true);
    }
    if (!error.transient || attempt >= attempts) throw error;
    await pause(attempt * 1000);
  }
}
