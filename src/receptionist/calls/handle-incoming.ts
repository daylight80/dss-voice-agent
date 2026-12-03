/**
 * POST /webhooks/xai/incoming/:clientId. The URL picks the client because
 * each number has its own signing secret; the number called is then checked.
 */

import { createRateLimiter } from "../../mirra-guard.js";
import type express from "express";
import { callerNumberFrom } from "../../caller-number.js";
import { verifyXaiWebhook } from "../../webhook-verify.js";
import * as repo from "../clients/repo.js";
import type { ReceptionistCallConfig } from "../config.js";
import { capModeFor, joinClientCall, type SessionDeps } from "./session.js";
import { balance } from "./usage.js";

export type IncomingDeps = Omit<SessionDeps, "maxCallSeconds" | "capBehaviour"> & {
  encryptionKey: Buffer;
  calls: ReceptionistCallConfig;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A client in a failed payment keeps service until paused, and one cancelling has paid to the period end.
const LIVE: ReadonlySet<repo.ClientStatus> = new Set(["active", "cancelling", "payment_failed"]);
const TESTING: ReadonlySet<repo.ClientStatus> = new Set(["provisioning", "testing", "awaiting_approval"]);

type IncomingEvent = {
  type?: string;
  data?: { call_id?: string; sip_headers?: Array<{ name: string; value: string }> };
};

export function createIncomingHandler(deps: IncomingDeps): express.RequestHandler {
  /** Call ids in progress for each client. shortcut: per process; move to the database if there is ever more than one instance. */
  const live = new Map<string, Set<string>>();
  // Counted only once the signature has passed, so junk cannot use up a school's allowance of calls.
  const limiter = createRateLimiter([{ windowMs: 60_000, max: 30 }]);
  const now = deps.now ?? (() => new Date());

  const handle = async (req: express.Request, res: express.Response): Promise<void> => {
    const clientId = String(req.params.clientId);
    const client = UUID.test(clientId) ? await repo.findCalledClient(deps.pool, clientId, deps.encryptionKey) : undefined;
    if (!client) {
      res.status(404).json({ error: "not found" });
      return;
    }

    const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
    let event: IncomingEvent;
    try {
      if (!rawBody) throw new Error("empty body");
      event = verifyXaiWebhook(rawBody, req.headers, client.webhookSecret) as IncomingEvent;
    } catch {
      console.error(`[client ${client.id}] webhook signature verification failed`);
      res.status(401).json({ error: "invalid signature" });
      return;
    }

    if (event?.type !== "realtime.call.incoming") {
      res.status(200).json({ ignored: true });
      return;
    }
    const callId = event.data?.call_id;
    if (!callId) {
      res.status(400).json({ error: "missing data.call_id" });
      return;
    }
    const header = (name: string) => event.data?.sip_headers?.find((h) => h.name.toLowerCase() === name)?.value;
    const from = header("from");
    const to = header("to");
    if (callerNumberFrom(to) !== client.number) {
      console.error(`[client ${client.id}] number mismatch`);
      res.status(400).json({ error: "number mismatch" });
      return;
    }

    if (!limiter.allow(client.id).ok) {
      res.status(429).json({ error: "too many requests" });
      return;
    }

    const active = live.get(client.id) ?? new Set<string>();
    live.set(client.id, active);
    // A repeat delivery of a call in progress must neither join twice nor hang it up.
    if (active.has(callId)) {
      res.status(200).json({ ok: true, call_id: callId });
      return;
    }

    const refuse = (reason: string) => {
      console.log(`[client ${client.id}] not answering: ${reason}`);
      res.status(200).json({ ok: true, answered: false });
      deps.xai.hangup(callId).catch((err: unknown) => {
        console.error(`[client ${client.id}] hangup failed`, (err as Error).message);
      });
    };

    const caller = callerNumberFrom(from);
    const isTest = !LIVE.has(client.status);
    if (isTest && !(TESTING.has(client.status) && caller && deps.calls.testNumbers.has(caller))) {
      refuse(`status ${client.status}`);
      return;
    }
    if (active.size >= deps.calls.maxConcurrentCalls) {
      refuse("too many calls at once");
      return;
    }
    // Reserve before the first await below, so two calls cannot both take the last place.
    active.add(callId);
    let joined = false;
    try {
      const script = await repo.latestScript(deps.pool, client.id, !isTest);
      if (!script) {
        refuse("no script to use");
        return;
      }
      const startedAt = now();
      const capped =
        !isTest && (await balance(deps.pool, client.id, startedAt)).capped
          ? await capModeFor(deps.pool, client, script, deps.calls.capBehaviour, startedAt)
          : undefined;
      const callRowId = await repo.startCall(deps.pool, {
        clientId: client.id,
        xaiCallId: callId,
        from: caller,
        to: client.number,
        isTest,
        startedAt,
        retentionDays: client.retentionDays,
      });
      if (!callRowId) {
        res.status(200).json({ ok: true, call_id: callId });
        return;
      }
      res.status(200).json({ ok: true, call_id: callId });
      const ws = joinClientCall(
        { meta: { callId, from, to }, client, script, callRowId, isTest, startedAt, capped },
        { ...deps, maxCallSeconds: deps.calls.maxCallSeconds, capBehaviour: deps.calls.capBehaviour },
      );
      if (ws) {
        joined = true;
        ws.on("close", () => active.delete(callId));
      }
    } finally {
      if (!joined) active.delete(callId);
    }
  };

  return (req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error("[client webhook] failed", (err as Error).message);
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    });
  };
}
