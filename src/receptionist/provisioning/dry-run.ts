/** Stand-ins used while PROVISIONING_DRY_RUN is on: they log, and call nobody. */

import crypto from "node:crypto";
import type { Pool } from "../db/pool.js";
import type { TwilioApi } from "./twilio.js";
import type { XaiPhones } from "./xai.js";

const log = (what: string) => console.log(`[provision, dry run] would ${what}`);

export function dryRunTwilio(pool: Pool): TwilioApi {
  return {
    bundleStatus: async () => (log("check the regulatory bundle"), "twilio-approved"),
    findOwned: async () => undefined,
    findAvailable: async (type) => {
      log(`search for a UK ${type} number`);
      // 07700 900000 to 900999 are reserved by Ofcom for fiction, so none belongs to anyone.
      const used = await pool.query<{ e164: string }>("select e164 from client_numbers");
      const taken = new Set(used.rows.map((row) => row.e164));
      return Array.from({ length: 1000 }, (_, i) => `+447700900${String(i).padStart(3, "0")}`).find((n) => !taken.has(n));
    },
    buy: async (order) => (log("buy a number"), { sid: `dry-${crypto.randomUUID()}`, e164: order.e164, status: "in-use" }),
    getNumber: async (sid) => ({ sid, e164: "", status: "in-use" }),
    placeCall: async () => (log("make the test call"), `dry-${crypto.randomUUID()}`),
    release: async () => log("release the number"),
    ensureTrunk: async () => (log("create the SIP trunk and attach the number"), `dry-${crypto.randomUUID()}`),
  };
}

export const dryRunXai: XaiPhones = {
  findByNumber: async () => undefined,
  create: async () => (log("register the number with xAI"), {
    id: `dry-${crypto.randomUUID()}`,
    secret: `dry-${crypto.randomBytes(24).toString("hex")}`,
  }),
  remove: async () => log("remove the xAI registration"),
};
