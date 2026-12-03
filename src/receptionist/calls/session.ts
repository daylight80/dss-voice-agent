/**
 * One call on a client's number: their script, their tools, their rows.
 * Socket handling is shared with the DSS line (src/call-session.ts).
 */

import type WebSocket from "ws";
import { callerNameFromTools, outcomeFor, type CapturedTool, type summariseTranscript } from "../../call-summary.js";
import { runCallSession, type IncomingCallMeta, type JoinOptions } from "../../call-session.js";
import { callerMemoryLine, firstName, type CallerMemory } from "../../caller-memory.js";
import { callerNumberFrom, callerNumberLine } from "../../caller-number.js";
import { durationSeconds } from "../../london-time.js";
import { cleanText, factsSchema, isAllowedTransferNumber, isOpen, type Facts } from "../clients/facts.js";
import * as repo from "../clients/repo.js";
import type { CapBehaviour } from "../config.js";
import type { Pool } from "../db/pool.js";
import { emailFinishedCall, postToDualControl } from "../leads/save.js";
import { CAPPED_INSTRUCTIONS, cappedGreeting, greetingInstructions } from "../script/render.js";
import { CLIENT_TOOLS } from "./tools.js";
import { billableMinutes, recordCall, sendUsageAlerts, type SendEmail } from "./usage.js";

/** Longest a past-the-cap call may last. */
const CAPPED_SECONDS = { message_only: 90, transfer: 90, voicemail_hangup: 25 };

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
  /** Set when the minutes are used up. */
  capped?: CapBehaviour;
};

export type SessionDeps = {
  pool: Pool;
  xai: XaiCalls;
  maxCallSeconds: number;
  capBehaviour: CapBehaviour;
  sendEmail: SendEmail;
  topupOffer?: Parameters<typeof sendUsageAlerts>[2]["topupOffer"];
  now?: () => Date;
  connect?: JoinOptions["connect"];
  /** Lets set-up check a test call as soon as it ends. */
  onTestCallEnd?: (clientId: string) => void;
  encryptionKey: Buffer;
  dualControlBase?: string;
  fetchImpl?: typeof fetch;
  /** Absent: no summary is written, and only calls with an enquiry are emailed. */
  summarise?: typeof summariseTranscript;
};

/** A value the model sent: a bounded single line, or nothing. */
function arg(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  return cleanText(value).slice(0, max) || undefined;
}

/** The client's own number, if a call can be put through to it now. Never a number the model or caller supplied. */
async function transferTarget(
  pool: Pool,
  client: repo.CalledClient,
  facts: Facts,
  at: Date,
): Promise<string | undefined> {
  const target = client.transferNumber;
  if (!target || !isOpen(facts.hours, at) || !isAllowedTransferNumber(target)) return undefined;
  return (await repo.isOwnNumber(pool, target)) ? undefined : target;
}

/** A transfer at the cap that cannot happen now takes a message instead. */
export async function capModeFor(
  pool: Pool,
  client: repo.CalledClient,
  script: repo.StoredScript,
  behaviour: CapBehaviour,
  at: Date,
): Promise<CapBehaviour> {
  if (behaviour !== "transfer") return behaviour;
  const target = await transferTarget(pool, client, factsSchema.parse(script.facts), at);
  return target ? "transfer" : "message_only";
}

export function joinClientCall(call: ClientCall, deps: SessionDeps): WebSocket | undefined {
  const { meta, client, script, callRowId, isTest, startedAt } = call;
  const { pool, xai } = deps;
  const now = deps.now ?? (() => new Date());
  const callerNumber = callerNumberFrom(meta.from);
  const facts = factsSchema.parse(script.facts);
  const canTransfer = () => transferTarget(pool, client, facts, now());
  // Changes if a transfer at the cap is refused: the call then takes a message.
  let capped = call.capped;
  let transferredAtCap = false;
  const log = (message: string, err?: unknown) =>
    console.error(`[client call ${meta.callId}] ${message}`, err instanceof Error ? err.message : "");

  const instructions = (memory: CallerMemory | undefined) => {
    const extras: string[] = [];
    if (callerNumber) extras.push(callerNumberLine(callerNumber));
    if (callerNumber && memory) extras.push(callerMemoryLine(memory.name, new Date(memory.calledAt)));
    return [capped ? CAPPED_INSTRUCTIONS[capped] : script.instructions, ...extras].join("\n\n");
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
      const leadId = await repo.saveLead(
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
          // Emailed when the call ends. This is the fallback if that never happens.
          emailDueAt: new Date(now().getTime() + (deps.maxCallSeconds + 120) * 1000),
        },
        now(),
      );
      // Not waited for: the caller is on the line. A test call sends nothing.
      if (!isTest) {
        void postToDualControl(deps, leadId).catch((err: unknown) => log("could not record the DualControl result", err));
      }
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
    const target = await canTransfer();
    if (!target) return { ok: false, message_for_caller: takeMessage };
    const status = await xai.refer(meta.callId, `tel:${target}`);
    return status === 200
      ? { ok: true, transferred: true, message_for_caller: "You may briefly confirm they are being connected." }
      : { ok: false, transferred: false, message_for_caller: takeMessage };
  };

  const ws = runCallSession(
    meta,
    {
      voice: client.voice,
      tools:
        capped === "voicemail_hangup" || capped === "transfer"
          ? []
          : capped
            ? CLIENT_TOOLS.filter((t) => t.name === "leave_message")
            : CLIENT_TOOLS,
      keyterms: script.keyterms,
      instructions,
      greeting: (memory, at) =>
        greetingInstructions(
          capped ? cappedGreeting(script.greeting, capped) : script.greeting,
          at,
          memory && firstName(cleanText(memory.name).replace(/"/g, "")),
        ),
      lookupMemory: (e164) => repo.recallCaller(pool, client.id, e164, client.retentionDays),
      runTool: async (name, args) => {
        // A capped call may only take a message, whatever the model asks for.
        if (capped && !(capped === "message_only" && name === "leave_message")) {
          return { ok: false, message_for_caller: takeMessage };
        }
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
        const outcome = transferredAtCap ? "Transferred" : clientOutcome(tools);
        const written = call.capped ? `At the minute cap; ${outcome}` : outcome;
        const transcript = lines.map((line) => line.replace(/^Amber: /, () => `${client.assistantName}: `));
        await recordCall(
          pool,
          { clientId: client.id, callRowId, startedAt, capped: Boolean(call.capped) },
          {
            endedAt,
            durationSeconds: seconds,
            billableMinutes: billableMinutes(seconds, isTest),
            outcome: written,
            transcript,
          },
        );
        if (isTest) deps.onTestCallEnd?.(client.id);
        if (!isTest) {
          await sendUsageAlerts(pool, client.id, { at: startedAt, capBehaviour: deps.capBehaviour, send: deps.sendEmail, topupOffer: deps.topupOffer })
            .catch((err: unknown) => log("could not send the usage alert", err));
        }
        const name = arg(callerNameFromTools(tools), 60);
        if (!isTest && callerNumber && name) {
          await repo.rememberCaller(pool, client.id, callerNumber, name, endedAt);
        }
        // Last, as writing the summary can take a while.
        if (!isTest) {
          await emailFinishedCall(deps, {
            clientId: client.id, callRowId, callerNumber, callerName: name, startedAt, endedAt,
            outcome: written, lines: transcript, tools, facts: script.facts,
          }).catch((err: unknown) => log("could not send the call email", err));
        }
      },
    },
    { connect: deps.connect, now },
  );
  if (!ws) return undefined;

  if (call.capped === "transfer") {
    let tried = false;
    ws.on("message", (data) => {
      // shortcut: acts when the opening line has been generated, not when it has finished playing.
      if (tried || !String(data).includes('"response.done"')) return;
      tried = true;
      void (async () => {
        const target = await canTransfer();
        if (target && (await xai.refer(meta.callId, `tel:${target}`)) === 200) {
          transferredAtCap = true;
          return;
        }
        throw new Error("transfer refused");
      })().catch((err: unknown) => {
        log("could not transfer; taking a message", err);
        capped = "message_only";
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              instructions: instructions(undefined),
              tools: CLIENT_TOOLS.filter((t) => t.name === "leave_message"),
            },
          }),
        );
        ws.send(JSON.stringify({ type: "response.create" }));
      });
    });
  }

  const seconds = call.capped ? Math.min(CAPPED_SECONDS[call.capped], deps.maxCallSeconds) : deps.maxCallSeconds;
  const timer = setTimeout(() => {
    log("longest call length reached; hanging up");
    xai
      .hangup(meta.callId)
      .catch((err: unknown) => log("hangup failed", err))
      .finally(() => ws.close());
  }, seconds * 1000);
  timer.unref();
  ws.on("close", () => clearTimeout(timer));
  return ws;
}

function clientOutcome(tools: CapturedTool[]): string {
  const base = outcomeFor(tools);
  if (!tools.some((tool) => tool.name === "transfer_call" && tool.result.transferred === true)) return base;
  return base === "None" ? "Transferred" : `${base}; Transferred`;
}
