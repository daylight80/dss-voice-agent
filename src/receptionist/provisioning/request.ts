/**
 * One HTTP call to Twilio or xAI, with a timeout and bounded retries. Errors
 * name the service and status only, never the reply or the credentials.
 */
export type HttpDeps = { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> };

export class ServiceError extends Error {
  readonly status: number | undefined;

  constructor(label: string, status?: number, code?: number | string) {
    super(`${label} failed${status ? ` with status ${status}` : " (no reply)"}${code ? `, code ${code}` : ""}`);
    this.name = "ServiceError";
    this.status = status;
  }
}

const ATTEMPTS = 3;
const TIMEOUT_MS = 15_000;

export async function request(
  deps: HttpDeps,
  label: string,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<any> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
  // A lost reply to a POST may mean the work was done, so it is not sent again.
  // A 429 is a refusal, so it is safe to repeat.
  const repeatable = init.method !== "POST";
  for (let attempt = 1; ; attempt += 1) {
    let status: number | undefined;
    let code: number | string | undefined;
    try {
      const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.ok) return response.status === 204 ? undefined : await response.json();
      status = response.status;
      code = await response.json().then((body: any) => (typeof body?.code === "number" ? body.code : undefined), () => undefined);
    } catch {
      status = undefined;
    }
    const retry = status === 429 || (repeatable && (status === undefined || status >= 500));
    if (!retry || attempt >= ATTEMPTS) throw new ServiceError(label, status, code);
    await sleep(500 * 2 ** (attempt - 1));
  }
}
