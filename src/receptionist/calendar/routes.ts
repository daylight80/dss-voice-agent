/**
 * The app's calendar routes, and the two browser addresses of a connection. A connection is made
 * only by the app session that asked for it, after the browser that opened the link came back.
 */

import crypto from "node:crypto";
import type express from "express";
import { receptionistConfig } from "../config.js";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import { withTransaction } from "../db/pool.js";
import { sendParagraphs } from "../web/html.js";
import type { ReceptionistRuntime } from "../runtime.js";
import type { CompanionSession } from "../companion/auth.js";
import {
  appSessionValid,
  calendarAllowed,
  HOUSEKEEPING_TIMEOUT_MS,
  loadConnection,
  lockSchool,
  providerFor,
  removeConnection,
  revokeToken,
} from "./connections.js";
import { bindBrowser, createConnectRequest, hashOf, readConnectRequest, useConnectRequest, type ConnectRequest } from "./oauth-state.js";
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
  router.post("/api/amber/calendar/finish", signedIn(finish));
  router.get("/amber/calendar/google/start", on(start));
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
  const state = await createConnectRequest(runtime.pool, {
    clientId: session.clientId,
    provider: provider.provider,
    appSessionId: session.id,
    encryptionKey: runtime.encryptionKey,
    now: runtime.now?.() ?? new Date(),
  });
  res.status(200).json({ url: `${receptionistConfig.publicBaseUrl}/amber/calendar/google/start?${new URLSearchParams({ state })}` });
}

const COOKIE_PATH = "/amber/calendar/google";
const COMPLETION_TTL_MS = 5 * 60_000;

const queryText = (req: express.Request, name: string) => (typeof req.query[name] === "string" ? String(req.query[name]) : "");

/** One cookie per request, so two attempts do not overwrite each other. */
const cookieName = (request: ConnectRequest) => `cal_${request.stateHash.slice(0, 16)}`;

function cookie(req: express.Request, name: string): string {
  for (const part of (req.header("cookie") ?? "").split(";")) {
    const [key, value] = part.trim().split("=");
    if (key === name) return value ?? "";
  }
  return "";
}

function setCookie(res: express.Response, name: string, value: string, seconds: number): void {
  res.setHeader("Set-Cookie", `${name}=${value}; Max-Age=${seconds}; Path=${COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax`);
}

function sameBrowser(req: express.Request, request: ConnectRequest): boolean {
  const sent = cookie(req, cookieName(request));
  if (!sent || !request.nonceHash) return false;
  return crypto.timingSafeEqual(Buffer.from(hashOf(sent)), Buffer.from(request.nonceHash));
}

function privatePage(res: express.Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function startAgain(res: express.Response): void {
  privatePage(res);
  sendParagraphs(res, 400, "Please start again from the app", [
    "This connection could not be completed in this browser. Open AI Call Assist and start connecting your calendar again.",
  ]);
}

function readRequest(req: express.Request, runtime: ReceptionistRuntime): Promise<ConnectRequest | undefined> {
  return readConnectRequest(runtime.pool, { state: queryText(req, "state"), provider: "google", encryptionKey: runtime.encryptionKey });
}

async function start(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const now = runtime.now?.() ?? new Date();
  const provider = providerFor("google", runtime.fetchImpl);
  const request = await readRequest(req, runtime);
  if (
    !provider ||
    !request ||
    request.used ||
    request.expiresAt.getTime() <= now.getTime() ||
    !(await appSessionValid(runtime.pool, request.appSessionId, request.clientId, now)) ||
    !(await calendarAllowed(runtime.pool, request.clientId))
  ) {
    return startAgain(res);
  }
  if (request.nonceHash) {
    if (!sameBrowser(req, request)) return startAgain(res);
  } else {
    const nonce = crypto.randomBytes(32).toString("base64url");
    if (!(await bindBrowser(runtime.pool, request.stateHash, hashOf(nonce)))) return startAgain(res);
    setCookie(res, cookieName(request), nonce, Math.floor((request.expiresAt.getTime() - now.getTime()) / 1000));
  }
  privatePage(res);
  res.redirect(302, provider.authorisationUrl({ redirectUri: redirectUri(), state: queryText(req, "state"), codeChallenge: request.codeChallenge }));
}

async function callback(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const now = runtime.now?.() ?? new Date();
  const request = await readRequest(req, runtime);
  // Checked before anything is used up, so a stranger's visit changes nothing.
  if (!request || !sameBrowser(req, request) || !(await appSessionValid(runtime.pool, request.appSessionId, request.clientId, now))) {
    return startAgain(res);
  }
  const done = (result: "pending" | "cancelled" | "denied" | "failed" | "expired", completion?: string) => {
    privatePage(res);
    res.redirect(302, `amber://calendar?${new URLSearchParams({ result, ...(completion ? { completion } : {}) })}`);
  };
  if (!(await useConnectRequest(runtime.pool, request.stateHash, now))) return done("expired");
  setCookie(res, cookieName(request), "", 0);
  const provider = providerFor("google", runtime.fetchImpl);
  if (!provider) return done("failed");
  if (queryText(req, "error")) return done(queryText(req, "error") === "access_denied" ? "cancelled" : "failed");
  if (!(await calendarAllowed(runtime.pool, request.clientId))) return done("failed");

  try {
    const signal = AbortSignal.timeout(HOUSEKEEPING_TIMEOUT_MS);
    const tokens = await provider.exchangeCode(
      { code: queryText(req, "code"), codeVerifier: request.codeVerifier, redirectUri: redirectUri() },
      signal,
    );
    if (!provider.requiredScopes.every((scope) => tokens.scopes.includes(scope))) {
      await provider.revoke(tokens.refreshToken ?? tokens.accessToken, signal).catch(() => undefined);
      return done("denied");
    }
    if (!tokens.refreshToken) return done("failed");
    const completion = crypto.randomBytes(32).toString("base64url");
    const held = await withTransaction(runtime.pool, async (db) => {
      await lockSchool(db, request.clientId);
      // Gone if the school disconnected, closed or was deleted while Google was answering.
      return db.query(
        `insert into calendar_pending_connections
           (completion_hash, client_id, provider, app_session_id, access_token_enc, refresh_token_enc, access_token_expires_at, scopes, expires_at)
         select $1, client_id, provider, app_session_id, $3, $4, $5, $6, $7
         from calendar_connect_requests where state_hash = $2`,
        [
          hashOf(completion),
          request.stateHash,
          encryptSecret(tokens.accessToken, runtime.encryptionKey),
          encryptSecret(tokens.refreshToken!, runtime.encryptionKey),
          tokens.expiresAt,
          tokens.scopes,
          new Date(now.getTime() + COMPLETION_TTL_MS),
        ],
      );
    });
    if (!held.rowCount) return done("failed");
    done("pending", completion);
  } catch (err) {
    console.error("[calendar] connect failed", errorCode(err));
    done("failed");
  }
}

type Pending = {
  provider: "google";
  access_token_enc: string;
  refresh_token_enc: string;
  access_token_expires_at: Date;
  scopes: string[];
};

async function finish(
  session: CompanionSession,
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const now = runtime.now?.() ?? new Date();
  const hash = hashOf(typeof req.body?.completion === "string" ? req.body.completion : "");
  // One statement: the right session takes it once; anyone else takes nothing.
  const claimed = await runtime.pool.query<Pending>(
    `update calendar_pending_connections set claimed_at = $4
     where completion_hash = $1 and client_id = $2 and app_session_id = $3 and claimed_at is null and expires_at > $4
     returning *`,
    [hash, session.clientId, session.id, now],
  );
  const pending = claimed.rows[0];
  const provider = pending && providerFor(pending.provider, runtime.fetchImpl);
  if (!pending || !provider) {
    res.status(403).json({ error: "Please start again from the app." });
    return;
  }
  const failed = async () => {
    await runtime.pool.query("delete from calendar_pending_connections where completion_hash = $1", [hash]);
    res.status(502).json({ error: "Google Calendar was not connected. Please start again from the app." });
  };
  try {
    const signal = AbortSignal.timeout(HOUSEKEEPING_TIMEOUT_MS);
    const accessTokenValue = decryptSecret(pending.access_token_enc, runtime.encryptionKey);
    const existing = await loadConnection(runtime.pool, session.clientId);
    const remembered = await runtime.pool.query<{ calendar_id: string }>(
      "select calendar_id from calendar_remembered_calendars where client_id = $1 and provider = $2 order by updated_at desc",
      [session.clientId, pending.provider],
    );
    const calendar = await provider.ensureDedicatedCalendar(
      accessTokenValue,
      [...(existing?.provider === pending.provider ? [existing.calendar_id] : []), ...remembered.rows.map((row) => row.calendar_id)],
      signal,
    );
    const saved = await withTransaction(runtime.pool, async (db) => {
      await lockSchool(db, session.clientId);
      // A disconnect, closure or deletion since the claim has removed the row.
      const still = await db.query("delete from calendar_pending_connections where completion_hash = $1", [hash]);
      if (!still.rowCount || !(await calendarAllowed(db, session.clientId)) || !(await appSessionValid(db, session.id, session.clientId, now))) {
        return false;
      }
      await db.query(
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
          session.clientId,
          pending.provider,
          calendar.accountLabel ?? null,
          calendar.id,
          calendar.name,
          pending.refresh_token_enc,
          pending.access_token_enc,
          pending.access_token_expires_at,
          pending.scopes,
        ],
      );
      await db.query(
        `insert into calendar_remembered_calendars (client_id, provider, calendar_id, account_label)
         values ($1, $2, $3, $4)
         on conflict (client_id, provider, calendar_id) do update set
           account_label = coalesce(excluded.account_label, calendar_remembered_calendars.account_label), updated_at = now()`,
        [session.clientId, pending.provider, calendar.id, calendar.accountLabel ?? null],
      );
      await db.query(
        `delete from calendar_remembered_calendars where client_id = $1 and (provider, calendar_id) not in
           (select provider, calendar_id from calendar_remembered_calendars where client_id = $1 order by updated_at desc limit 5)`,
        [session.clientId],
      );
      await db.query("insert into audit_log (actor, action, client_id, meta) values ('school', 'calendar_connected', $1, $2::jsonb)", [
        session.clientId,
        JSON.stringify({ provider: pending.provider }),
      ]);
      return true;
    });
    if (!saved) return await failed();
    // Revoking cancels the whole grant for an account, so only a different account's old grant is revoked.
    if (
      existing &&
      (existing.provider !== pending.provider ||
        (existing.account_label && calendar.accountLabel && existing.account_label !== calendar.accountLabel))
    ) {
      await revokeToken(existing, runtime.encryptionKey, runtime.fetchImpl);
    }
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error("[calendar] connect failed", errorCode(err));
    await failed();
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
