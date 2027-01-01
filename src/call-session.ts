import WebSocket from "ws";
import { config } from "./config.js";
import { AMBER_TOOLS } from "./tools.js";
import { notifyGrant, persistRecord, type LeadRecord } from "./notify.js";
import { callerNumberFrom, resolveToolPhone } from "./caller-number.js";
import { lookupCallerMemory, type CallerMemory } from "./caller-memory.js";
import { buildCallInstructions, buildGreetingInstructions } from "./call-context.js";
import { TranscriptLog } from "./transcript.js";
import {
  hurrySummaries,
  publishCallSummary,
  type CallSummaryOptions,
  type CapturedTool,
  type CallSummaryRecord,
} from "./call-summary.js";
import { officeAssessment } from "./opening-hours.js";
import { selectVoiceClient, type VoiceClientId } from "./voice-client.js";
import { buildFormulaJonGreeting, buildFormulaJonInstructions, FORMULA_JON_KEYTERMS, FORMULA_JON_SUMMARY_SYSTEM } from "./formula-jon-prompt.js";
import { FORMULA_JON_TOOLS } from "./formula-jon-tools.js";
import { CallTiming } from "./call-timing.js";
import { voiceReasoning } from "./voice-reasoning.js";
import { finishFormulaJonCall, formulaJonCallEmail, hangupFormulaJonCall, handleFormulaJonTool } from "./formula-jon-call.js";
import { CLOSE_WAIT_MS, hangupSession, type Hangup } from "./hangup.js";
import { FORMULA_JON_CALLS_FILE, FORMULA_JON_LEADS_FILE, FORMULA_JON_NAMES_FILE } from "./formula-jon-store.js";

export type IncomingCallMeta = {
  callId: string;
  from?: string;
  to?: string;
};

/**
 * A per-school call. When this is omitted, joinCall is the DSS or Formula Jon
 * path and behaves as before.
 */
export type ClientCallProfile = {
  speakerLabel: string;
  voice: string;
  tools: readonly unknown[];
  keyterms: readonly string[];
  replace: Record<string, string>;
  buildInstructions: (input: { callerNumber?: string; memory?: CallerMemory; now: Date }) => string;
  buildGreeting: (memory: CallerMemory | undefined, now: Date) => string;
  lookupMemory: (e164: string) => Promise<CallerMemory | undefined>;
  handleTool: (input: {
    name: string;
    args: Record<string, unknown>;
    callerNumber?: string;
    now: Date;
  }) => Promise<Record<string, unknown>>;
  onClose: (input: {
    startedAt: Date;
    endedAt: Date;
    lines: string[];
    tools: CapturedTool[];
    callerNumber?: string;
  }) => Promise<void>;
  /** Called once when this call owns the summary. */
  onEnded?: () => void;
  /** Called after the duplicate guard accepts the call, before the socket opens. */
  start?: (callerNumber?: string) => void;
  /**
   * Called each time a spoken turn is complete, with every line so far. It must never
   * hold up or break the call: errors are caught and logged here.
   */
  onTurn?: (input: { lines: string[]; callerNumber?: string }) => void;
  /** Hands the profile a way to speak to the caller. say throws if the socket is not open. */
  onLive?: (controls: { say: (instructions: string) => void }) => void;
  maxCallSeconds?: number;
  hangup?: Hangup;
};

/** The hang-up side of one session. */
type Ending = {
  started: () => boolean;
  /** Starts the sequence once; later requests reuse it. It runs in the background. */
  start: (reason: string, send: Hangup | undefined, onFallback?: () => void) => void;
};

export type JoinOptions = {
  /** Test hook. Production opens the xAI realtime socket for this call. */
  connect?: (url: string) => WebSocket;
  /** Test hook. Defaults to the current time. */
  now?: () => Date;
  /** Test hook. Defaults to a short scan of DATA_DIR that never blocks the greeting. */
  lookupMemory?: (e164: string) => Promise<CallerMemory | undefined>;
  /** Formula Jon only: copies the finished call elsewhere. */
  afterFormulaJonCall?: (input: { record: CallSummaryRecord; tools: CapturedTool[]; assistantName: string }) => Promise<void>;
  /** Per-school call. Omitted for Driving School Solutions and Formula Jon. */
  profile?: ClientCallProfile;
  /** Test hook. Milliseconds for reply timing; defaults to performance.now(). */
  monotonic?: () => number;
};

const activeCalls = new Set<string>();
const summarisedCalls = new Set<string>();
/** Calls that have hung up but are still saving their summary. */
let savingCalls = 0;
/** School and Formula Jon calls in progress, and how to end each one before a restart. */
const endBeforeRestart = new Map<string, () => void>();

export function callsInProgress(): number {
  return activeCalls.size + savingCalls;
}

/** For shutdown: wait until no call is running or saving, or the time is up. */
export async function waitForCalls(timeoutMs: number, stepMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (callsInProgress() > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

/**
 * For a planned restart. Calls get graceMs to finish by themselves. Those still running are then ended,
 * so the end-of-call work (DualControl, email) happens before the process stops.
 */
export async function endCallsForShutdown(graceMs = 10_000, limitMs = 25_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  hurrySummaries();
  await waitForCalls(graceMs);
  for (const end of [...endBeforeRestart.values()]) end();
  await waitForCalls(Math.max(0, deadline - Date.now()));
}

function beginCall(callId: string): boolean {
  if (activeCalls.has(callId) || summarisedCalls.has(callId)) return false;
  activeCalls.add(callId);
  return true;
}

function releaseCall(callId: string): void {
  activeCalls.delete(callId);
}

/** Returns true the first time this call is allowed to send its summary. */
function claimCallSummary(callId: string): boolean {
  if (summarisedCalls.has(callId)) return false;
  summarisedCalls.add(callId);
  activeCalls.delete(callId);
  if (summarisedCalls.size > 5000) {
    const oldest = summarisedCalls.values().next().value;
    if (oldest) summarisedCalls.delete(oldest);
  }
  return true;
}

const KEYTERMS = [
  "Driving School Solutions",
  "DualControl",
  "ADI",
  "Grant Robery",
  "Amber",
  "Google Business Profile",
];

function sessionUpdate(instructions: string, mode: VoiceClientId | "client", profile?: ClientCallProfile) {
  if (mode === "client") {
    if (!profile) throw new Error("Client call is missing its profile");
    return {
      type: "session.update",
      session: {
        voice: profile.voice,
        instructions,
        turn_detection: { type: "server_vad" },
        tools: profile.tools,
        audio: {
          input: {
            transcription: {
              model: "grok-transcribe",
              language_hint: "en",
              keyterms: profile.keyterms,
            },
          },
        },
        replace: profile.replace,
      },
    };
  }

  if (mode === "formula_jon") {
    return {
      type: "session.update",
      session: {
        voice: config.voice,
        instructions,
        turn_detection: { type: "server_vad" },
        tools: FORMULA_JON_TOOLS,
        audio: {
          input: {
            transcription: {
              model: "grok-transcribe",
              language_hint: "en",
              keyterms: FORMULA_JON_KEYTERMS,
            },
          },
        },
        replace: {
          DVSA: "D V S A",
          PDI: "P D I",
          WhatsApp: "WhatsApp",
        },
      },
    };
  }

  return {
    type: "session.update",
    session: {
      voice: config.voice,
      instructions,
      turn_detection: { type: "server_vad" },
      tools: AMBER_TOOLS,
      audio: {
        input: {
          transcription: {
            // Partials so a hangup mid-sentence is still in the transcript.
            // Prompt, greeting and voice are unchanged.
            model: "grok-transcribe",
            language_hint: "en",
            keyterms: KEYTERMS,
          },
        },
      },
      replace: {
        DualControl: "Dual Control",
        ADI: "A D I",
        GBP: "G B P",
      },
    },
  };
}

/**
 * Join an inbound SIP call over the xAI realtime WebSocket and run Amber.
 * The realtime socket closes when the caller hangs up, the transfer completes,
 * or the leg drops. That close is the end of the call: one summary is emailed then.
 */
export function joinCall(meta: IncomingCallMeta, options?: JoinOptions): boolean {
  if (!beginCall(meta.callId)) {
    console.log(`[call ${meta.callId}] duplicate join ignored`);
    return false;
  }

  const profile = options?.profile;
  const mode: VoiceClientId | "client" = profile ? "client" : selectVoiceClient(meta.to);
  profile?.start?.(callerNumberFrom(meta.from));
  const clock = options?.now ?? (() => new Date());
  const startedAt = clock();
  const callerNumber = callerNumberFrom(meta.from);
  const speakerLabel = profile?.speakerLabel ?? (mode === "formula_jon" ? config.formulaJonAgentName : "Amber");
  const log = (msg: string, extra?: unknown) => {
    if (extra !== undefined) console.log(`[call ${meta.callId}] ${msg}`, extra);
    else console.log(`[call ${meta.callId}] ${msg}`);
  };

  // Read once, so one call stays consistent.
  const line = mode === "client" ? "multi_school" : mode === "formula_jon" ? "formula_jon" : "dss";
  const reasoning = voiceReasoning(line);

  if (callerNumber) log("caller number present");
  else log("caller number unknown");

  let memory: CallerMemory | undefined;
  let memorySettled = !callerNumber;
  const lookup =
    options?.lookupMemory ??
    (mode === "client" && profile
      ? profile.lookupMemory
      : mode === "formula_jon"
        ? (e164: string) =>
            lookupCallerMemory(e164, {
              leadsFile: FORMULA_JON_LEADS_FILE,
              callsFile: FORMULA_JON_CALLS_FILE,
              namesFile: FORMULA_JON_NAMES_FILE,
            })
        : (e164: string) => lookupCallerMemory(e164));
  const memoryPromise: Promise<CallerMemory | undefined> = callerNumber
    ? Promise.resolve()
        .then(() => lookup(callerNumber))
        .then((found) => {
          memory = found;
          memorySettled = true;
          if (found) log("remembered caller");
          return found;
        })
        .catch((err: unknown) => {
          memorySettled = true;
          console.error(`[call ${meta.callId}] caller memory lookup failed`, err);
          return undefined;
        })
    : Promise.resolve(undefined);

  let ws: WebSocket;
  try {
    const url = `wss://api.x.ai/v1/realtime?call_id=${encodeURIComponent(meta.callId)}`;
    ws = options?.connect
      ? options.connect(url)
      : new WebSocket(url, {
          headers: { Authorization: `Bearer ${config.xaiApiKey()}` },
        });
  } catch (err) {
    releaseCall(meta.callId);
    console.error(`[call ${meta.callId}] failed to open WebSocket`, err);
    return false;
  }

  if (mode === "client" && profile?.onLive) {
    const socket = ws;
    try {
      profile.onLive({
        say: (instructions: string) => {
          if (ending.started()) throw new Error("call is ending");
          if (socket.readyState !== WebSocket.OPEN) throw new Error("socket not open");
          socket.send(JSON.stringify({ type: "response.create", response: { instructions } }));
        },
      });
    } catch (err) {
      console.error(`[call ${meta.callId}] live controls failed`, err instanceof Error ? err.message : "error");
    }
  }

  let callTimer: ReturnType<typeof setTimeout> | undefined;
  if (mode === "client" && profile?.maxCallSeconds && profile.maxCallSeconds > 0 && profile.hangup) {
    callTimer = setTimeout(() => {
      log("maximum call length reached");
      ending.start("max_length", profile.hangup);
    }, profile.maxCallSeconds * 1000);
    callTimer.unref?.();
  }

  const timing = new CallTiming(meta.callId, line, reasoning, options?.monotonic);
  const transcript = new TranscriptLog(speakerLabel);
  const tools: CapturedTool[] = [];
  const pending = new Map<string, Promise<unknown>>();
  let closed = false;
  let sessionSent = false;
  let hangingUp = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let markClosed = () => {};
  const socketClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  const sendInstructions = () => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const instructions =
      mode === "client" && profile
        ? profile.buildInstructions({ callerNumber, memory, now: clock() })
        : mode === "formula_jon"
          ? buildFormulaJonInstructions({ callerNumber, memory, now: clock() })
          : buildCallInstructions({ callerNumber, memory, now: clock() });
    if (!sessionSent) {
      const update = sessionUpdate(instructions, mode, profile);
      const session = reasoning.effort
        ? { ...update.session, reasoning: { effort: reasoning.effort } }
        : update.session;
      ws.send(JSON.stringify({ ...update, session }));
      sessionSent = true;
      return;
    }
    // Name memory arrived after the greeting. Update instructions only.
    ws.send(JSON.stringify({ type: "session.update", session: { instructions } }));
  };

  const dropSocket = () => {
    try {
      ws.terminate();
    } catch {
      // Nothing left to drop.
    }
    finalise();
  };
  const closeLocally = () => {
    if (finalised) return;
    if (ws.readyState === WebSocket.CLOSED) return dropSocket();
    try {
      ws.close();
    } catch (err) {
      console.error(`[call ${meta.callId}] local close failed`, err instanceof Error ? err.name : "error");
      return dropSocket();
    }
    if (!finalised) closeTimer = setTimeout(dropSocket, CLOSE_WAIT_MS);
  };
  const ending: Ending = {
    started: () => hangingUp,
    start: (reason, send, onFallback) => {
      if (hangingUp) return;
      hangingUp = true;
      void hangupSession({
        callId: meta.callId,
        reason,
        send,
        closed: socketClosed,
        isClosed: () => finalised,
        closeLocally: () => {
          onFallback?.();
          closeLocally();
        },
      });
    },
  };

  // DSS Amber saves and emails each lead as it is taken, so it is left alone.
  if (mode === "client" || mode === "formula_jon") {
    const hangup = mode === "client" ? profile?.hangup : hangupFormulaJonCall;
    endBeforeRestart.set(meta.callId, () => {
      // Sent once and not waited for: the socket is closed straight away to start the end-of-call work.
      hangingUp = true;
      void hangup?.(meta.callId, { reason: "restart", attempt: 1 }).catch((err: unknown) => {
        console.error(`[call ${meta.callId}] hang-up before restart failed`, err instanceof Error ? err.name : "error");
      });
      closeLocally();
    });
  }

  ws.on("open", () => {
    log("WebSocket open — sending session.update");
    sendInstructions();
    // Greet immediately. Memory that is not ready yet must not hold this up.
    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          instructions:
            mode === "client" && profile
              ? profile.buildGreeting(memory, startedAt)
              : mode === "formula_jon"
                ? buildFormulaJonGreeting(memory, startedAt)
                : buildGreetingInstructions(memory, startedAt),
        },
      }),
    );

    if (!memorySettled) {
      void memoryPromise.then((found) => {
        if (!found || closed || ws.readyState !== WebSocket.OPEN) return;
        log("caller memory arrived after the greeting; instructions updated");
        sendInstructions();
      });
    }
  });

  ws.on("message", (data) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      log("Non-JSON message ignored");
      return;
    }

    // Before any early return, so audio and input events are seen.
    timing.event(event);

    const type = String(event.type ?? "");
    if (type === "response.output_audio.delta" || type === "response.function_call_arguments.delta") {
      return;
    }

    try {
      transcript.ingest(event);
    } catch (err) {
      console.error(`[call ${meta.callId}] transcript event failed`, err);
    }

    if (
      mode === "client" &&
      profile?.onTurn &&
      (type === "conversation.item.input_audio_transcription.completed" || type === "response.output_audio_transcript.done")
    ) {
      try {
        profile.onTurn({ lines: transcript.lines(), callerNumber });
      } catch (err) {
        console.error(`[call ${meta.callId}] live turn hook failed`, err instanceof Error ? err.message : "error");
      }
    }

    if (type === "error") {
      console.error(`[call ${meta.callId}] error event`, event);
      return;
    }

    if (type === "response.function_call_arguments.done") {
      const toolCallId = String(event.call_id ?? "");
      const name = String(event.name ?? "");
      const argsRaw = String(event.arguments ?? "{}");
      pending.set(
        toolCallId,
        (async () => {
          const args = parseArgs(argsRaw);
          try {
            const result = await handleToolCall(
              ws,
              meta,
              name,
              toolCallId,
              args,
              callerNumber,
              clock(),
              mode,
              ending,
              profile,
            );
            tools.push({ name, args, result: asResult(result), at: new Date().toISOString() });
            return result;
          } catch (err) {
            console.error(`[call ${meta.callId}] tool error`, err);
            const result = { ok: false, error: String(err) };
            tools.push({ name, args, result, at: new Date().toISOString() });
            return result;
          }
        })(),
      );
      return;
    }

    if (type === "response.done") return;

    if (
      type === "session.updated" ||
      type === "session.created" ||
      type === "conversation.created" ||
      type === "response.created" ||
      type === "response.output_audio_transcript.done" ||
      type === "conversation.item.input_audio_transcription.completed"
    ) {
      log(type);
      return;
    }

    if (type.startsWith("input_audio_buffer.")) {
      if (type === "input_audio_buffer.dtmf_event_received") log("DTMF");
      return;
    }
  });

  /** Remote close, local fallback and late closes all end here. Only the first one counts. */
  let finalised = false;
  const finalise = () => {
    if (finalised) return;
    finalised = true;
    closed = true;
    endBeforeRestart.delete(meta.callId);
    markClosed();
    if (callTimer) clearTimeout(callTimer);
    if (closeTimer) clearTimeout(closeTimer);
    timing.end();
    if (!claimCallSummary(meta.callId)) return;
    profile?.onEnded?.();
    const endedAt = clock();
    const inFlight = Array.from(pending.values());
    // The call is already over. Summarise off the socket so email cannot delay it.
    savingCalls += 1;
    setImmediate(() => {
      void (async () => {
        try {
          await Promise.race([
            Promise.allSettled(inFlight),
            new Promise((resolve) => setTimeout(resolve, 8000)),
          ]);
          if (mode === "client" && profile) {
            await profile.onClose({
              startedAt,
              endedAt,
              lines: transcript.lines(),
              tools: [...tools],
              callerNumber,
            });
            return;
          }
          const finished = mode === "formula_jon" ? await finishFormulaJonCall(meta.callId, [...tools]) : undefined;
          const callTools = finished?.tools ?? [...tools];
          await publishCallSummary(
            {
              callId: meta.callId,
              from: meta.from,
              to: meta.to,
              callerNumber,
              startedAt,
              endedAt,
              lines: transcript.lines(),
              tools: callTools,
            },
            mode === "formula_jon"
              ? {
                  ...formulaJonSummaryOptions(speakerLabel),
                  buildEmail: ({ summary, callerNumber: number, startedAt: started }) =>
                    formulaJonCallEmail({
                      tools: callTools,
                      dualControl: finished?.dualControl,
                      assistantName: speakerLabel,
                      summary,
                      callerNumber: number,
                      startedAt: started,
                    }),
                  after: async (record) =>
                    options?.afterFormulaJonCall?.({ record, tools: callTools, assistantName: speakerLabel }),
                }
              : undefined,
          );
        } catch (err) {
          console.error(`[call ${meta.callId}] call summary failed`, err);
        } finally {
          savingCalls -= 1;
        }
      })();
    });
  };

  ws.on("close", (code: number, reason: Buffer) => {
    log(`WebSocket closed ${code} ${reason?.toString?.() ?? ""}`);
    finalise();
  });

  ws.on("error", (err) => {
    console.error(`[call ${meta.callId}] WebSocket error`, err);
  });

  return true;
}

function parseArgs(argsRaw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsRaw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // The model sent arguments that are not a JSON object.
  }
  return {};
}

function asResult(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false };
  return value as Record<string, unknown>;
}

function formulaJonSummaryOptions(speakerLabel: string): CallSummaryOptions {
  return {
    callsFile: FORMULA_JON_CALLS_FILE,
    subjectPrefix: "Formula Jon call",
    signOff: `— ${speakerLabel}, Formula Jon Driving School`,
    summarySystem: FORMULA_JON_SUMMARY_SYSTEM,
    notifyTo: config.formulaJonNotifyToEmail || undefined,
    notifyBcc: config.formulaJonNotifyBccEmail || undefined,
    clientId: "formula_jon",
    mailBusiness: "formula_jon",
  };
}

async function handleToolCall(
  ws: WebSocket,
  meta: IncomingCallMeta,
  name: string,
  toolCallId: string,
  args: Record<string, unknown>,
  callerNumber: string | undefined,
  now: Date,
  mode: VoiceClientId | "client",
  ending: Ending,
  profile?: ClientCallProfile,
): Promise<unknown> {
  if (mode === "client" && profile) {
    console.log(`[call ${meta.callId}] tool ${name}`);
    let result: Record<string, unknown>;
    try {
      result = await profile.handleTool({ name, args, callerNumber, now });
    } catch (err) {
      console.error(`[call ${meta.callId}] tool error`, err);
      result = { ok: false, error: String(err) };
    }
    const hangup = result.hangup === true;
    const output = { ...result };
    delete output.hangup;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: toolCallId,
            output: JSON.stringify(output),
          },
        }),
      );
    }
    if (hangup) {
      ending.start("client_tool", profile.hangup, () => {
        output.call_closed = "local_fallback";
      });
      return output;
    }
    if (ws.readyState === WebSocket.OPEN && !ending.started()) {
      ws.send(JSON.stringify({ type: "response.create" }));
    }
    return output;
  }

  if (mode === "formula_jon") {
    console.log(`[call ${meta.callId}] tool ${name}`);
    let result: Record<string, unknown>;
    try {
      result = await handleFormulaJonTool({
        callId: meta.callId,
        from: meta.from,
        to: meta.to,
        name,
        args,
        callerNumber,
        now,
      });
    } catch (err) {
      console.error(`[call ${meta.callId}] tool error`, err);
      result = { ok: false, error: String(err) };
    }
    const hangup = result.hangup === true;
    delete result.hangup;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: toolCallId,
            output: JSON.stringify(result),
          },
        }),
      );
    }
    if (hangup) {
      // Not awaited: the tool result must be on record before the call is summarised.
      console.log(`[call ${meta.callId}] end_call accepted; the hang-up result is logged separately`);
      ending.start("end_call", hangupFormulaJonCall, () => {
        result.call_closed = "local_fallback";
      });
      return result;
    }
    if (ws.readyState === WebSocket.OPEN && !ending.started()) {
      ws.send(JSON.stringify({ type: "response.create" }));
    }
    return result;
  }

  if (name === "save_lead" || name === "book_callback" || name === "leave_message") {
    const given = typeof args.phone === "string" ? args.phone : undefined;
    const phone = resolveToolPhone(given, callerNumber);
    if (phone) args.phone = phone;
  }

  console.log(`[call ${meta.callId}] tool ${name}`);

  let result: Record<string, unknown>;

  switch (name) {
    case "save_lead":
      result = await saveTyped(meta, "lead", args);
      break;
    case "book_callback":
      result = await saveTyped(meta, "callback", args);
      break;
    case "leave_message":
      result = await saveTyped(meta, "message", args);
      break;
    case "transfer_to_grant":
      result = await transferToGrant(meta, args, now);
      break;
    default:
      result = { ok: false, error: `Unknown tool: ${name}` };
  }

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: toolCallId,
          output: JSON.stringify(result),
        },
      }),
    );
    // For a successful transfer the SIP leg moves away; still ask for a brief
    // confirmation turn in case the refer failed and we stay on the call.
    if (!ending.started()) ws.send(JSON.stringify({ type: "response.create" }));
  }

  return result;
}

async function saveTyped(
  meta: IncomingCallMeta,
  type: LeadRecord["type"],
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const record: LeadRecord = {
    type,
    callId: meta.callId,
    from: meta.from,
    to: meta.to,
    receivedAt: new Date().toISOString(),
    name: str(args.name),
    phone: str(args.phone),
    email: str(args.email),
    interest: str(args.interest),
    school_or_area: str(args.school_or_area),
    preferred_time: str(args.preferred_time),
    message: str(args.message),
    notes: str(args.notes),
  };

  const file = await persistRecord(record);
  // The lead is already on disk, so a failed email must not make Amber tell the caller it was not saved.
  let notify: { emailed: boolean; detail: string };
  try {
    notify = await notifyGrant(record);
  } catch (err) {
    console.error(`[call ${meta.callId}] email failed after the record was saved`, err);
    notify = { emailed: false, detail: "Saved; the email could not be sent" };
  }

  return {
    ok: true,
    saved_to: file,
    emailed: notify.emailed,
    detail: notify.detail,
    ...(record.phone ? { phone: record.phone } : {}),
    message_for_caller:
      type === "callback"
        ? "Callback request saved. Confirm to the caller that a member of our team will ring them back."
        : type === "message"
          ? "Message saved and will be emailed to the team. Confirm that to the caller."
          : "Lead saved. Thank the caller and confirm a member of our team will follow up.",
  };
}

async function transferToGrant(
  meta: IncomingCallMeta,
  args: Record<string, unknown>,
  now: Date,
): Promise<Record<string, unknown>> {
  const office = officeAssessment(now);
  if (!office.open) {
    const closedFor = office.closure
      ? "The office is closed."
      : office.bankHoliday
        ? "The office is closed for a bank holiday."
        : "The office is closed.";
    return {
      ok: false,
      transferred: false,
      error: "out_of_hours",
      message_for_caller: `${closedFor} Do not transfer. Explain that the office is closed and offer to take a message or book a callback.`,
    };
  }

  let target: string;
  try {
    target = config.grantTransferNumber();
  } catch {
    return {
      ok: false,
      error: "GRANT_TRANSFER_NUMBER is not configured",
      message_for_caller:
        "Apologise and offer to take a message or book a callback instead.",
    };
  }

  const targetUri = target.startsWith("tel:") || target.startsWith("sip:")
    ? target
    : `tel:${target}`;

  const res = await fetch(
    `https://api.x.ai/v1/realtime/calls/${encodeURIComponent(meta.callId)}/refer`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.xaiApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ target_uri: targetUri }),
    },
  );

  const bodyText = await res.text().catch(() => "");
  let bodyJson: unknown = {};
  try {
    bodyJson = bodyText ? JSON.parse(bodyText) : {};
  } catch {
    bodyJson = { raw: bodyText };
  }

  await persistRecord({
    type: "message",
    callId: meta.callId,
    from: meta.from,
    to: meta.to,
    receivedAt: new Date().toISOString(),
    name: "transfer_to_grant",
    notes: `Transfer ${res.ok ? "succeeded" : "failed"} → ${targetUri}. Reason: ${str(args.reason) ?? "n/a"}. Status ${res.status}.`,
    reason: str(args.reason),
  }).catch(() => undefined);

  if (res.status === 200) {
    return {
      ok: true,
      transferred: true,
      target_uri: targetUri,
      message_for_caller: "Transfer completed. You may briefly confirm they are being connected.",
    };
  }

  return {
    ok: false,
    transferred: false,
    status: res.status,
    error: bodyJson,
    message_for_caller:
      "The transfer did not go through. Apologise, stay on the line, and offer to take a message or book a callback.",
  };
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t || undefined;
}
