import { calendarForCall } from "../calendar/call.js";
import type express from "express";
import { callerNumberFrom } from "../../caller-number.js";
import { verifyXaiWebhook } from "../../webhook-verify.js";
import { createRateLimiter } from "../../mirra-guard.js";
import { receptionistConfig } from "../config.js";
import { decryptSecret } from "../db/crypto.js";
import { parseFacts } from "../clients/facts.js";
import { activeNumberForClient, getClient, latestApprovedScript, latestDraftScript } from "../clients/repo.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { acquireClientSlot, releaseClientSlot } from "./concurrency.js";
import { answerModeForClient } from "./usage.js";
import { shouldAnswerCaller } from "./answer.js";
import { hangupWithoutSession, hangupXaiCall, resetHangupsForTests, type Hangup } from "../../hangup.js";
import { joinClientCall } from "./session.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let limiter: ReturnType<typeof createRateLimiter> | undefined;

export function resetReceptionistLimitsForTests(): void {
  limiter = undefined;
  resetHangupsForTests();
}

type IncomingEvent = {
  type?: string;
  data?: { call_id?: string; sip_headers?: Array<{ name: string; value: string }> };
};

/**
 * POST /webhooks/xai/incoming/:clientId
 * The tenant is the URL. A bad signature is 401, an unknown id is 404 with no detail.
 */
export async function handleClientIncoming(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const clientId = String(req.params.clientId ?? "");
  if (!UUID.test(clientId)) {
    res.status(404).json({ error: "not found" });
    return;
  }

  const client = await getClient(runtime.pool, clientId);
  if (!client) {
    res.status(404).json({ error: "not found" });
    return;
  }

  let number: Awaited<ReturnType<typeof activeNumberForClient>>;
  try {
    number = await activeNumberForClient(runtime.pool, clientId, runtime.encryptionKey);
  } catch {
    console.error("[receptionist] could not read webhook secret");
    res.status(500).json({ error: "internal error" });
    return;
  }
  if (!number?.webhookSecret) {
    res.status(404).json({ error: "not found" });
    return;
  }

  const event = verifyIncoming(req, res, number.webhookSecret);
  if (!event || !withinRate(res, clientId)) return;
  await dispatchIncoming(req, res, runtime, clientId, number.e164, event);
}

/**
 * POST /webhooks/xai/pool/:poolId
 * The number is wired once. The school using it can change without rewiring xAI.
 */
export async function handlePoolIncoming(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const poolId = String(req.params.poolId ?? "");
  if (!UUID.test(poolId)) {
    res.status(404).json({ error: "not found" });
    return;
  }

  const pooled = await runtime.pool.query<{
    id: string;
    e164: string;
    state: string;
    xai_webhook_secret_enc: string | null;
  }>("select id, e164, state, xai_webhook_secret_enc from number_pool where id = $1", [poolId]);
  const row = pooled.rows[0];
  if (!row?.xai_webhook_secret_enc) {
    res.status(404).json({ error: "not found" });
    return;
  }

  let secret: string;
  try {
    secret = decryptSecret(row.xai_webhook_secret_enc, runtime.encryptionKey);
  } catch {
    console.error("[receptionist] could not read pool webhook secret");
    res.status(500).json({ error: "internal error" });
    return;
  }

  const event = verifyIncoming(req, res, secret);
  if (!event || !withinRate(res, `pool:${poolId}`)) return;

  const assigned = await runtime.pool.query<{ client_id: string; e164: string }>(
    `select client_id, e164 from client_numbers
     where pool_id = $1 and status = 'active'
     order by created_at desc
     limit 1`,
    [poolId],
  );
  const current = assigned.rows[0];
  if (!current || row.state !== "assigned") {
    await hangupUnassigned(res, runtime, event);
    return;
  }

  await dispatchIncoming(req, res, runtime, current.client_id, current.e164, event);
}

/** Counted only after the signature is checked, so forged notices cannot use up a school's allowance. */
function withinRate(res: express.Response, key: string): boolean {
  const decision = rateLimiter().allow(key);
  if (decision.ok) return true;
  res.setHeader("Retry-After", String(decision.retryAfterSeconds));
  res.status(429).json({ error: "too many requests" });
  return false;
}

function verifyIncoming(req: express.Request, res: express.Response, secret: string): IncomingEvent | undefined {
  const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
  try {
    return verifyXaiWebhook(rawBody, req.headers as Record<string, string | string[] | undefined>, secret) as IncomingEvent;
  } catch {
    console.error("[receptionist] signature verification failed");
    res.status(401).json({ error: "invalid signature" });
    return undefined;
  }
}

async function hangupUnassigned(res: express.Response, runtime: ReceptionistRuntime, event: IncomingEvent): Promise<void> {
  if (event?.type !== "realtime.call.incoming") {
    res.status(200).json({ ignored: true });
    return;
  }
  const callId = event.data?.call_id;
  if (!callId) {
    res.status(400).json({ error: "missing data.call_id" });
    return;
  }
  acknowledge(res, callId);
  scheduleHangup(callId, runtime);
}

async function dispatchIncoming(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
  clientId: string,
  expectedE164: string,
  event: IncomingEvent,
): Promise<void> {
  if (event?.type !== "realtime.call.incoming") {
    res.status(200).json({ ignored: true });
    return;
  }

  const callId = event.data?.call_id;
  if (!callId) {
    res.status(400).json({ error: "missing data.call_id" });
    return;
  }

  const from = headerValue(event.data?.sip_headers, "from");
  const to = headerValue(event.data?.sip_headers, "to");
  const toNumber = callerNumberFrom(to);
  if (!toNumber || toNumber !== expectedE164) {
    console.error("[receptionist] number mismatch", clientId);
    res.status(400).json({ error: "number mismatch" });
    return;
  }

  const client = await getClient(runtime.pool, clientId);
  if (!client) {
    acknowledge(res, callId);
    scheduleHangup(callId, runtime);
    return;
  }

  const caller = callerNumberFrom(from);
  const testCaller = isTestCaller(caller);
  const now = runtime.now?.() ?? new Date();
  if (!shouldAnswerCaller(client, testCaller, now)) {
    acknowledge(res, callId);
    scheduleHangup(callId, runtime);
    return;
  }

  const parsed = parseFacts(client.facts, {
    reservedNames: receptionistConfig.reservedAssistantNames,
    verifyOwnership: receptionistConfig.verifyTransferNumber,
  });
  if (!parsed.ok) {
    console.error("[receptionist] stored facts failed validation", clientId);
    acknowledge(res, callId);
    scheduleHangup(callId, runtime);
    return;
  }

  // Grant rings a school before approving it, so that one caller hears the draft.
  const preApproval = testCaller && client.status === "awaiting_approval" && !client.approved_at;
  const script = await (preApproval ? latestDraftScript : latestApprovedScript)(runtime.pool, clientId);
  if (!script) {
    console.error("[receptionist] no approved script", clientId);
    acknowledge(res, callId);
    scheduleHangup(callId, runtime);
    return;
  }

  const live = client.status === "active" || client.status === "payment_failed" || client.status === "cancelling";
  const limited = live && (await answerModeForClient(runtime.pool, client, now)) === "limited";
  if (limited) console.log("[receptionist] short script", clientId);

  if (!acquireClientSlot(clientId, receptionistConfig.maxConcurrentCallsPerClient)) {
    console.error("[receptionist] concurrent call limit", clientId);
    acknowledge(res, callId);
    scheduleHangup(callId, runtime);
    return;
  }

  const calendar =
    live && !limited && !preApproval
      ? await calendarForCall(runtime.pool, clientId, { encryptionKey: runtime.encryptionKey, fetchImpl: runtime.fetchImpl })
      : undefined;

  acknowledge(res, callId);
  setImmediate(() => {
    try {
      const joined = joinClientCall(
        { callId, from, to },
        {
          pool: runtime.pool,
          client,
          facts: parsed.facts,
          script,
          toE164: expectedE164,
          isTest: !live,
          limited,
          preApproval,
          calendar,
          connect: runtime.connect,
          now: runtime.now,
          fetchImpl: runtime.fetchImpl,
          summarise: runtime.summarise,
          encryptionKey: runtime.encryptionKey,
        },
      );
      if (!joined) releaseClientSlot(clientId);
    } catch (err) {
      releaseClientSlot(clientId);
      console.error("[receptionist] failed to join call", err instanceof Error ? err.message : "error");
    }
  });
}

function acknowledge(res: express.Response, callId: string): void {
  res.status(200).json({ ok: true, call_id: callId });
}

function scheduleHangup(callId: string, runtime: ReceptionistRuntime): void {
  const hangup: Hangup = runtime.hangup ?? ((id, info) => hangupXaiCall(id, runtime.fetchImpl, info));
  // After the response, so retries never delay the webhook.
  setImmediate(() => void hangupWithoutSession(callId, hangup));
}

function isTestCaller(caller: string | undefined): boolean {
  if (!caller) return false;
  if (receptionistConfig.twilioTestCallerNumber && caller === receptionistConfig.twilioTestCallerNumber) return true;
  return receptionistConfig.testAllowedNumbers.includes(caller);
}

function headerValue(
  headers: Array<{ name: string; value: string }> | undefined,
  name: string,
): string | undefined {
  return headers?.find((header) => header.name.toLowerCase() === name)?.value;
}

function rateLimiter(): ReturnType<typeof createRateLimiter> {
  limiter ??= createRateLimiter([
    { windowMs: 60_000, max: receptionistConfig.clientWebhookRatePerMinute },
  ]);
  return limiter;
}
