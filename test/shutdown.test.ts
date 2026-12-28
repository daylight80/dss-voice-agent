import assert from "node:assert/strict";
import test from "node:test";
import { callsInProgress, joinCall, waitForCalls } from "../src/call-session.js";

test("shutdown waits for a call to hang up and finish saving", async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let saved = false;
  let finishSaving = () => {};
  joinCall(
    { callId: "call-shutdown" },
    {
      connect: (() => ({
        readyState: 1,
        send() {},
        close() {},
        on: (event: string, listener: (...args: unknown[]) => void) => void listeners.set(event, listener),
      })) as never,
      profile: {
        speakerLabel: "Amber",
        voice: "eve",
        tools: [],
        keyterms: [],
        replace: {},
        lookupMemory: async () => undefined,
        buildInstructions: () => "",
        buildGreeting: () => "",
        handleTool: async () => ({}),
        onClose: () =>
          new Promise<void>((resolve) => {
            finishSaving = () => {
              saved = true;
              resolve();
            };
          }),
      } as never,
    },
  );
  assert.equal(callsInProgress(), 1);
  listeners.get("close")?.(1000, Buffer.from(""));
  assert.equal(callsInProgress(), 1);
  setTimeout(() => finishSaving(), 50);
  await waitForCalls(2000, 10);
  assert.equal(saved, true);
  assert.equal(callsInProgress(), 0);
});
