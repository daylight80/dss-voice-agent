import express from "express";
import { handleClientIncoming } from "./calls/handle-incoming.js";
import type { ReceptionistRuntime } from "./runtime.js";
import { handleCheckout } from "./stripe/http.js";

/**
 * Routes under /amber, plus the per-client xAI webhook.
 * While the module is off, the webhook answers 404 and the legacy route is untouched.
 */
export function createReceptionistRouter(runtime?: ReceptionistRuntime): express.Router {
  const router = express.Router();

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

  return router;
}
