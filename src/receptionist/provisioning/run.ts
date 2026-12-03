/**
 * Set up a client's number in steps recorded in provisioning_steps, so a crash
 * or a retry never buys a second number or registers one twice.
 *
 * A step left `pending` or `running` is tried again by the sweep. One marked
 * `failed` waits for Grant.
 */

import { approvalEmail, loadSummary } from "../approval/summary.js";
import { describeChecks, runChecks, testCallTwiml } from "../approval/test-call.js";
import { signApprovalToken } from "../approval/tokens.js";
import * as repo from "../clients/repo.js";
import { transition } from "../clients/state.js";
import type { ProvisioningConfig } from "../config.js";
import { encryptSecret } from "../db/crypto.js";
import { withTransaction, type Pool } from "../db/pool.js";
import { renderScript } from "../script/render.js";
import type { SendEmail } from "../calls/usage.js";
import { ProviderError } from "./http.js";
import type { TwilioApi } from "./twilio.js";
import type { XaiPhones } from "./xai.js";

export type ProvisionDeps = {
  pool: Pool;
  twilio: TwilioApi;
  xai: XaiPhones;
  config: ProvisioningConfig;
  encryptionKey: Buffer;
  publicBaseUrl: string;
  /** DSS's own numbers. Nothing here may ever touch them. */
  protectedNumbers: string[];
  sendEmail: SendEmail;
  notifyEmail: string;
  /** Where approval requests go, and what signs their links. */
  approvalEmail: string;
  approvalSecret: string;
  now: () => Date;
};

const STEPS = ["check_bundle", "find_number", "buy_number", "create_trunk", "register_xai", "render_script"] as const;
type Step = (typeof STEPS)[number];
type AnyStep = Step | "test_call" | "request_approval";

const MAX_ATTEMPTS = 5;
const REVIEW_REMINDER_MS = 24 * 3_600_000;
/** A test call that has not finished by now is not going to. */
const TEST_TIMEOUT_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** Nothing is wrong with our side: wait and look again. */
class Waiting extends Error {}

type Client = {
  id: string;
  status: string;
  school_name: string;
  assistant_name: string;
  facts: unknown;
};

type NumberRow = {
  e164: string;
  twilio_number_sid: string;
  status: string;
  xai_phone_id: string | null;
  created_at: Date;
};

const friendlyName = (clientId: string) => `amber-client-${clientId}`;

async function numberFor(deps: ProvisionDeps, clientId: string): Promise<NumberRow> {
  const result = await deps.pool.query<NumberRow>(
    `select e164, twilio_number_sid, status, xai_phone_id, created_at from client_numbers
      where client_id = $1 and released_at is null order by created_at desc limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) throw new Error("no number is recorded for this client");
  if (deps.protectedNumbers.includes(row.e164)) throw new Error("refusing to touch a Driving School Solutions number");
  return row;
}

async function stepRow(deps: ProvisionDeps, clientId: string, step: AnyStep) {
  const result = await deps.pool.query<{ status: string; external_id: string | null; error: string | null; attempts: number; updated_at: Date }>(
    "select status, external_id, error, attempts, updated_at from provisioning_steps where client_id = $1 and step = $2",
    [clientId, step],
  );
  return result.rows[0];
}

async function setStep(
  deps: ProvisionDeps,
  clientId: string,
  step: AnyStep,
  status: "pending" | "running" | "done" | "failed",
  extra: { externalId?: string; error?: string | null } = {},
): Promise<void> {
  await deps.pool.query(
    `insert into provisioning_steps (client_id, step, status, external_id, error, updated_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (client_id, step) do update set status = $3,
       external_id = coalesce($4, provisioning_steps.external_id), error = $5, updated_at = $6`,
    [clientId, step, status, extra.externalId ?? null, extra.error ?? null, deps.now()],
  );
}

async function tellGrant(deps: ProvisionDeps, clientId: string, subject: string, text: string): Promise<void> {
  if (!deps.notifyEmail) return;
  await deps
    .sendEmail({ clientId, to: deps.notifyEmail, subject: `Amber: ${subject}`, text, copyGrant: false })
    .catch((err: unknown) => console.error("[provision] could not tell Grant", (err as Error).message));
}

/** Each step returns the external id it created, if any. */
const RUN: Record<Step, (deps: ProvisionDeps, client: Client) => Promise<string | undefined>> = {
  check_bundle: async (deps) => {
    const status = await deps.twilio.bundleStatus(deps.config.bundleSid);
    if (status !== "twilio-approved") throw new Waiting(`The regulatory bundle is not approved (status: ${status})`);
    return deps.config.bundleSid;
  },

  find_number: async (deps) => {
    const e164 = await deps.twilio.findAvailable(deps.config.numberType);
    if (!e164) throw new Waiting(`No UK ${deps.config.numberType} number is available`);
    return e164;
  },

  buy_number: async (deps, client) => {
    const existing = await deps.pool.query<{ twilio_number_sid: string }>(
      "select twilio_number_sid from client_numbers where client_id = $1 and released_at is null",
      [client.id],
    );
    if (!existing.rowCount) {
      const name = friendlyName(client.id);
      // Bought on an earlier attempt that did not get as far as recording it?
      let bought = await deps.twilio.findOwned(name);
      if (!bought) {
        const today = await deps.pool.query<{ n: number }>(
          "select count(*)::int as n from client_numbers where created_at > $1",
          [new Date(deps.now().getTime() - 86_400_000)],
        );
        if (today.rows[0].n >= deps.config.maxPurchasesPerDay) {
          throw new Waiting(`The limit of ${deps.config.maxPurchasesPerDay} number purchases a day has been reached`);
        }
        const wanted = (await stepRow(deps, client.id, "find_number"))!.external_id!;
        if (deps.protectedNumbers.includes(wanted)) throw new Error("refusing to touch a Driving School Solutions number");
        try {
          bought = await deps.twilio.buy({
            e164: wanted,
            bundleSid: deps.config.bundleSid,
            addressSid: deps.config.addressSid,
            friendlyName: name,
          });
        } catch (err) {
          // 21422: someone else took it first. Choose another next time.
          if (!(err instanceof ProviderError) || err.code !== 21422) throw err;
          await setStep(deps, client.id, "find_number", "pending");
          throw new Waiting("The chosen number was taken before it could be bought");
        }
      }
      await deps.pool.query(
        `insert into client_numbers (client_id, e164, number_type, twilio_number_sid, twilio_bundle_sid,
                                     twilio_address_sid, created_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [client.id, bought.e164, deps.config.numberType, bought.sid, deps.config.bundleSid,
          deps.config.addressSid ?? null, deps.now()],
      );
    }
    const row = await numberFor(deps, client.id);
    const { status } = await deps.twilio.getNumber(row.twilio_number_sid);
    if (status !== "in-use") throw new Waiting(`Twilio is still reviewing the number (status: ${status})`);
    return row.twilio_number_sid;
  },

  create_trunk: async (deps, client) => {
    const row = await numberFor(deps, client.id);
    const trunkSid = await deps.twilio.ensureTrunk({
      friendlyName: friendlyName(client.id),
      secure: deps.config.trunkSecure,
      originationUrl: `sip:${row.e164}@sip.voice.x.ai;transport=tls`,
      numberSid: row.twilio_number_sid,
    });
    await deps.pool.query(
      "update client_numbers set twilio_trunk_sid = $2, status = 'attached' where e164 = $1 and client_id = $3",
      [row.e164, trunkSid, client.id],
    );
    return trunkSid;
  },

  register_xai: async (deps, client) => {
    const row = await numberFor(deps, client.id);
    if (row.status === "registered" || row.status === "active") return row.xai_phone_id ?? undefined;
    // A registration we hold no secret for is useless: remove it and register again.
    const orphan = await deps.xai.findByNumber(row.e164);
    if (orphan) await deps.xai.remove(orphan);
    const created = await deps.xai.create({
      e164: row.e164,
      name: `amber-${client.id}`,
      webhookUrl: `${deps.publicBaseUrl}/webhooks/xai/incoming/${client.id}`,
      allowedAddresses: deps.config.sipCidrs,
    });
    try {
      await withTransaction(deps.pool, async (db) => {
        await db.query(
          `update client_numbers set xai_phone_id = $2, xai_webhook_secret_enc = $3, status = 'registered'
            where e164 = $1 and client_id = $4`,
          [row.e164, created.id, encryptSecret(created.secret, deps.encryptionKey), client.id],
        );
        await db.query(
          "update provisioning_steps set status = 'done', external_id = $2, error = null where client_id = $1 and step = 'register_xai'",
          [client.id, created.id],
        );
      });
    } catch (err) {
      await deps.xai.remove(created.id).catch(() => console.error("[provision] could not remove an unsaved registration"));
      throw new ProviderError(`could not save the registration: ${(err as Error).message}`, true);
    }
    return created.id;
  },

  // A new version each time it runs, so a school's changes are picked up.
  render_script: async (deps, client) => {
    const script = renderScript({
      schoolName: client.school_name,
      assistantName: client.assistant_name,
      facts: client.facts,
    });
    return String(await repo.saveScriptVersion(deps.pool, client.id, script));
  },
};

/** Steps 1 to 6: from submitted details to a registered number with a script. */
async function buildNumber(deps: ProvisionDeps, clientId: string): Promise<void> {
  const load = async () =>
    (await deps.pool.query<Client>(
      "select id, status, school_name, assistant_name, facts from clients where id = $1",
      [clientId],
    )).rows[0];
  const first = await load();
  if (first?.status === "details_submitted") {
    await transition(deps.pool, clientId, "provisioning", { actor: "system", onlyFrom: ["details_submitted"] });
  }

  for (const step of STEPS) {
    // Read again each time: a subscription can end while we work, and then nothing more is bought.
    const client = await load();
    if (client?.status !== "provisioning" && client?.status !== "provisioning_blocked") return;
    const before = await stepRow(deps, clientId, step);
    if (before?.status === "done") continue;
    if (before?.status === "failed") return;
    await setStep(deps, clientId, step, "running", { error: before?.error });

    try {
      const externalId = await RUN[step](deps, client);
      await setStep(deps, clientId, step, "done", { externalId });
      console.log(`[provision] client ${clientId}: ${step} done`);
    } catch (err) {
      await stopAt(deps, client, step, err as Error, before);
      return;
    }
    await transition(deps.pool, clientId, "provisioning", { actor: "system", onlyFrom: ["provisioning_blocked"] });
  }

  await transition(deps.pool, clientId, "testing", { actor: "system", onlyFrom: ["provisioning"] });
}

async function block(deps: ProvisionDeps, clientId: string, step: AnyStep, reason: string, detail = ""): Promise<void> {
  await setStep(deps, clientId, step, "failed", { error: reason });
  await transition(deps.pool, clientId, "provisioning_blocked", { actor: "system", onlyFrom: ["testing"] });
  await tellGrant(deps, clientId, "set-up is blocked", `Step ${step}: ${reason}\n\nClient id: ${clientId}${detail}`);
}

/** Ring the new number. Returns true once the call has happened and passed. */
async function testCall(deps: ProvisionDeps, clientId: string): Promise<boolean> {
  const step = await stepRow(deps, clientId, "test_call");
  if (step?.status === "done") return true;
  if (step?.status === "failed") return false;
  if (deps.config.dryRun) {
    await setStep(deps, clientId, "test_call", "done", { externalId: "dry-run" });
    return true;
  }
  const client = (await deps.pool.query<{ school_name: string; assistant_name: string; facts: { areas: string[] } }>(
    "select school_name, assistant_name, facts from clients where id = $1",
    [clientId],
  )).rows[0];
  const row = await numberFor(deps, clientId);

  if (step?.status !== "running") {
    // Noted before dialling, so a fast answer still counts as after it.
    await setStep(deps, clientId, "test_call", "running");
    try {
      await deps.twilio.placeCall({
        to: row.e164,
        from: deps.config.testCaller,
        twiml: testCallTwiml(client.facts.areas[0]),
      });
    } catch (err) {
      const attempts = (await deps.pool.query<{ attempts: number }>(
        "update provisioning_steps set attempts = attempts + 1 where client_id = $1 and step = 'test_call' returning attempts",
        [clientId],
      )).rows[0].attempts;
      if (err instanceof ProviderError && err.transient && attempts < MAX_ATTEMPTS) {
        await setStep(deps, clientId, "test_call", "pending", { error: err.message });
      } else {
        await block(deps, clientId, "test_call", (err as Error).message);
      }
    }
    return false;
  }

  const call = (await deps.pool.query<{ id: string; started_at: Date; transcript: string[] | null; ended_at: Date | null; leads: number }>(
    `select id, started_at, transcript, ended_at, (select count(*)::int from leads where call_id = calls.id) as leads
       from calls where client_id = $1 and is_test and from_e164 = $2 and started_at >= $3
      order by started_at desc limit 1`,
    [clientId, deps.config.testCaller, step.updated_at],
  )).rows[0];
  if (!call?.ended_at) {
    if (deps.now().getTime() - step.updated_at.getTime() >= TEST_TIMEOUT_MS) {
      await block(deps, clientId, "test_call", "The test call did not connect");
    }
    return false;
  }

  const checks = runChecks({
    transcript: call.transcript ?? [],
    schoolName: client.school_name,
    assistantName: client.assistant_name,
    connectedAfterSeconds: (call.started_at.getTime() - step.updated_at.getTime()) / 1000,
    leadSaved: call.leads > 0,
  });
  await deps.pool.query("update provisioning_steps set detail = $2 where client_id = $1 and step = 'test_call'",
    [clientId, JSON.stringify({ checks })]);
  if (checks.some((check) => check.required && !check.ok)) {
    await block(deps, clientId, "test_call", "The test call failed its checks",
      `\n\n${describeChecks(checks)}\n\n${(call.transcript ?? []).join("\n")}`);
    return false;
  }
  await setStep(deps, clientId, "test_call", "done", { externalId: call.id });
  return true;
}

async function requestApproval(deps: ProvisionDeps, clientId: string): Promise<void> {
  const summary = await loadSummary(deps.pool, clientId);
  if (!summary) throw new Error("nothing to approve");
  const testCallId = (await stepRow(deps, clientId, "test_call"))?.external_id;
  // One unanswered request per version, however many times the email has to be retried.
  const open = await deps.pool.query<{ id: string }>(
    "select id from approvals where client_id = $1 and script_version = $2 and decision is null",
    [clientId, summary.version],
  );
  const approval = open.rows[0] ?? (await deps.pool.query<{ id: string }>(
    "insert into approvals (client_id, script_version, test_call_id, requested_at) values ($1, $2, $3, $4) returning id",
    [clientId, summary.version, testCallId === "dry-run" ? null : testCallId, deps.now()],
  )).rows[0];
  const token = signApprovalToken(
    { approvalId: approval.id, clientId, version: summary.version },
    new Date(deps.now().getTime() + 7 * DAY_MS),
    deps.approvalSecret,
  );
  const sent = await deps.sendEmail({
    clientId,
    to: deps.approvalEmail,
    copyGrant: false,
    ...approvalEmail(summary, `${deps.publicBaseUrl}/amber/approve/${token}`),
  });
  if (!sent) {
    // Tried again by the next sweep.
    await setStep(deps, clientId, "request_approval", "pending", { error: "the approval email was not sent" });
    return;
  }
  await setStep(deps, clientId, "request_approval", "done", { externalId: approval.id });
  await transition(deps.pool, clientId, "awaiting_approval", { actor: "system", onlyFrom: ["testing"] });
}

async function runSteps(deps: ProvisionDeps, clientId: string): Promise<void> {
  await buildNumber(deps, clientId);
  const status = (await deps.pool.query<{ status: string }>("select status from clients where id = $1", [clientId])).rows[0];
  if (status?.status !== "testing") return;
  if (await testCall(deps, clientId)) await requestApproval(deps, clientId);
}

async function stopAt(
  deps: ProvisionDeps,
  client: Client,
  step: Step,
  err: Error,
  before: { error: string | null } | undefined,
): Promise<void> {
  const reason = err.message;
  console.error(`[provision] client ${client.id}: ${step} stopped: ${reason}`);
  const attempts = (await deps.pool.query<{ attempts: number }>(
    "update provisioning_steps set attempts = attempts + 1 where client_id = $1 and step = $2 returning attempts",
    [client.id, step],
  )).rows[0].attempts;

  if (err instanceof ProviderError && err.transient && attempts < MAX_ATTEMPTS) {
    await setStep(deps, client.id, step, "pending", { error: reason });
    return;
  }

  // A number under review is expected to take a while: leave it running and remind Grant once.
  if (err instanceof Waiting && step === "buy_number" && /still reviewing/.test(reason)) {
    const { created_at } = await numberFor(deps, client.id);
    const overdue = deps.now().getTime() - created_at.getTime() >= REVIEW_REMINDER_MS;
    await setStep(deps, client.id, step, "running", { error: overdue ? "reminded" : null });
    if (overdue && before?.error !== "reminded") {
      await tellGrant(deps, client.id, "number still under review", `${reason}. Client id: ${client.id}`);
    }
    return;
  }

  await setStep(deps, client.id, step, err instanceof Waiting ? "pending" : "failed", { error: reason });
  await transition(deps.pool, client.id, "provisioning_blocked", { actor: "system", onlyFrom: ["provisioning"] });
  if (before?.error !== reason) {
    await tellGrant(deps, client.id, "set-up is blocked", `Step ${step}: ${reason}\n\nClient id: ${client.id}`);
  }
}

export function createProvisioner(deps: ProvisionDeps) {
  let queue: Promise<void> = Promise.resolve();

  /** One at a time, here and across instances, so nothing is bought twice or past the daily limit. */
  const provision = (clientId: string): Promise<void> => {
    queue = queue.then(async () => {
      const db = await deps.pool.connect();
      try {
        const lock = await db.query<{ got: boolean }>("select pg_try_advisory_lock(hashtext('amber.provision')) as got");
        // Another instance is at work. The next sweep picks this client up.
        if (!lock.rows[0].got) return;
        try {
          await runSteps(deps, clientId);
        } finally {
          await db.query("select pg_advisory_unlock(hashtext('amber.provision'))");
        }
      } finally {
        db.release();
      }
    }).catch((err: unknown) => console.error(`[provision] client ${clientId} failed`, (err as Error).message));
    return queue;
  };

  /** Everyone with work left that does not need Grant first. */
  const sweep = async (): Promise<void> => {
    const due = await deps.pool.query<{ id: string }>(
      `select c.id from clients c
        where c.status in ('details_submitted', 'provisioning', 'provisioning_blocked', 'testing')
          and not exists (select 1 from provisioning_steps s where s.client_id = c.id and s.status = 'failed')
        order by c.created_at`,
    );
    for (const { id } of due.rows) await provision(id);
  };

  return { provision, sweep };
}
