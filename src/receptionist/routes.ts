import express from "express";
import type { AdminDeps } from "./admin/actions.js";
import { createAdminRouter } from "./admin/pages.js";
import { createApprovalRouter } from "./approval/pages.js";
import { createIncomingHandler, type IncomingDeps } from "./calls/handle-incoming.js";
import { createOnboardingRouter } from "./onboarding/pages.js";
import { createBillingRouter, type BillingDeps } from "./stripe/billing.js";

export type ReceptionistDeps = IncomingDeps & {
  /** Absent only in tests of the call routes. */
  billing?: BillingDeps;
  onSubmitted?: (clientId: string) => void;
  admin?: Pick<AdminDeps, "provision" | "release">;
};

export function createReceptionistRouter(deps: ReceptionistDeps): express.Router {
  const router = express.Router();
  router.post("/webhooks/xai/incoming/:clientId", createIncomingHandler(deps));
  if (deps.billing) {
    router.use(createBillingRouter(deps.billing));
    router.use(createOnboardingRouter({
      ...deps.billing,
      encryptionKey: deps.encryptionKey,
      onSubmitted: deps.onSubmitted,
    }));
    const approval = { ...deps.billing, capBehaviour: deps.calls.capBehaviour };
    router.use(createApprovalRouter(approval));
    if (deps.admin) router.use(createAdminRouter({ ...approval, ...deps.admin, encryptionKey: deps.encryptionKey }));
  }
  return router;
}
