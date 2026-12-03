/**
 * Grant's decision. Opening the link changes nothing, because email scanners
 * open links; only a button on the page, with its CSRF token, decides.
 */

import crypto from "node:crypto";
import express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import type { CapBehaviour } from "../config.js";
import { applyTransition } from "../clients/state.js";
import { withTransaction } from "../db/pool.js";
import { changesRequested, welcome } from "../email/templates.js";
import type { BillingDeps } from "../stripe/billing.js";
import { html, sendDocument, sendPage } from "../web/html.js";
import { loadSummary, type Summary } from "./summary.js";
import { createMagicLink, verifyApprovalToken } from "./tokens.js";

export type ApprovalDeps = BillingDeps & { capBehaviour: CapBehaviour };

const COOKIE = "amber_approve";
const DAY_MS = 86_400_000;

/** The marker on render_script while the school makes changes; the sweep leaves such a client alone. */
export const AWAITING_CHANGES = "waiting for the school's changes";

function summaryPage(summary: Summary, csrf: string, missingLinks: boolean) {
  const row = (term: string, text: string) => html`<dt>${term}</dt><dd>${text}</dd>`;
  return html`
${summary.dryRun && html`<p class="error">DRY RUN: no number was bought and no test call was made. The welcome email will go to you, not the school.</p>`}
${missingLinks && html`<p class="error">The privacy, terms and data processing links are not all set, so the welcome email will go without them.</p>`}
<dl>
${row("School", summary.schoolName)}
${row("Contact", `${summary.contactName}, ${summary.contactEmail}`)}
${row("Plan", summary.plan)}
${row("Number", summary.number)}
${row("Greeting", summary.greeting)}
${summary.checks.map((c) => row(c.name, c.ok ? "Pass" : c.required ? "Fail" : "Warning"))}
</dl>
<details><summary>Test call transcript</summary><dl><dd>${summary.transcript.join("\n") || "None"}</dd></dl></details>
<details><summary>Facts</summary><dl><dd>${JSON.stringify(summary.facts, null, 2)}</dd></dl></details>
<details><summary>Full script, version ${summary.version}</summary><dl><dd>${summary.instructions}</dd></dl></details>
<form method="post">
<input type="hidden" name="csrf" value="${csrf}">
<label for="note">Note to the school (needed to request changes)</label>
<textarea id="note" name="note" rows="4" maxlength="1000"></textarea>
<button type="submit" name="decision" value="approved">Approve</button>
<button type="submit" name="decision" value="changes_requested" class="secondary">Request changes</button>
<button type="submit" name="decision" value="rejected" class="secondary">Reject</button>
</form>`;
}

export function createApprovalRouter(deps: ApprovalDeps): express.Router {
  const { pool, billing } = deps;
  const router = express.Router();
  const limiter = createRateLimiter([
    { windowMs: 60_000, max: 20 },
    { windowMs: 3_600_000, max: 100 },
  ]);
  const form = express.urlencoded({ extended: false, limit: "10kb" });

  const refuse = (res: express.Response) =>
    sendPage(res, 400, "That link does not work", "It has expired, already been used, or been replaced by a newer one.");

  /** The approval this link is for, if it is still waiting for an answer. */
  const open = async (token: string) => {
    const claim = verifyApprovalToken(token, billing.signingSecret, deps.now());
    if (!claim) return undefined;
    const result = await pool.query(
      `select 1 from approvals a join clients c on c.id = a.client_id
        where a.id = $1 and a.client_id = $2 and a.script_version = $3 and a.decision is null
          and c.status = 'awaiting_approval'`,
      [claim.approvalId, claim.clientId, claim.version],
    );
    return result.rowCount ? claim : undefined;
  };

  const page =
    (run: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
    (req, res) => {
      const decision = limiter.allow(req.ip ?? "unknown");
      if (!decision.ok) {
        res.set("Retry-After", String(decision.retryAfterSeconds));
        sendPage(res, 429, "Please wait", "Too many requests. Try again in a few minutes.");
        return;
      }
      run(req, res).catch((err: unknown) => {
        console.error("[approval] page failed", (err as Error).message);
        if (!res.headersSent) sendPage(res, 500, "Something went wrong", "Please try again in a few minutes.");
      });
    };

  router.get("/amber/approve/:token", page(async (req, res) => {
    const claim = await open(String(req.params.token));
    const summary = claim && (await loadSummary(pool, claim.clientId));
    if (!summary) return refuse(res);
    const csrf = crypto.randomBytes(24).toString("base64url");
    res.cookie(COOKIE, csrf, { httpOnly: true, secure: true, sameSite: "strict", path: "/amber/approve", maxAge: DAY_MS });
    const { privacy, terms, dataProcessing } = billing.links;
    sendDocument(res, 200, `Approve ${summary.schoolName}`, summaryPage(summary, csrf, !(privacy && terms && dataProcessing)));
  }));

  /** Records the answer and moves the client in one transaction. False if someone got there first. */
  const decide = async (
    claim: { approvalId: string; clientId: string; version: number },
    decision: "approved" | "changes_requested" | "rejected",
    note: string,
  ) =>
    withTransaction(pool, async (db) => {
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

  router.post("/amber/approve/:token", form, page(async (req, res) => {
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1];
    const given = String(req.body?.csrf ?? "");
    if (!cookie || cookie !== given) {
      sendPage(res, 403, "That page had expired", "Open the link in your email again.");
      return;
    }
    const claim = await open(String(req.params.token));
    if (!claim) return refuse(res);
    const decision = String(req.body.decision);
    const note = String(req.body.note ?? "").trim().slice(0, 1000);
    if (decision !== "approved" && decision !== "changes_requested" && decision !== "rejected") return refuse(res);
    if (decision === "changes_requested" && !note) {
      sendPage(res, 400, "Add a note", "Go back and say what the school should change.");
      return;
    }
    const summary = (await loadSummary(pool, claim.clientId))!;
    if (!(await decide(claim, decision, note))) return refuse(res);
    const send = (to: string, mail: { subject: string; text: string }) =>
      deps.sendEmail({ clientId: claim.clientId, to, ...mail, copyGrant: false }).catch((err: unknown) => {
        console.error("[approval] email failed", (err as Error).message);
        return false;
      });

    if (decision === "rejected") {
      sendPage(res, 200, "Rejected", "The school is not live. Cancel and refund in Stripe by hand.");
      return;
    }
    if (decision === "changes_requested") {
      const token = await createMagicLink(pool, claim.clientId, "onboarding", new Date(deps.now().getTime() + 7 * DAY_MS));
      const sent = await send(summary.contactEmail,
        changesRequested(note, `${billing.publicBaseUrl}/amber/magic?t=${token}`));
      sendPage(res, 200, "Changes requested",
        sent ? "The school has been emailed your note and a link to edit." : "The school is not live, but the email to them FAILED. Contact them yourself.");
      return;
    }

    // A dry-run number never rings, so a school must not be told it is theirs.
    const sent = await send(summary.dryRun ? billing.notifyEmail : summary.contactEmail,
      welcome(summary, billing, deps.capBehaviour));
    await send(billing.notifyEmail, {
      subject: `Amber: ${summary.schoolName} is live`,
      text: `Approved. Number: ${summary.number}. Client id: ${claim.clientId}${sent ? "" : "\n\nThe welcome email FAILED to send."}`,
    });
    sendPage(res, 200, "Approved",
      sent ? "The receptionist is live and the welcome email has been sent." : "The receptionist is live, but the welcome email FAILED to send.");
  }));

  return router;
}
