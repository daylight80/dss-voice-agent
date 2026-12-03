/**
 * Registering a number with xAI. Fields checked against the xAI voice REST
 * reference on 3 December 2026; the signing secret is returned once.
 */

import { request, type Fetch } from "./http.js";

export type XaiPhones = {
  findByNumber: (e164: string) => Promise<string | undefined>;
  create: (phone: { e164: string; name: string; webhookUrl: string; allowedAddresses: string[] }) =>
    Promise<{ id: string; secret: string }>;
  remove: (id: string) => Promise<void>;
};

const BASE = "https://api.x.ai/v2/phone-numbers";

export function xaiPhones(apiKey: () => string, fetcher: Fetch = fetch): XaiPhones {
  const headers = () => ({ Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json" });
  return {
    findByNumber: async (e164) => {
      let token: string | undefined;
      do {
        const page: { phone_numbers: Array<{ phone_number_id: string; phone_number: string }>; pagination_token?: string } =
          await request(fetcher, "xAI", `${BASE}?limit=100${token ? `&pagination_token=${encodeURIComponent(token)}` : ""}`, {
            headers: headers(),
          });
        const found = page.phone_numbers.find((phone) => phone.phone_number === e164);
        if (found) return found.phone_number_id;
        token = page.pagination_token;
      } while (token);
      return undefined;
    },

    create: async ({ e164, name, webhookUrl, allowedAddresses }) => {
      const result = await request<{
        phone_number?: { phone_number_id?: string };
        webhook?: { dispatch_signing_secret?: string };
      }>(fetcher, "xAI", BASE, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          origin: "byo_trunk",
          name,
          phone_number: e164,
          webhook: { name, url: webhookUrl },
          ...(allowedAddresses.length ? { sip_auth: { allowed_addresses: allowedAddresses } } : {}),
        }),
      });
      const id = result.phone_number?.phone_number_id;
      const secret = result.webhook?.dispatch_signing_secret;
      // Without both, the next attempt finds the registration, removes it and starts again.
      if (!id || !secret) throw new Error("xAI did not return an id and a signing secret");
      return { id, secret };
    },

    remove: async (id) => {
      await request(fetcher, "xAI", `${BASE}/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers() });
    },
  };
}
