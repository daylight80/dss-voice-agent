/**
 * Grant's decision. Opening the link changes nothing, because email scanners
 * open links; only a button on the page, with its CSRF token, decides.
 */

import crypto from "node:crypto";
import express from "express";
import { createRateLimiter } from "../../mirra-guard.js";
import { html, sendDocument, sendPage } from "../web/html.js";
import { loadSummary, type Summary } from "./summary.js";
import { decide, type ApprovalDeps } from "./decide.js";
import { verifyApprovalToken } from "./tokens.js";

const COOKIE = "amber_approve";
const DAY_MS = 86_400_000;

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
    const done = await decide(deps, claim, decision, note);
    if (!done) return refuse(res);
    sendPage(res, 200, done.title, done.message);
  }));

  return router;
}
