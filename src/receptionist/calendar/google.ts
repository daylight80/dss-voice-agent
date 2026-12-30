import { CalendarError, type Busy, type CalendarProvider, type Tokens } from "./types.js";

/** Free/busy only, plus calendars this app creates. No access to the school's own events. */
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/calendar.app.created",
] as const;

export const CALENDAR_NAME = "AI Call Assist";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";
const ZONE = "Europe/London";

export function googleProvider(input: { clientId: string; clientSecret: string; fetchImpl?: typeof fetch }): CalendarProvider {
  // Read at call time, so a test can stub the global.
  const send: typeof fetch = (url, init) => (input.fetchImpl ?? fetch)(url, init);

  const token = async (fields: Record<string, string>, signal: AbortSignal): Promise<Tokens> => {
    const response = await send(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: input.clientId, client_secret: input.clientSecret, ...fields }).toString(),
      signal,
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new CalendarError(body.error === "invalid_grant" ? "invalid_grant" : `token_${response.status}`);
    if (typeof body.access_token !== "string") throw new CalendarError("token_reply");
    return {
      accessToken: body.access_token,
      ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
      expiresAt: new Date(Date.now() + (typeof body.expires_in === "number" ? body.expires_in : 3600) * 1000),
      scopes: typeof body.scope === "string" ? body.scope.split(" ") : [],
    };
  };

  const api = async (
    accessToken: string,
    method: string,
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const response = await send(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    if (!response.ok) {
      // A 403 can mean "not yours" or "slow down"; only the reason tells them apart.
      const failure = response.status === 403 ? ((await response.json().catch(() => ({}))) as { error?: { errors?: Array<{ reason?: string }> } }) : {};
      const limited = failure.error?.errors?.some((item) => /limit|quota/i.test(item.reason ?? ""));
      throw new CalendarError(limited ? "rate_limited" : `http_${response.status}`);
    }
    return response.status === 204 ? {} : ((await response.json()) as Record<string, unknown>);
  };

  const events = (calendarId: string) => `/calendars/${encodeURIComponent(calendarId)}/events`;
  const when = (date: Date) => ({ dateTime: date.toISOString(), timeZone: ZONE });

  return {
    provider: "google",
    requiredScopes: GOOGLE_SCOPES,
    authorisationUrl: ({ redirectUri, state, codeChallenge }) =>
      `${AUTH_URL}?${new URLSearchParams({
        client_id: input.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GOOGLE_SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      })}`,
    exchangeCode: ({ code, codeVerifier, redirectUri }, signal) =>
      token({ grant_type: "authorization_code", code, code_verifier: codeVerifier, redirect_uri: redirectUri }, signal),
    refresh: (refreshToken, signal) => token({ grant_type: "refresh_token", refresh_token: refreshToken }, signal),
    async revoke(value, signal) {
      const response = await send(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: value }).toString(),
        signal,
      });
      if (!response.ok) throw new CalendarError(`revoke_${response.status}`);
    },
    async busyPeriods(accessToken, calendarId, from, to, signal) {
      const reply = await api(accessToken, "POST", "/freeBusy", signal, {
        timeMin: from.toISOString(),
        timeMax: to.toISOString(),
        items: [{ id: "primary" }, { id: calendarId }],
      });
      const calendars = (reply.calendars ?? {}) as Record<string, { busy?: Array<{ start: string; end: string }>; errors?: unknown[] }>;
      const busy: Busy[] = [];
      for (const id of ["primary", calendarId]) {
        const item = calendars[id];
        // Never offer times from half an answer.
        if (!item || item.errors?.length) throw new CalendarError("freebusy");
        for (const period of item.busy ?? []) busy.push({ start: new Date(period.start), end: new Date(period.end) });
      }
      return busy;
    },
    async ensureDedicatedCalendar(accessToken, candidateIds, signal) {
      let id: string | undefined;
      for (const candidate of new Set(candidateIds)) {
        try {
          id = String((await api(accessToken, "GET", `/calendars/${encodeURIComponent(candidate)}`, signal)).id);
          break;
        } catch (err) {
          // Gone, or another account's. Anything else may pass, so make no second calendar.
          if (!(err instanceof CalendarError && ["http_404", "http_410", "http_403"].includes(err.code))) throw err;
        }
      }
      id ??= String((await api(accessToken, "POST", "/calendars", signal, { summary: CALENDAR_NAME, timeZone: ZONE })).id);
      // The account's address, without asking for an email scope: an event on our own calendar names its creator.
      let accountLabel: string | undefined;
      try {
        const start = new Date(Date.UTC(2000, 0, 1, 12));
        const probe = await api(accessToken, "POST", `${events(id)}?sendUpdates=none`, signal, {
          summary: "Connection check",
          transparency: "transparent",
          start: when(start),
          end: when(new Date(start.getTime() + 60_000)),
        });
        const email = (probe.creator as { email?: unknown } | undefined)?.email;
        if (typeof email === "string") accountLabel = email;
        await api(accessToken, "DELETE", `${events(id)}/${encodeURIComponent(String(probe.id))}`, signal);
      } catch {
        // The label is a nicety; the connection works without it.
      }
      return { id, name: CALENDAR_NAME, ...(accountLabel ? { accountLabel } : {}) };
    },
    async createProvisionalEntry(accessToken, calendarId, event, signal) {
      const reply = await api(accessToken, "POST", `${events(calendarId)}?sendUpdates=none`, signal, {
        summary: event.title,
        description: event.description,
        status: "tentative",
        transparency: "opaque",
        start: when(event.start),
        end: when(event.end),
      });
      return String(reply.id);
    },
    async deleteEntry(accessToken, calendarId, eventId, signal) {
      try {
        await api(accessToken, "DELETE", `${events(calendarId)}/${encodeURIComponent(eventId)}?sendUpdates=none`, signal);
      } catch (err) {
        // Already gone counts as removed.
        if (!(err instanceof CalendarError && (err.code === "http_404" || err.code === "http_410"))) throw err;
      }
    },
  };
}
