import express from "express";
import { createIncomingHandler, type IncomingDeps } from "./calls/handle-incoming.js";

export type ReceptionistDeps = IncomingDeps;

export function createReceptionistRouter(deps: ReceptionistDeps): express.Router {
  const router = express.Router();
  router.post("/webhooks/xai/incoming/:clientId", createIncomingHandler(deps));
  return router;
}
