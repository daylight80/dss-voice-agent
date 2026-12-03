/** Grant's answer on a client waiting for approval, from the emailed page or the admin area. */

import { applyTransition } from "../clients/state.js";
import type { CapBehaviour } from "../config.js";
import { withTransaction } from "../db/pool.js";
import { changesRequested, welcome } from "../email/templates.js";
import type { BillingDeps } from "../stripe/billing.js";
import { loadSummary, type Summary } from "./summary.js";
import { createMagicLink } from "./tokens.js";

export type ApprovalDeps = BillingDeps & { capBehaviour: CapBehaviour };
export type Claim = { approvalId: string; clientId: string; version: number };
export type Decision = "approved" | "changes_requested" | "rejected";

const DAY_MS = 86_400_000;

/** The marker on render_script while the school makes changes; the sweep leaves such a client alone. */
export const AWAITING_CHANGES = "waiting for the school's changes";

const send = (deps: ApprovalDeps, clientId: string, to: string, mail: { subject: string; text: string }) =>
  deps.sendEmail({ clientId, to, ...mail, copyGrant: false }).catch((err: unknown) => {
    console.error("[approval] email failed", (err as Error).message);
    return false;
  });

/** A dry-run number never rings, so a school must not be told it is theirs. */
export const sendWelcome = (deps: ApprovalDeps, clientId: string, summary: Summary) =>
  send(deps, clientId, summary.dryRun ? deps.billing.notifyEmail : summary.contactEmail,
    welcome(summary, deps.billing, deps.capBehaviour));

export async function sendSetUpLink(
  deps: BillingDeps,
  clientId: string,
  to: string,
  mail: (link: string) => { subject: string; text: string },
): Promise<boolean> {
  const token = await createMagicLink(deps.pool, clientId, "onboarding", new Date(deps.now().getTime() + 7 * DAY_MS));
  return deps.sendEmail({ clientId, to, copyGrant: false, ...mail(`${deps.billing.publicBaseUrl}/amber/magic?t=${token}`) })
    .catch((err: unknown) => {
      console.error("[approval] email failed", (err as Error).message);
      return false;
    });
}

/** Records the answer and moves the client in one transaction. False if someone got there first. */
async function record(deps: ApprovalDeps, claim: Claim, decision: Decision, note: string): Promise<boolean> {
  return withTransaction(deps.pool, async (db) => {
    const status = await db.query("select status from clients where id = $1 for update", [claim.clientId]);
    if (status.rows[0]?.status !== "awaiting_approval") return false;
    const answered = await db.query(
      `update approvals set decision = $2, decided_at = $3, decided_by = 'grant', notes = $4
        where id = $1 and decision is null`,
      [claim.approvalId, decision, deps.now(), note || null],
    );
    if (!answered.rowCount) return false;
    const to = decision === "approved" ? "active" : decision === "rejected" ? "rejected" : "provisioning";
    await applyTransition(db, claim.clientId, to, { actor: "grant" });
    if (decision === "approved") {
      await db.query("update clients set approved_at = $2, approved_by = 'grant' where id = $1", [claim.clientId, deps.now()]);
      await db.query("update script_versions set approved_at = $3 where client_id = $1 and version = $2",
        [claim.clientId, claim.version, deps.now()]);
      await db.query("update client_numbers set status = 'active' where client_id = $1 and released_at is null",
        [claim.clientId]);
    }
    if (decision === "changes_requested") {
      // The script, test and approval are done again once the school has resubmitted.
      await db.query("delete from provisioning_steps where client_id = $1 and step in ('test_call', 'request_approval')",
        [claim.clientId]);
      await db.query("update provisioning_steps set status = 'failed', error = $2 where client_id = $1 and step = 'render_script'",
        [claim.clientId, AWAITING_CHANGES]);
    }
    return true;
  });
}

/** Records the decision and does what follows. Returns what to tell Grant, or undefined if it was already answered. */
export async function decide(
  deps: ApprovalDeps,
  claim: Claim,
  decision: Decision,
  note: string,
): Promise<{ title: string; message: string } | undefined> {
  const summary = (await loadSummary(deps.pool, claim.clientId))!;
  if (!(await record(deps, claim, decision, note))) return undefined;

  if (decision === "rejected") {
    return { title: "Rejected", message: "The school is not live. Cancel and refund in Stripe by hand." };
  }
  if (decision === "changes_requested") {
    const sent = await sendSetUpLink(deps, claim.clientId, summary.contactEmail, (link) => changesRequested(note, link));
    return {
      title: "Changes requested",
      message: sent
        ? "The school has been emailed your note and a link to edit."
        : "The school is not live, but the email to them FAILED. Contact them yourself.",
    };
  }
  const sent = await sendWelcome(deps, claim.clientId, summary);
  await send(deps, claim.clientId, deps.billing.notifyEmail, {
    subject: `Amber: ${summary.schoolName} is live`,
    text: `Approved. Number: ${summary.number}. Client id: ${claim.clientId}${sent ? "" : "\n\nThe welcome email FAILED to send."}`,
  });
  return {
    title: "Approved",
    message: sent ? "The receptionist is live and the welcome email has been sent." : "The receptionist is live, but the welcome email FAILED to send.",
  };
}
