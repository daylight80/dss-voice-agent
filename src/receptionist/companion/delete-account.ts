import { SUPPORT_EMAIL } from "../email-design.js";
import type express from "express";
import { sendPage } from "../web/html.js";

const MAIL = SUPPORT_EMAIL;

/** Public page for Google Play: how to ask for an account to be deleted. It must match delete-school.ts. */
export function deleteAccountPage(res: express.Response): void {
  sendPage(
    res,
    200,
    "Delete your AI Call Assist account",
    `<p>AI Call Assist is provided by Driving School Solutions Limited.</p>
<h2>How to ask</h2>
<p>Email ${MAIL} from the email address on your school account.</p>
<p><a href="mailto:${MAIL}?subject=Delete%20my%20account">Email us to delete my account</a></p>
<p>We will check it is you, delete the account within 30 days and email you to confirm. Cancel any paid plan first, or ask us to do it in the same email.</p>
<h2>What we delete</h2>
<ul>
<li>Your school's details, contact names and phone numbers</li>
<li>Calls, transcripts, enquiries and remembered caller names</li>
<li>Website scan results and receptionist scripts</li>
<li>App sign-ins, your password and notification tokens</li>
</ul>
<h2>What we keep</h2>
<ul>
<li>Billing records, including usage records and billing notifications, for six years after the end of our relationship, to meet tax and accounting requirements.</li>
<li>A record of actions on the account, without its details. We automatically delete this record two years after your account closes.</li>
<li>The email address and any mobile number used for a free trial, so a second trial is not given during this period. We automatically delete these two years after your account closes.</li>
</ul>
<p>If we delete your account before it has closed, these two-year periods start on the day we delete it. If your account has already closed, deleting it does not restart them.</p>`,
  );
}
