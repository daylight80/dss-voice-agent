import type pg from "pg";
import { automatedChecks, checksPass, requestApproval, runDryRunTestCall } from "../approval/flow.js";
import type { ClientFacts } from "../clients/facts.js";
import { receptionistConfig } from "../config.js";
import { heldBackFromLive } from "./mode.js";
import { block, liveServices, markStep, withLock, type ProvisioningDeps } from "./run.js";
import type { TwilioProvider } from "./twilio.js";

/** A call that has not finished by now is treated as never having connected. */
const GIVE_UP_MS = 5 * 60 * 1000;

const escapeXml = (value: string) => value.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The made-up pupil. The phone number is from Ofcom's range reserved for drama. */
export function testCallTwiml(area: string): string {
  const where = area ? ` I live near ${area}.` : "";
  const words = `Hello, my name is Test Pupil.${where} My number is 07700 900123. Can someone call me back about lessons?`;
  const say = `<Say voice="Polly.Amy" language="en-GB">${escapeXml(words)}</Say>`;
  return `<Response><Pause length="6"/>${say}<Pause length="8"/><Hangup/></Response>`;
}

/**
 * Tests a client that has reached "testing". The dry run records a made-up call
 * and asks for approval at once. A live run rings the new number and leaves the
 * result to checkTestCall.
 */
export async function startTestCall(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  const config = deps.config ?? receptionistConfig;
  const now = deps.now?.() ?? new Date();
  await withLock(pool, `test-call:${clientId}`, false, async () => {
    const found = await pool.query<{ status: string; facts: ClientFacts; e164: string | null }>(
      `select c.status, c.facts, n.e164 from clients c
       left join client_numbers n on n.client_id = c.id and n.status = 'active'
       where c.id = $1`,
      [clientId],
    );
    const client = found.rows[0];
    if (!client || client.status !== "testing") return;
    if (await heldBackFromLive(pool, clientId, config)) return;
    if (config.provisioningDryRun) {
      const tested = await runDryRunTestCall(pool, clientId, now);
      if (tested.ok) await requestApproval(pool, clientId, now, deps.sendMail);
      return;
    }
    const step = await pool.query<{ status: string }>(
      "select status from provisioning_steps where client_id = $1 and step = 'test_call'",
      [clientId],
    );
    if (step.rows[0]?.status === "running") return;
    const from = config.twilioTestCallerNumber;
    const provider = liveServices(deps).provider as TwilioProvider | undefined;
    if (!from || !provider || !client.e164) {
      const pooled = await pool.query<{ from_pool: boolean; xai_webhook_secret_enc: string | null }>(
        `select from_pool, xai_webhook_secret_enc from client_numbers where client_id = $1 and status = 'active'`,
        [clientId],
      );
      if (pooled.rows[0]?.from_pool && pooled.rows[0]?.xai_webhook_secret_enc) {
        const tested = await runDryRunTestCall(pool, clientId, now);
        if (tested.ok) await requestApproval(pool, clientId, now, deps.sendMail);
        return;
      }
      await block(pool, deps, clientId, "The test call could not be placed. Check TWILIO_TEST_CALLER_NUMBER and the Twilio settings.");
      return;
    }
    // Recorded before the call goes out. If the save after it were lost, the step would still read "running"
    // and the call would not be placed again; the worst case is a five-minute wait and a block for Grant.
    await markRunning(pool, clientId, null, now);
    let call: { sid: string };
    try {
      call = await provider.placeCall({ to: client.e164, from, twiml: testCallTwiml(client.facts?.areas?.[0] ?? "") });
    } catch (err) {
      // The call may have gone out, so it is not tried again without Grant.
      const reason = `The test call could not be placed. ${err instanceof Error ? err.message : ""}`.trim();
      await markStep(pool, clientId, "test_call", "failed", reason);
      await block(pool, deps, clientId, reason);
      return;
    }
    await markRunning(pool, clientId, call.sid, now);
  });
}

async function markRunning(pool: pg.Pool, clientId: string, callSid: string | null, now: Date): Promise<void> {
  await pool.query(
    `insert into provisioning_steps (client_id, step, status, external_id, updated_at)
     values ($1, 'test_call', 'running', $2, $3)
     on conflict (client_id, step) do update set status = 'running', external_id = excluded.external_id, error = null, updated_at = excluded.updated_at`,
    [clientId, callSid, now],
  );
}

/** Reads the finished test call, if there is one, and either asks for approval or blocks. */
export async function checkTestCall(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  const now = deps.now?.() ?? new Date();
  await withLock(pool, `test-call:${clientId}`, false, async () => {
    const found = await pool.query<{ status: string; school_name: string; assistant_name: string | null; placed: Date }>(
      `select c.status, c.school_name, c.assistant_name, s.updated_at as placed
       from clients c join provisioning_steps s on s.client_id = c.id and s.step = 'test_call' and s.status = 'running'
       where c.id = $1`,
      [clientId],
    );
    const client = found.rows[0];
    if (!client || client.status !== "testing") return;
    const calls = await pool.query<{ id: string; started_at: Date; transcript: { lines?: string[] } | null }>(
      `select id, started_at, transcript from calls
       where client_id = $1 and is_test and from_e164 = $2 and started_at >= $3 and ended_at is not null
       order by started_at desc limit 1`,
      [clientId, receptionistConfig.twilioTestCallerNumber, client.placed],
    );
    const call = calls.rows[0];
    if (!call) {
      if (now.getTime() - client.placed.getTime() < GIVE_UP_MS) return;
      await fail(pool, deps, clientId, "No finished test call arrived within five minutes.");
      return;
    }
    const assistant = client.assistant_name || "Amber";
    const lines = call.transcript?.lines ?? [];
    const greeting = lines.find((line) => line.startsWith(`${assistant}: `)) ?? "";
    const checks = automatedChecks({
      greeting: greeting.slice(assistant.length + 2),
      school: client.school_name || "",
      assistant,
      callerText: lines.filter((line) => line.startsWith("Caller: ")).map((line) => line.slice(8)).join(" "),
      connectedSeconds: (call.started_at.getTime() - client.placed.getTime()) / 1000,
    });
    if (!checksPass(checks)) {
      const failed = checks.filter((check) => check.required && !check.ok).map((check) => check.name);
      await fail(pool, deps, clientId, `Test call checks failed: ${failed.join(", ")}.`);
      return;
    }
    await requestApproval(pool, clientId, now, deps.sendMail, call.id);
    await pool.query(
      `update provisioning_steps set status = 'done', error = null, updated_at = now() where client_id = $1 and step = 'test_call'`,
      [clientId],
    );
  });
}

async function fail(pool: pg.Pool, deps: ProvisioningDeps, clientId: string, reason: string): Promise<void> {
  await pool.query(
    `update provisioning_steps set status = 'failed', error = $2, updated_at = now() where client_id = $1 and step = 'test_call'`,
    [clientId, reason],
  );
  await block(pool, deps, clientId, reason);
}
