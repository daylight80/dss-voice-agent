/**
 * How long callers wait for a reply. It only watches events: nothing is sent,
 * delayed or stored, and only fixed labels, counts and durations are logged.
 */

import type { Reasoning, VoiceLine } from "./voice-reasoning.js";

type Signal = "sip_playback" | "audio_delta_proxy" | "transcript_proxy" | "response_created_proxy";
type Start = "speech_stopped" | "input_transcription_proxy";

type Turn = {
  n: number;
  at: number;
  start: Start;
  bargeIn: boolean;
  playback?: number;
  audio?: number;
  transcript?: number;
  created?: number;
  /** Earlier audio was still playing, so no new playback start will come for this reply. */
  noPlayback?: boolean;
  hadTool?: boolean;
  /** Logged, or counted as unmeasured. */
  done?: boolean;
  /** Spoke, then ran a tool: waiting for the reply that follows it. */
  awaitingPostTool?: boolean;
};

export class CallTiming {
  private now: () => number;
  private joined = 0;
  private greeting: Turn | undefined;
  private greetingResult: { ms: number; signal: Signal } | undefined;
  private turn: Turn | undefined;
  private turns = 0;
  private playing = false;
  private bargeIn = false;
  private ended = false;
  /** Responses that began before the current turn; their late audio is ignored. */
  private readonly responses = new Set<string>();
  private stale = new Set<string>();
  private readonly spokenItems = new Set<string>();
  private unmatchedStops = 0;
  private unmeasured = 0;
  private toolTurns = 0;
  private readonly results = new Map<string, number[]>();
  private readonly postTool: number[] = [];
  private readonly events = { speech_stopped: 0, transcription_completed: 0, response_created: 0, audio_delta: 0, playback_started: 0 };
  private broken = false;

  constructor(
    private readonly callId: string,
    private readonly line: VoiceLine,
    private readonly reasoning: Reasoning,
    now: () => number = () => performance.now(),
  ) {
    this.now = now;
    this.safely(() => {
      console.log(`[call ${callId}] reply timing setup ${this.labels()}`);
      this.joined = now();
      this.greeting = { n: 0, at: this.joined, start: "speech_stopped", bargeIn: false };
    });
  }

  event(event: Record<string, unknown>): void {
    this.safely(() => this.observe(event));
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.broken = false;
    this.safely(() => {
      this.flushGreeting();
      this.flush();
      this.summarise();
    });
  }

  private observe(event: Record<string, unknown>): void {
    if (this.ended) return;
    const type = String(event.type ?? "");
    const item = typeof event.item_id === "string" ? event.item_id : undefined;
    const response = responseId(event);

    switch (type) {
      case "input_audio_buffer.speech_started":
        if (this.playing) this.bargeIn = true;
        this.flushGreeting();
        if (this.turn && replied(this.turn)) this.flush();
        return;
      case "input_audio_buffer.speech_stopped":
        this.events.speech_stopped += 1;
        if (item) this.spokenItems.add(item);
        else this.unmatchedStops += 1;
        this.begin("speech_stopped");
        return;
      case "conversation.item.input_audio_transcription.completed":
        this.events.transcription_completed += 1;
        if (item && this.spokenItems.has(item)) return;
        if (this.unmatchedStops > 0) {
          this.unmatchedStops -= 1;
          return;
        }
        if (item) this.spokenItems.add(item);
        this.begin("input_transcription_proxy");
        return;
      case "response.created":
        this.events.response_created += 1;
        if (response) this.responses.add(response);
        this.mark("created", response);
        return;
      case "response.output_audio.delta":
        this.events.audio_delta += 1;
        this.mark("audio", response);
        return;
      case "response.output_audio_transcript.delta":
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.delta":
      case "response.audio_transcript.done":
        this.mark("transcript", response);
        return;
      case "output_audio_buffer.started":
        this.events.playback_started += 1;
        this.playing = true;
        this.mark("playback", response);
        return;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        this.playing = false;
        return;
      case "response.function_call_arguments.done":
        this.tool();
        return;
      case "session.updated": {
        const effort = (event.session as { reasoning?: { effort?: unknown } } | undefined)?.reasoning?.effort;
        if (effort === "high" || effort === "none") {
          console.log(`[call ${this.callId}] reply timing session reports reasoning=${effort}`);
        }
        return;
      }
    }
  }

  private begin(start: Start): void {
    this.flushGreeting();
    const previous = this.turn;
    let n = this.turns + 1;
    if (previous && !previous.done) {
      // Spoke again before any reply was heard: keep the number, take the later time.
      if (replied(previous)) this.flush();
      else n = previous.n;
    }
    this.turns = n;
    this.stale = new Set(this.responses);
    this.turn = { n, at: this.now(), start, bargeIn: this.bargeIn || this.playing };
    this.bargeIn = false;
  }

  private mark(key: "playback" | "audio" | "transcript" | "created", response: string | undefined): void {
    if (response && this.stale.has(response)) return;
    const turn = this.turn ?? this.greeting;
    if (!turn) return;
    const at = this.now();

    if (turn.awaitingPostTool && (key === "playback" || (key === "audio" && this.playing))) {
      turn.awaitingPostTool = false;
      this.postTool.push(ms(turn.at, at));
    }
    if (turn.done) return;
    if (key === "playback" && turn.noPlayback) return;
    if ((key === "audio" || key === "transcript") && this.playing && turn.playback === undefined && turn !== this.greeting) {
      turn.noPlayback = true;
    }
    turn[key] ??= at;
    if (key !== "playback") return;
    if (turn === this.greeting) this.flushGreeting();
    else this.flush();
  }

  private tool(): void {
    const turn = this.turn;
    if (!turn) return;
    if (!turn.hadTool) this.toolTurns += 1;
    turn.hadTool = true;
    // Speech before the tool ends the first measurement; time the reply after it separately.
    if (turn.done || turn.audio !== undefined || turn.transcript !== undefined) {
      if (!turn.done) this.flush();
      turn.awaitingPostTool = true;
    }
  }

  private best(turn: Turn): { ms: number; signal: Signal } | undefined {
    const choices: Array<[number | undefined, Signal]> = [
      [turn.playback, "sip_playback"],
      [turn.audio, "audio_delta_proxy"],
      [turn.transcript, "transcript_proxy"],
      // A response that only ran a tool said nothing.
      [turn.hadTool ? undefined : turn.created, "response_created_proxy"],
    ];
    const found = choices.find(([at]) => at !== undefined);
    return found ? { ms: ms(turn.at, found[0]!), signal: found[1] } : undefined;
  }

  private flushGreeting(): void {
    if (!this.greeting) return;
    this.greetingResult = this.best(this.greeting);
    this.greeting = undefined;
  }

  private flush(): void {
    const turn = this.turn;
    if (!turn || turn.done) return;
    turn.done = true;
    const result = this.best(turn);
    if (!result) {
      this.unmeasured += 1;
      return;
    }
    const key = `${turn.start}/${result.signal}`;
    this.results.set(key, [...(this.results.get(key) ?? []), result.ms]);
    const after = (at: number | undefined) => (at === undefined ? "null" : ms(turn.at, at));
    console.log(
      `[call ${this.callId}] reply timing line=${this.line} turn=${turn.n} ${this.reasoningLabels()} start=${turn.start} signal=${result.signal} proxy=${result.signal !== "sip_playback"} latency_ms=${result.ms} response_created_ms=${after(turn.created)} first_audio_delta_ms=${after(turn.audio)} first_transcript_ms=${after(turn.transcript)} had_tool=${turn.hadTool === true} barge_in=${turn.bargeIn}`,
    );
  }

  private summarise(): void {
    const playback = "speech_stopped/sip_playback";
    const measured = [...this.results.values()].reduce((sum, values) => sum + values.length, 0);
    const fallbacks = [...this.results].filter(([key]) => key !== playback).map(([key, values]) => [key, stats(values)]);
    console.log(
      `[call ${this.callId}] reply timing summary ${this.labels()} measured=${measured} unmeasured=${this.unmeasured} tool_turns=${this.toolTurns} greeting_ms=${this.greetingResult?.ms ?? "null"} greeting_signal=${this.greetingResult?.signal ?? "null"} sip_playback=${JSON.stringify(stats(this.results.get(playback) ?? []))} fallbacks=${JSON.stringify(fallbacks.length ? Object.fromEntries(fallbacks) : null)} post_tool=${JSON.stringify(stats(this.postTool))} events=${JSON.stringify(this.events)}`,
    );
  }

  private labels(): string {
    return `line=${this.line} ${this.reasoningLabels()}`;
  }

  private reasoningLabels(): string {
    return `reasoning=${this.reasoning.effort ?? "null"} reasoning_source=${this.reasoning.source}`;
  }

  /** A timing fault must never reach the call. */
  private safely(work: () => void): void {
    if (this.broken) return;
    try {
      work();
    } catch (err) {
      this.broken = true;
      console.error(`[call ${this.callId}] reply timing failed: ${err instanceof Error ? err.name : "error"}`);
    }
  }
}

/** A reply the caller could have heard. response.created alone is not one. */
function replied(turn: Turn): boolean {
  return !turn.done && (turn.playback ?? turn.audio ?? turn.transcript) !== undefined;
}

function responseId(event: Record<string, unknown>): string | undefined {
  if (typeof event.response_id === "string") return event.response_id;
  const id = (event.response as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

function ms(from: number, to: number): number {
  return Math.max(0, Math.round(to - from));
}

function stats(values: number[]): { count: number; median: number; p95: number; min: number; max: number } | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(middle)]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
  return {
    count: sorted.length,
    median,
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1]!,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}
