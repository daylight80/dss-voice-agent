import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { joinCall } from "../src/call-session.js";

test("a finished Formula Jon call reaches the copy step, and a failing copy is contained", async () => {
  const saved = { ...process.env };
  process.env.FORMULA_JON_TWILIO_NUMBER = "+447700900555";
  process.env.DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "fj-copy-"));
  process.env.XAI_API_KEY = "xai-test";
  delete process.env.EMAIL_WEBHOOK_URL;
  delete process.env.SMTP_HOST;
  delete process.env.RESEND_API_KEY;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  try {
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send() {}, close() {} });
    const copied = new Promise<string>((resolve) => {
      joinCall(
        { callId: "fj-copy-hook", to: "<sip:+447700900555@sip.voice.x.ai>" },
        {
          connect: () => socket as unknown as WebSocket,
          lookupMemory: async () => undefined,
          afterFormulaJonCall: async ({ record }) => {
            resolve(record.callId);
            throw new Error("database down");
          },
        },
      );
    });
    socket.emit("open");
    socket.emit("close", 1000, Buffer.from(""));
    assert.equal(await copied, "fj-copy-hook");
  } finally {
    globalThis.fetch = original;
    process.env = saved;
  }
});
