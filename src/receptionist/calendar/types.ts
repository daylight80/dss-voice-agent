/** What every calendar provider offers. Times are Dates (UTC); nothing provider-specific leaves a provider. */

export type ProviderName = "google" | "microsoft" | "calendly";

export type Busy = { start: Date; end: Date };

export type Tokens = { accessToken: string; refreshToken?: string; expiresAt: Date; scopes: string[] };

export type ProvisionalEvent = { title: string; description: string; start: Date; end: Date };

export type DedicatedCalendar = { id: string; name: string; accountLabel?: string };

export interface CalendarProvider {
  readonly provider: ProviderName;
  readonly requiredScopes: readonly string[];
  authorisationUrl(input: { redirectUri: string; state: string; codeChallenge: string }): string;
  exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }, signal: AbortSignal): Promise<Tokens>;
  refresh(refreshToken: string, signal: AbortSignal): Promise<Tokens>;
  revoke(token: string, signal: AbortSignal): Promise<void>;
  /** Busy time on the school's main calendar and on the dedicated one. */
  busyPeriods(accessToken: string, calendarId: string, from: Date, to: Date, signal: AbortSignal): Promise<Busy[]>;
  /** The first of these the account can still use, or a new one if every one is gone. */
  ensureDedicatedCalendar(accessToken: string, candidateIds: string[], signal: AbortSignal): Promise<DedicatedCalendar>;
  createProvisionalEntry(accessToken: string, calendarId: string, event: ProvisionalEvent, signal: AbortSignal): Promise<string>;
  deleteEntry(accessToken: string, calendarId: string, eventId: string, signal: AbortSignal): Promise<void>;
}

/** A short code only. Never carries a token or a provider's response body. */
export class CalendarError extends Error {
  constructor(readonly code: string) {
    super(`calendar ${code}`);
    this.name = "CalendarError";
  }
}

export function errorCode(err: unknown): string {
  if (err instanceof CalendarError) return err.code;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError") ? "timeout" : "error";
}
