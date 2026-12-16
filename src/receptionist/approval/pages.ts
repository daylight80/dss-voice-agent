import type express from "express";
import { receptionistConfig } from "../config.js";
import { planByKey, formatMonthlyPrice } from "../plans.js";
import type { ReceptionistRuntime } from "../runtime.js";
import { escapeHtml } from "../web/html.js";
import {
  approvalCsrf,
  approvalCsrfMatches,
  decideApproval,
  welcomeEmail,
  type ApprovalDecision,
} from "./flow.js";
import { hashToken } from "../tokens.js";

const END = (tag: string) => "<" + "/" + tag + ">";

export async function handleApproval(req: express.Request, res: express.Response, runtime: ReceptionistRuntime): Promise<void> {
  const token = typeof req.query.t === "string" ? req.query.t : String(req.body?.t ?? "");
  const now = runtime.now?.() ?? new Date();
  if (req.method === "GET") {
    await show(res, runtime, token, now);
    return;
  }
  if (!approvalCsrfMatches(token, runtime.encryptionKey, String(req.body?.csrf ?? ""))) {
    send(res, 400, "Please try again", "<p>The form expired. Open the link from the email again.</p>");
    return;
  }
  const decision = String(req.body?.decision ?? "");
  if (decision !== "approved" && decision !== "changes_requested" && decision !== "rejected") {
    send(res, 400, "Please try again", "<p>Choose approve, request changes, or reject.</p>");
    return;
  }
  const result = await decideApproval(runtime.pool, {
    token,
    decision: decision as ApprovalDecision,
    note: String(req.body?.note ?? "").slice(0, 1000),
    key: runtime.encryptionKey,
    now,
  });
  if (!result.ok) {
    send(res, 400, "This link cannot be used", `<p>${escapeHtml(result.reason)}</p>`);
    return;
  }
  if (decision === "approved") {
    await sendWelcome(runtime, result.clientId);
    send(res, 200, "Approved", "<p>The receptionist is live. The school has been emailed.</p>");
    return;
  }
  send(res, 200, decision === "rejected" ? "Rejected" : "Changes requested", "<p>The decision is saved. The school is not live.</p>");
}

async function show(res: express.Response, runtime: ReceptionistRuntime, token: string, _now: Date): Promise<void> {
  const found = await runtime.pool.query<{ client_id: string }>(
    `select client_id from magic_links where token_hash = $1 and purpose = 'approval' and used_at is null and expires_at > now()`,
    [hashToken(token)],
  );
  const clientId = found.rows[0]?.client_id;
  if (!clientId) {
    send(res, 400, "This link cannot be used", "<p>The link is missing, expired, or already used.</p>");
    return;
  }
  const client = await runtime.pool.query<{ school_name: string; plan: string; assistant_name: string; e164: string | null }>(
    `select c.school_name, c.plan::text, c.assistant_name, n.e164
     from clients c left join client_numbers n on n.client_id = c.id and n.status = 'active' where c.id = $1`,
    [clientId],
  );
  const facts = await runtime.pool.query<{ field: string; value: unknown; source_url: string; confidence: string }>(
    `select field, value, source_url, confidence from scan_facts where client_id = $1 order by field`,
    [clientId],
  );
  const script = await runtime.pool.query<{ greeting: string }>(
    `select greeting from script_versions where client_id = $1 order by version desc limit 1`,
    [clientId],
  );
  const row = client.rows[0];
  const plan = planByKey(row?.plan ?? "");
  const sources = facts.rows
    .map(
      (fact) =>
        `<li>${escapeHtml(fact.field)} (${escapeHtml(fact.confidence)}): ${escapeHtml(JSON.stringify(fact.value))} <a href="${escapeHtml(fact.source_url)}">Source</a></li>`,
    )
    .join("");
  const csrf = approvalCsrf(token, runtime.encryptionKey);
  send(
    res,
    200,
    "Approve this receptionist",
    [
      `<p>${escapeHtml(row?.school_name ?? "")}. Plan: ${escapeHtml(plan?.label ?? "")}, ${escapeHtml(plan ? formatMonthlyPrice(plan.pricePence) : "")}.</p>`,
      `<p>Number: ${escapeHtml(row?.e164 ?? "not assigned")}</p>`,
      `<p>${escapeHtml(script.rows[0]?.greeting ?? "")}</p>`,
      `<h2>Facts from the website scan</h2>`,
      `<ul>${sources || "<li>No scan facts.</li>"}</ul>`,
      `<form method="post" action="/amber/approval">`,
      `<input type="hidden" name="t" value="${escapeHtml(token)}">`,
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`,
      `<label for="note">Note, if you are requesting changes</label>`,
      `<textarea id="note" name="note"></textarea>`,
      `<button type="submit" name="decision" value="approved">Approve</button>`,
      `<button type="submit" name="decision" value="changes_requested">Request changes</button>`,
      `<button type="submit" name="decision" value="rejected">Reject</button>`,
      END("form"),
    ].join(""),
  );
}

async function sendWelcome(runtime: ReceptionistRuntime, clientId: string): Promise<void> {
  const found = await runtime.pool.query<{ school_name: string; assistant_name: string; contact_email: string; plan: string; e164: string | null; greeting: string | null }>(
    `select c.school_name, c.assistant_name, c.contact_email, c.plan::text, n.e164, s.greeting
     from clients c
     left join client_numbers n on n.client_id = c.id and n.status = 'active'
     left join script_versions s on s.client_id = c.id
     where c.id = $1
     order by s.version desc limit 1`,
    [clientId],
  );
  const row = found.rows[0];
  if (!row || !runtime.sendMail) return;
  const plan = planByKey(row.plan);
  const message = welcomeEmail({
    school: row.school_name,
    assistant: row.assistant_name || "Amber",
    number: row.e164 || "",
    greeting: row.greeting || "",
    plan: plan ? `${plan.label}, ${formatMonthlyPrice(plan.pricePence)}` : row.plan,
  });
  await runtime.sendMail({ to: row.contact_email, subject: message.subject, text: message.text });
  const grant = receptionistConfig.adminEmail;
  if (grant) await runtime.sendMail({ to: grant, subject: `${row.school_name} is live`, text: `${row.school_name} is live on ${row.e164 ?? "its number"}.` });
}

function send(res: express.Response, status: number, title: string, body: string): void {
  const html = [
    "<!DOCTYPE html><html lang=\"en-GB\"><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    `<title>${escapeHtml(title)}</title>`,
    `<link rel="stylesheet" href="/amber/static/amber.css">`,
    END("head"),
    "<body><main>",
    `<h1>${escapeHtml(title)}</h1>`,
    body,
    END("main"),
    END("body"),
    END("html"),
  ].join("");
  res.status(status).set({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'self'; font-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  }).send(html);
}
