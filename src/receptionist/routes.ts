import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleClientIncoming, handlePoolIncoming } from "./calls/handle-incoming.js";
import type { ReceptionistRuntime } from "./runtime.js";
import { handleBillingPortal, handleBillingReturn, handleCheckout, handleStripeWebhook, handleTopup, handleTopupThanks, handleWelcome } from "./stripe/http.js";
import { handleMagicLink, handleOnboarding } from "./onboarding/pages.js";
import { handleApproval } from "./approval/pages.js";
import { handleAdmin } from "./admin/pages.js";
import { runDryRunTestCall, requestApproval } from "./approval/flow.js";
import { mountCompanionApi } from "./companion/routes.js";

/**
 * Routes under /amber, plus the per-client xAI webhook.
 * While the module is off, the webhook answers 404 and the legacy route is untouched.
 */
export function createReceptionistRouter(runtime?: ReceptionistRuntime): express.Router {
  const router = express.Router();
  router.use("/amber/static", express.static(staticDirectory(), { fallthrough: false, maxAge: "1d" }));
  mountCompanionApi(router, runtime);
  const guard = (res: express.Response, run: () => Promise<void>) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    void run().catch((err: unknown) => {
      console.error("[onboarding] failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).type("text/plain").send("Something went wrong");
    });
  };

  router.get("/amber/magic", (req, res) => guard(res, () => handleMagicLink(req, res, runtime!)));
  router.post("/amber/magic", (req, res) => guard(res, () => handleMagicLink(req, res, runtime!)));
  router.get("/amber/onboarding/website", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.post("/amber/onboarding/website", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.get("/amber/onboarding/scan", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.get("/amber/onboarding", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.post("/amber/onboarding", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.get("/amber/onboarding/review", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.post("/amber/onboarding/submit", (req, res) => guard(res, () => handleOnboarding(req, res, runtime!)));
  router.get("/amber/approval", (req, res) => guard(res, () => handleApproval(req, res, runtime!)));
  router.post("/amber/approval", (req, res) => guard(res, () => handleApproval(req, res, runtime!)));
  router.get("/amber/admin/magic", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin/magic", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.get("/amber/admin/login", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin/login", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin/password", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.get("/amber/admin/account", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin/account", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin/logout", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.get("/amber/admin", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.get("/amber/admin/clients/:id", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));
  router.post("/amber/admin/clients/:id", (req, res) => guard(res, () => handleAdmin(req, res, runtime!)));

  router.get("/amber/checkout", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    void handleCheckout(req, res, runtime).catch((err: unknown) => {
      console.error("[stripe] checkout failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).type("text/plain").send("Checkout failed");
    });
  });

  router.get("/amber/welcome", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    void handleWelcome(req, res, runtime).catch((err: unknown) => {
      console.error("[stripe] welcome failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).type("text/plain").send("Welcome failed");
    });
  });

  router.get("/amber/topup", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    void handleTopup(req, res, runtime).catch((err: unknown) => {
      console.error("[stripe] top-up failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).type("text/plain").send("Top-up failed");
    });
  });

  router.get("/amber/topup/thanks", (_req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    handleTopupThanks(_req, res);
  });

  router.get("/amber/billing/portal", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    void handleBillingPortal(req, res, runtime).catch((err: unknown) => {
      console.error("[stripe] billing portal failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).type("text/plain").send("Billing failed");
    });
  });

  router.post("/amber/billing/portal", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    void handleBillingPortal(req, res, runtime).catch((err: unknown) => {
      console.error("[stripe] billing portal failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).type("text/plain").send("Billing failed");
    });
  });

  router.get("/amber/billing/return", (_req, res) => {
    if (!runtime?.enabled) {
      res.status(404).type("text/plain").send("Not available");
      return;
    }
    handleBillingReturn(_req, res);
  });

  router.post("/amber/stripe/webhook", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).json({ error: "not found" });
      return;
    }
    void handleStripeWebhook(req, res, runtime).catch((err: unknown) => {
      console.error("[stripe] webhook failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).json({ error: "webhook failed" });
    });
  });

  router.post("/webhooks/xai/incoming/:clientId", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).json({ error: "not found" });
      return;
    }
    void handleClientIncoming(req, res, runtime).catch((err: unknown) => {
      console.error("[receptionist] webhook failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    });
  });

  router.post("/webhooks/xai/pool/:poolId", (req, res) => {
    if (!runtime?.enabled) {
      res.status(404).json({ error: "not found" });
      return;
    }
    void handlePoolIncoming(req, res, runtime).catch((err: unknown) => {
      console.error("[receptionist] pool webhook failed", err instanceof Error ? err.message : "error");
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    });
  });

  return router;
}

function staticDirectory(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const beside = path.join(here, "web/static");
  const fromDist = path.join(here, "../../src/receptionist/web/static");
  if (fs.existsSync(beside)) return beside;
  return fromDist;
}
