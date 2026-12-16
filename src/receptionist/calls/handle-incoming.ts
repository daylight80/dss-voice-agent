import type express from "express";
import { callerNumberFrom } from "../../caller-number.js";
import { verifyXaiWebhook } from "../../webhook-verify.js";
import { createRateLimiter } from "../../mirra-guard.js";
import { receptionistConfig } from "../config.js";
import { parseFacts } from "../clients/facts.js";
import { activeNumberForClient, getClient, latestApprovedScript } from "../clients/repo.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { acquireClientSlot, releaseClientSlot } from "./concurrency.js";
import { answerModeForClient } from "./usage.js";
import { shouldAnswerCaller } from "./answer.js";
import { hangupXaiCall } from "./hangup.js";
import { joinClientCall } from "./session.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let limiter: ReturnType<typeof createRateLimiter> | undefined;

export function resetReceptionistLimitsForTests(): void {
  limiter = undefined;
}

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

  const decision = rateLimiter().allow(clientId);
  if (!decision.ok) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    res.status(429).json({ error: "too many requests" });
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
  const activeNumber = number;

  const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
  let event: {
    type?: string;
    data?: { call_id?: string; sip_headers?: Array<{ name: string; value: string }> };
  };
  try {
    event = verifyXaiWebhook(rawBody, req.headers as Record<string, string | string[] | undefined>, number.webhookSecret) as typeof event;
  } catch {
    console.error("[receptionist] signature verification failed");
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

  const from = headerValue(event.data?.sip_headers, "from");
  const to = headerValue(event.data?.sip_headers, "to");
  const toNumber = callerNumberFrom(to);
  if (!toNumber || toNumber !== activeNumber.e164) {
    console.error("[receptionist] number mismatch", clientId);
    res.status(400).json({ error: "number mismatch" });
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

  const script = await latestApprovedScript(runtime.pool, clientId);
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
          toE164: activeNumber.e164,
          isTest: !live,
          limited,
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
  const hangup = runtime.hangup ?? ((id: string) => hangupXaiCall(id, runtime.fetchImpl));
  setImmediate(() => {
    void hangup(callId).catch((err: unknown) => {
      console.error("[receptionist] hangup failed", err instanceof Error ? err.message : "error");
    });
  });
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
