/**
 * Ending an xAI call. A successful request does not prove the call ended, so a
 * session waits for its WebSocket to close, retries once, and then closes it.
 */

import { config } from "./config.js";

export const HANGUP_TIMEOUT_MS = 5_000;
export const HANGUP_WAIT_MS = 3_000;
export const CLOSE_WAIT_MS = 2_000;
const DEDUPE_MS = 5 * 60_000;

export type HangupInfo = { reason: string; attempt: number };
export type Hangup = (callId: string, info?: HangupInfo) => Promise<void>;

/** One request. Logs the outcome and throws unless it is a direct 2xx. */
export async function hangupXaiCall(
  callId: string,
  fetchImpl: typeof fetch = fetch,
  info: HangupInfo = { reason: "unspecified", attempt: 1 },
): Promise<void> {
  const started = Date.now();
  const controller = new AbortController();
  let status: number | undefined;
  let redirect = "";
  const line = (outcome: string) =>
    `[call ${callId}] hangup reason=${info.reason} attempt=${info.attempt} status=${status ?? "none"}${redirect} ms=${Date.now() - started} ${outcome}`;

  const request = async () => {
    const response = await fetchImpl(`https://api.x.ai/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.xaiApiKey()}` },
      signal: controller.signal,
    });
    status = response.status;
    if (response.redirected) redirect = ` redirected=${origin(response.url)}`;
    return { ok: response.ok && !response.redirected, body: await response.text() };
  };

  let result: { ok: boolean; body: string };
  try {
    result = await within(HANGUP_TIMEOUT_MS, request(), () => controller.abort());
  } catch (err) {
    console.error(line(`no usable response: ${describe(err)}`));
    throw new Error(`xAI hangup failed: ${status ?? describe(err)}`);
  }
  console.log(line(`body=${clean(result.body) || "(empty)"}`));
  if (!result.ok) throw new Error(`xAI hangup failed: ${status}`);
}

/** For a call with an open session. Returns as soon as the socket is closed. */
export async function hangupSession(input: {
  callId: string;
  reason: string;
  send?: Hangup;
  closed: Promise<void>;
  isClosed: () => boolean;
  closeLocally: () => void;
}): Promise<void> {
  const closedInTime = async () => {
    if (!input.isClosed()) await within(HANGUP_WAIT_MS, input.closed).catch(() => undefined);
    return input.isClosed();
  };

  if (input.send) {
    for (const attempt of [1, 2]) {
      await Promise.race([tryHangup(input.callId, input.send, { reason: input.reason, attempt }), input.closed]);
      if (await closedInTime()) return;
    }
  } else {
    console.warn(`[call ${input.callId}] no hang-up function for reason=${input.reason}`);
    if (await closedInTime()) return;
  }
  console.warn(
    `[call ${input.callId}] socket still open; closing our WebSocket as a local fallback. This does not confirm that the telephone line has ended.`,
  );
  input.closeLocally();
}

const recent = new Set<string>();

/** For a call that never joined: there is no socket to watch, so always send twice. */
export async function hangupWithoutSession(callId: string, send: Hangup): Promise<void> {
  if (recent.has(callId)) return;
  recent.add(callId);
  setTimeout(() => recent.delete(callId), DEDUPE_MS).unref?.();
  const reason = "unassigned_or_rejected";
  await tryHangup(callId, send, { reason, attempt: 1 });
  await new Promise((resolve) => setTimeout(resolve, HANGUP_WAIT_MS));
  if (!(await tryHangup(callId, send, { reason, attempt: 2 }))) {
    console.warn(`[call ${callId}] both hang-up attempts failed; the call may still be connected`);
  }
}

export function resetHangupsForTests(): void {
  recent.clear();
}

/** An injected function may ignore the abort or never settle, so it is timed here too. */
async function tryHangup(callId: string, send: Hangup, info: HangupInfo): Promise<boolean> {
  try {
    await within(HANGUP_TIMEOUT_MS + 100, send(callId, info));
    return true;
  } catch (err) {
    console.error(`[call ${callId}] hangup failed reason=${info.reason} attempt=${info.attempt}: ${describe(err)}`);
    return false;
  }
}

function within<T>(ms: number, work: Promise<T>, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("timed out"));
    }, ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** One short line with secrets, email addresses and phone numbers removed. */
function clean(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/bearer [^\s"',}]+/gi, "Bearer [redacted]")
    .replace(/\b(?:(?:xai|sk|pk|rk|whsec)[-_]|re_)[\w-]+/gi, "[redacted]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/[A-Za-z0-9_+/=-]{20,}/g, "[redacted]")
    .replace(/\+?\d[\d ().-]{6,}\d/g, "[number]")
    .trim()
    .slice(0, 200);
}

function describe(err: unknown): string {
  return clean(err instanceof Error ? err.message : String(err)) || "error";
}

function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "unknown";
  }
}
