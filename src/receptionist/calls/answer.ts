import type { ClientStatus } from "../clients/state.js";

const TEST_ONLY = new Set<ClientStatus>(["provisioning", "testing", "awaiting_approval"]);

/**
 * A lapsed trial is not answered at all. A live school, including one whose
 * payment is in the grace period or who has asked to cancel at period end,
 * is answered. Before go-live, only the test caller is answered.
 */
export function shouldAnswerCaller(
  client: { status: ClientStatus; trial_lapsed_at: Date | string | null },
  testCaller: boolean,
  now: Date,
): boolean {
  if (client.trial_lapsed_at) {
    const lapsed = client.trial_lapsed_at instanceof Date ? client.trial_lapsed_at : new Date(client.trial_lapsed_at);
    if (!Number.isNaN(lapsed.getTime()) && lapsed.getTime() <= now.getTime()) return false;
  }
  if (client.status === "active" || client.status === "payment_failed" || client.status === "cancelling") return true;
  return TEST_ONLY.has(client.status) && testCaller;
}
