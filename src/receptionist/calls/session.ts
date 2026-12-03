/**
 * One call on a client's number: their script, their tools, their rows.
 * Socket handling is shared with the DSS line (src/call-session.ts).
 */

import type WebSocket from "ws";
import { callerNameFromTools, outcomeFor, type CapturedTool } from "../../call-summary.js";
import { runCallSession, type IncomingCallMeta, type JoinOptions } from "../../call-session.js";
import { callerMemoryLine, firstName, type CallerMemory } from "../../caller-memory.js";
import { callerNumberFrom, callerNumberLine } from "../../caller-number.js";
import { durationSeconds } from "../../london-time.js";
import { cleanText, factsSchema, isAllowedTransferNumber, isOpen } from "../clients/facts.js";
import * as repo from "../clients/repo.js";
import type { Pool } from "../db/pool.js";
import { greetingInstructions } from "../script/render.js";
import { CLIENT_TOOLS } from "./tools.js";

/** The two xAI call actions, so tests never touch the network. */
export type XaiCalls = {
  hangup: (callId: string) => Promise<void>;
  refer: (callId: string, targetUri: string) => Promise<number>;
};

export function xaiCalls(apiKey: () => string): XaiCalls {
  const post = (callId: string, action: string, body?: unknown) =>
    fetch(`https://api.x.ai/v1/realtime/calls/${encodeURIComponent(callId)}/${action}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  return {
    hangup: async (callId) => {
      const res = await post(callId, "hangup");
      if (!res.ok) throw new Error(`hangup returned ${res.status}`);
    },
    refer: async (callId, targetUri) => (await post(callId, "refer", { target_uri: targetUri })).status,
  };
}

export type ClientCall = {
  meta: IncomingCallMeta;
  client: repo.CalledClient;
  script: repo.StoredScript;
  callRowId: string;
  isTest: boolean;
  startedAt: Date;
};

export type SessionDeps = {
  pool: Pool;
  xai: XaiCalls;
  maxCallSeconds: number;
  now?: () => Date;
  connect?: JoinOptions["connect"];
};

/** A value the model sent: a bounded single line, or nothing. */
function arg(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  return cleanText(value).slice(0, max) || undefined;
}

export function joinClientCall(call: ClientCall, deps: SessionDeps): WebSocket | undefined {
  const { meta, client, script, callRowId, isTest, startedAt } = call;
  const { pool, xai } = deps;
  const now = deps.now ?? (() => new Date());
  const callerNumber = callerNumberFrom(meta.from);
  const facts = factsSchema.parse(script.facts);
  const log = (message: string, err?: unknown) =>
    console.error(`[client call ${meta.callId}] ${message}`, err instanceof Error ? err.message : "");

  const instructions = (memory: CallerMemory | undefined) => {
    const extras: string[] = [];
    if (callerNumber) extras.push(callerNumberLine(callerNumber));
    if (callerNumber && memory) extras.push(callerMemoryLine(memory.name, new Date(memory.calledAt)));
    return [script.instructions, ...extras].join("\n\n");
  };

  const save = async (type: "lead" | "callback" | "message", args: Record<string, unknown>) => {
    const details: Record<string, string | boolean> = {
      consent_to_contact: args.consent_to_contact === true,
    };
    for (const key of ["area", "lesson_type", "preferred_time", "message", "notes"]) {
      const value = arg(args[key], 1000);
      if (value) details[key] = value;
    }
    try {
      await repo.saveLead(
        pool,
        {
          clientId: client.id,
          callRowId,
          type,
          isTest,
          name: arg(args.name, 100),
          phone: arg(args.phone, 30),
          email: arg(args.email, 254),
          details,
          retentionDays: client.retentionDays,
        },
        now(),
      );
    } catch (err) {
      log("could not save the enquiry", err);
      return {
        ok: false,
        message_for_caller: "Apologise: the details could not be saved. Ask them to try again later.",
      };
    }
    return { ok: true, message_for_caller: "Saved. Tell the caller the school will be in touch." };
  };

  const takeMessage = "Apologise and offer to take a message or book a callback instead.";

  const transfer = async () => {
    if (!isOpen(facts.hours, now())) {
      return { ok: false, closed: true, message_for_caller: `The office is closed. ${takeMessage}` };
    }
    // Only ever the client's own number, never one the model or caller supplied.
    const target = client.transferNumber;
    if (!target || !isAllowedTransferNumber(target) || (await repo.isOwnNumber(pool, target))) {
      return { ok: false, message_for_caller: takeMessage };
    }
    const status = await xai.refer(meta.callId, `tel:${target}`);
    return status === 200
      ? { ok: true, transferred: true, message_for_caller: "You may briefly confirm they are being connected." }
      : { ok: false, transferred: false, message_for_caller: takeMessage };
  };

  const ws = runCallSession(
    meta,
    {
      voice: client.voice,
      tools: CLIENT_TOOLS,
      keyterms: script.keyterms,
      instructions,
      greeting: (memory, at) =>
        greetingInstructions(script.greeting, at, memory && firstName(cleanText(memory.name).replace(/"/g, ""))),
      lookupMemory: (e164) => repo.recallCaller(pool, client.id, e164, client.retentionDays),
      runTool: async (name, args) => {
        switch (name) {
          case "save_lead":
            return save("lead", args);
          case "book_callback":
            return save("callback", args);
          case "leave_message":
            return save("message", args);
          case "transfer_call":
            return transfer();
          default:
            return { ok: false, error: `Unknown tool: ${name}` };
        }
      },
      onEnd: async ({ endedAt, lines, tools }) => {
        const seconds = durationSeconds(startedAt, endedAt);
        await repo.finishCall(pool, client.id, callRowId, {
          endedAt,
          durationSeconds: seconds,
          billableMinutes: isTest ? 0 : Math.ceil(seconds / 60),
          outcome: clientOutcome(tools),
          transcript: lines.map((line) => line.replace(/^Amber: /, () => `${client.assistantName}: `)),
        });
        const name = arg(callerNameFromTools(tools), 60);
        if (!isTest && callerNumber && name) {
          await repo.rememberCaller(pool, client.id, callerNumber, name, endedAt);
        }
      },
    },
    { connect: deps.connect, now },
  );
  if (!ws) return undefined;

  const timer = setTimeout(() => {
    log("longest call length reached; hanging up");
    xai
      .hangup(meta.callId)
      .catch((err: unknown) => log("hangup failed", err))
      .finally(() => ws.close());
  }, deps.maxCallSeconds * 1000);
  timer.unref();
  ws.on("close", () => clearTimeout(timer));
  return ws;
}

function clientOutcome(tools: CapturedTool[]): string {
  const base = outcomeFor(tools);
  if (!tools.some((tool) => tool.name === "transfer_call" && tool.result.transferred === true)) return base;
  return base === "None" ? "Transferred" : `${base}; Transferred`;
}
