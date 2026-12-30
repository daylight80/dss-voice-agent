/** The app's calendar routes, and the browser address Google sends the school back to. */

import type express from "express";
import { receptionistConfig } from "../config.js";
import { encryptSecret } from "../db/crypto.js";
import type { ReceptionistRuntime } from "../runtime.js";
import type { CompanionSession } from "../companion/auth.js";
import {
  calendarAllowed,
  HOUSEKEEPING_TIMEOUT_MS,
  loadConnection,
  providerFor,
  removeConnection,
  revokeToken,
} from "./connections.js";
import { createConnectRequest, useConnectRequest } from "./oauth-state.js";
import { errorCode } from "./types.js";

export function redirectUri(): string {
  return `${receptionistConfig.publicBaseUrl}/amber/calendar/google/callback`;
}

type Handler = (req: express.Request, res: express.Response, runtime: ReceptionistRuntime) => Promise<void>;

export function mountCalendarRoutes(
  router: express.Router,
  wrap: (res: express.Response, run: () => Promise<void>) => void,
  requireSession: (req: express.Request, res: express.Response, runtime: ReceptionistRuntime) => Promise<CompanionSession | undefined>,
  runtime?: ReceptionistRuntime,
): void {
  // Off means off: the routes answer as if they were never there.
  const on = (handler: Handler) => (req: express.Request, res: express.Response) => {
    if (!receptionistConfig.calendarEnabled) {
      res.status(404).json({ error: "not found" });
      return;
    }
    wrap(res, () => handler(req, res, runtime!));
  };
  const signedIn =
    (handler: (session: CompanionSession, req: express.Request, res: express.Response, runtime: ReceptionistRuntime) => Promise<void>) =>
    on(async (req, res, current) => {
      const session = await requireSession(req, res, current);
      if (!session) return;
      if (!(await calendarAllowed(current.pool, session.clientId))) {
        res.status(403).json({ error: "Calendar connections are not available on this account." });
        return;
      }
      await handler(session, req, res, current);
    });

  router.post("/api/amber/calendar/connect", signedIn(connect));
  router.post("/api/amber/calendar/disconnect", signedIn(disconnect));
  router.patch("/api/amber/calendar/settings", signedIn(saveSettings));
  router.get("/amber/calendar/google/callback", on(callback));
}

async function connect(
  session: CompanionSession,
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const provider = req.body?.provider === "google" ? providerFor("google", runtime.fetchImpl) : undefined;
  if (!provider) {
    res.status(400).json({ error: "Choose a calendar we support." });
    return;
  }
  const existing = await loadConnection(runtime.pool, session.clientId);
  if (existing && existing.provider !== provider.provider && req.body?.replace !== true) {
    res.status(409).json({ error: "Confirm that you want to replace your current calendar." });
    return;
  }
  const request = await createConnectRequest(runtime.pool, {
    clientId: session.clientId,
    provider: provider.provider,
    appSessionId: session.id,
    encryptionKey: runtime.encryptionKey,
    now: runtime.now?.() ?? new Date(),
  });
  res.status(200).json({ url: provider.authorisationUrl({ redirectUri: redirectUri(), ...request }) });
}

async function callback(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const done = (result: "connected" | "cancelled" | "denied" | "failed" | "expired") => {
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, `amber://calendar?result=${result}`);
  };
  const query = (name: string) => (typeof req.query[name] === "string" ? String(req.query[name]) : "");
  const provider = providerFor("google", runtime.fetchImpl);
  if (!provider) return done("failed");
  const request = await useConnectRequest(runtime.pool, {
    state: query("state"),
    provider: "google",
    encryptionKey: runtime.encryptionKey,
    now: runtime.now?.() ?? new Date(),
  });
  if (request === "expired") return done("expired");
  if (query("error")) return done(query("error") === "access_denied" ? "cancelled" : "failed");
  if (!(await calendarAllowed(runtime.pool, request.clientId))) return done("failed");

  try {
    const signal = AbortSignal.timeout(HOUSEKEEPING_TIMEOUT_MS);
    const tokens = await provider.exchangeCode({ code: query("code"), codeVerifier: request.codeVerifier, redirectUri: redirectUri() }, signal);
    if (!provider.requiredScopes.every((scope) => tokens.scopes.includes(scope))) {
      await provider.revoke(tokens.refreshToken ?? tokens.accessToken, signal).catch(() => undefined);
      return done("denied");
    }
    if (!tokens.refreshToken) return done("failed");
    const existing = await loadConnection(runtime.pool, request.clientId);
    const calendar = await provider.ensureDedicatedCalendar(
      tokens.accessToken,
      existing?.provider === provider.provider ? existing.calendar_id : undefined,
      signal,
    );
    await runtime.pool.query(
      `insert into calendar_connections
         (client_id, provider, account_label, calendar_id, calendar_name, refresh_token_enc, access_token_enc, access_token_expires_at, scopes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (client_id) do update set
         provider = excluded.provider, status = 'connected', account_label = excluded.account_label,
         calendar_id = excluded.calendar_id, calendar_name = excluded.calendar_name,
         refresh_token_enc = excluded.refresh_token_enc, access_token_enc = excluded.access_token_enc,
         access_token_expires_at = excluded.access_token_expires_at, scopes = excluded.scopes,
         connected_at = now(), updated_at = now(), last_error_at = null, last_error_code = null`,
      [
        request.clientId,
        provider.provider,
        calendar.accountLabel ?? null,
        calendar.id,
        calendar.name,
        encryptSecret(tokens.refreshToken, runtime.encryptionKey),
        encryptSecret(tokens.accessToken, runtime.encryptionKey),
        tokens.expiresAt,
        tokens.scopes,
      ],
    );
    // Revoking cancels the whole grant for an account, so only a different account's old grant is revoked.
    if (existing && (existing.provider !== provider.provider || (existing.account_label && calendar.accountLabel && existing.account_label !== calendar.accountLabel))) {
      await revokeToken(existing, runtime.encryptionKey, runtime.fetchImpl);
    }
    await runtime.pool.query(
      "insert into audit_log (actor, action, client_id, meta) values ('school', 'calendar_connected', $1, $2::jsonb)",
      [request.clientId, JSON.stringify({ provider: provider.provider })],
    );
    done("connected");
  } catch (err) {
    console.error("[calendar] connect failed", errorCode(err));
    done("failed");
  }
}

async function disconnect(
  session: CompanionSession,
  _req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  await removeConnection(runtime.pool, session.clientId, {
    actor: "school",
    encryptionKey: runtime.encryptionKey,
    fetchImpl: runtime.fetchImpl,
  });
  res.status(200).json({ ok: true });
}

const SWITCHES = ["offer_times", "add_provisional_entries"] as const;
const NUMBERS = {
  lesson_minutes: [30, 180, "Lesson length must be between 30 and 180 minutes."],
  gap_minutes: [0, 60, "The gap between lessons must be between 0 and 60 minutes."],
  days_ahead: [1, 28, "Choose between 1 and 28 days ahead."],
  minimum_notice_hours: [0, 168, "Minimum notice must be between 0 and 168 hours."],
} as const;

async function saveSettings(
  session: CompanionSession,
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const columns: string[] = [];
  const values: unknown[] = [];
  const errors: Record<string, string> = {};
  for (const name of SWITCHES) {
    if (body[name] === undefined) continue;
    if (typeof body[name] !== "boolean") errors[name] = "Choose on or off.";
    else values.push(body[name]), columns.push(name);
  }
  for (const [name, [min, max, message]] of Object.entries(NUMBERS)) {
    const value = body[name];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) errors[name] = message;
    else values.push(value), columns.push(name);
  }
  if (Object.keys(errors).length || !columns.length) {
    res.status(400).json({ error: Object.values(errors)[0] ?? "Nothing to save.", errors });
    return;
  }
  const saved = await runtime.pool.query(
    `update calendar_connections set ${columns.map((column, index) => `${column} = $${index + 2}`).join(", ")}, updated_at = now()
     where client_id = $1`,
    [session.clientId, ...values],
  );
  if (!saved.rowCount) {
    res.status(404).json({ error: "Connect a calendar first." });
    return;
  }
  res.status(200).json({ ok: true });
}
