import type pg from "pg";
import type { JoinOptions } from "../call-session.js";

export type ReceptionistRuntime = {
  enabled: boolean;
  pool: pg.Pool;
  encryptionKey: Buffer;
  connect?: JoinOptions["connect"];
  now?: () => Date;
  fetchImpl?: typeof fetch;
  hangup?: (callId: string) => Promise<void>;
  summarise?: (input: {
    transcript: string;
    details: string;
    outcome: string;
    system?: string;
  }) => Promise<{ summary: string; source: "model" | "fallback" }>;
};
