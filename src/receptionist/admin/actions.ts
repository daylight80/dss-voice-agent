/** What Grant can do to a client from the admin area. Each returns a line to show him. */

import { decide, sendSetUpLink, sendWelcome, type ApprovalDeps, type Decision } from "../approval/decide.js";
import { loadSummary } from "../approval/summary.js";
import { factsSchema } from "../clients/facts.js";
import * as repo from "../clients/repo.js";
import { transition } from "../clients/state.js";
import { encryptSecret } from "../db/crypto.js";
import { onboardingLink } from "../email/templates.js";
import { formKey } from "../leads/dualcontrol.js";
import { renderScript } from "../script/render.js";
import { eraseCaller, eraseClient, releaseNumber, type ReleaseDeps } from "./jobs.js";

export type AdminDeps = ApprovalDeps & {
  encryptionKey: Buffer;
  provision: (clientId: string) => unknown;
  release: Omit<ReleaseDeps, "pool" | "sendEmail" | "notifyEmail" | "now"> & { numberType: string };
};

type Body = Record<string, string | undefined>;
type Action = (deps: AdminDeps, clientId: string, body: Body) => Promise<string>;

const status = async (deps: AdminDeps, clientId: string): Promise<string> =>
  (await deps.pool.query("select status from clients where id = $1", [clientId])).rows[0].status;

/** Forget the test and approval so they happen again, then carry on with set-up. */
async function testAgain(deps: AdminDeps, clientId: string): Promise<void> {
  await deps.pool.query("delete from provisioning_steps where client_id = $1 and step in ('test_call', 'request_approval')",
    [clientId]);
  await deps.pool.query("delete from approvals where client_id = $1 and decision is null", [clientId]);
  await transition(deps.pool, clientId, "provisioning",
    { actor: "grant", onlyFrom: ["awaiting_approval", "provisioning_blocked"] });
  deps.provision(clientId);
}

const move = (to: "active" | "paused", from: Parameters<typeof transition>[3]["onlyFrom"], done: string): Action =>
  async (deps, clientId) =>
    (await transition(deps.pool, clientId, to, { actor: "grant", onlyFrom: from })) ? done : "Not possible from this status.";

const decision = (answer: Decision): Action => async (deps, clientId, body) => {
  const note = (body.note ?? "").trim().slice(0, 1000);
  if (answer === "changes_requested" && !note) return "Add a note saying what the school should change.";
  const open = await deps.pool.query(
    "select id, script_version from approvals where client_id = $1 and decision is null order by requested_at desc limit 1",
    [clientId],
  );
  if (!open.rows[0]) return "There is nothing waiting for a decision.";
  const result = await decide(deps, { approvalId: open.rows[0].id, clientId, version: open.rows[0].script_version }, answer, note);
  return result?.message ?? "That had already been answered.";
};

export const ACTIONS: Record<string, Action> = {
  retry: async (deps, clientId) => {
    await deps.pool.query("delete from provisioning_steps where client_id = $1 and status <> 'done'", [clientId]);
    await transition(deps.pool, clientId, "provisioning", { actor: "grant", onlyFrom: ["provisioning_blocked"] });
    deps.provision(clientId);
    return "Trying again.";
  },

  test_again: async (deps, clientId) => {
    if (!["testing", "awaiting_approval", "provisioning_blocked"].includes(await status(deps, clientId))) {
      return "A test call can only be repeated before the school is live.";
    }
    await testAgain(deps, clientId);
    return "The test call will be made again.";
  },

  approve: decision("approved"),
  changes: decision("changes_requested"),
  reject: decision("rejected"),

  pause: move("paused", ["active", "payment_failed"], "Paused. Calls are no longer answered."),
  resume: move("active", ["paused"], "Live again."),

  facts: async (deps, clientId, body) => {
    const client = (await deps.pool.query("select school_name, assistant_name, status from clients where id = $1", [clientId])).rows[0];
    let script;
    let facts;
    try {
      facts = factsSchema.parse(JSON.parse(body.facts ?? ""));
      script = renderScript({ schoolName: client.school_name, assistantName: client.assistant_name, facts });
    } catch {
      return "Nothing changed: those facts are not valid.";
    }
    await deps.pool.query("update clients set facts = $2, updated_at = now() where id = $1", [clientId, JSON.stringify(facts)]);
    const version = await repo.saveScriptVersion(deps.pool, clientId, script);
    if (["active", "paused", "payment_failed", "cancelling"].includes(client.status)) {
      // Your own edit to a live school is its approval: live calls use the latest approved script.
      await deps.pool.query("update script_versions set approved_at = $3 where client_id = $1 and version = $2",
        [clientId, version, deps.now()]);
      return `Saved. Calls now use version ${version}.`;
    }
    if (["testing", "awaiting_approval"].includes(client.status)) await testAgain(deps, clientId);
    return `Saved as version ${version}.`;
  },

  dualcontrol: async (deps, clientId, body) => {
    const key = formKey(body.key ?? "");
    if (!key && body.remove !== "yes") return "Enter a key, or tick remove.";
    await deps.pool.query("update clients set dualcontrol_form_key_enc = $2, updated_at = now() where id = $1",
      [clientId, key ? encryptSecret(key, deps.encryptionKey) : null]);
    return key ? "Key saved." : "Key removed.";
  },

  cancel: async (deps, clientId, body) => {
    if (body.confirm !== "yes") return "Tick the box to confirm.";
    const id = (await deps.pool.query("select stripe_subscription_id from clients where id = $1", [clientId])).rows[0]
      .stripe_subscription_id;
    if (!id) return "This client has no subscription.";
    await deps.stripe.cancelAtPeriodEnd(id);
    await transition(deps.pool, clientId, "cancelling", { actor: "grant", onlyFrom: ["active", "payment_failed"] });
    return "The subscription will end on the next payment date.";
  },

  setup_link: async (deps, clientId) => {
    const client = (await deps.pool.query("select contact_email, status from clients where id = $1", [clientId])).rows[0];
    if (!["onboarding", "provisioning"].includes(client.status)) return "This client has no details to enter just now.";
    return (await sendSetUpLink(deps, clientId, client.contact_email, onboardingLink))
      ? "A new set-up link has been emailed." : "The email FAILED to send.";
  },

  welcome: async (deps, clientId) => {
    const summary = (await status(deps, clientId)) === "active" ? await loadSummary(deps.pool, clientId) : undefined;
    if (!summary) return "Only a live school can be sent the welcome email.";
    return (await sendWelcome(deps, clientId, summary)) ? "Welcome email sent." : "The email FAILED to send.";
  },

  resend_leads: async (deps, clientId) => {
    const reset = await deps.pool.query(
      "update leads set email_attempts = 0, email_due_at = null where client_id = $1 and emailed_at is null and not is_test",
      [clientId],
    );
    return `${reset.rowCount} unsent enquiries will be tried again within a minute.`;
  },

  erase_caller: async (deps, clientId, body) => {
    if (body.confirm !== "yes") return "Tick the box to confirm.";
    try {
      const counts = await eraseCaller(deps.pool, clientId, body.number ?? "");
      return `Erased ${counts.calls} calls, ${counts.leads} enquiries and ${counts.callerMemory} remembered names.`;
    } catch (err) {
      return `Nothing erased: ${(err as Error).message}.`;
    }
  },

  teardown: async (deps, clientId, body) => {
    if (body.confirm !== "yes") return "Tick the box to confirm.";
    try {
      const done = await releaseNumber(
        { ...deps.release, pool: deps.pool, sendEmail: deps.sendEmail, notifyEmail: deps.billing.notifyEmail, now: deps.now },
        clientId,
      );
      return done ? "The number has been released." : "Only a closed or rejected client with a number can be torn down.";
    } catch (err) {
      return `Not released: ${(err as Error).message}`;
    }
  },

  erase_client: async (deps, clientId, body) => {
    if (body.confirm !== "yes") return "Tick the box to confirm.";
    return (await eraseClient(deps.pool, clientId))
      ? "This client's data has been erased." : "Only a closed client whose number is released can be erased.";
  },
};
