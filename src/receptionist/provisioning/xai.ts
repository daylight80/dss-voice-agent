import { refuseLiveNumber } from "./live-number.js";
import { request, type HttpDeps } from "./request.js";
import type { PhoneRegistrar } from "./run.js";

export type XaiDeps = HttpDeps & { apiKey: string };

const BASE = "https://api.x.ai/v2/phone-numbers";

export function createXaiRegistrar(deps: XaiDeps): PhoneRegistrar {
  const headers = { authorization: `Bearer ${deps.apiKey}`, "content-type": "application/json" };

  async function idsFor(e164: string): Promise<string[]> {
    const ids: string[] = [];
    let token = "";
    do {
      const url = token ? `${BASE}?pagination_token=${encodeURIComponent(token)}` : BASE;
      const page = await request(deps, "xAI number list", url, { method: "GET", headers });
      for (const item of page.phone_numbers ?? []) {
        if (item.phone_number === e164) ids.push(item.phone_number_id);
      }
      token = page.pagination_token ?? "";
    } while (token);
    return ids;
  }

  const remove = async (id: string) => {
    await request(deps, "xAI number removal", `${BASE}/${encodeURIComponent(id)}`, { method: "DELETE", headers });
  };

  return {
    /**
     * The signing secret is shown once, so a registration left by an earlier
     * attempt or an earlier client cannot be reused. It is removed first.
     */
    async register({ e164, name, webhookUrl }) {
      refuseLiveNumber(e164);
      for (const id of await idsFor(e164)) await remove(id);
      const made = await request(deps, "xAI registration", BASE, {
        method: "POST",
        headers,
        body: JSON.stringify({
          origin: "byo_trunk",
          name,
          phone_number: e164,
          webhook: { name, url: webhookUrl },
        }),
      });
      const id = made?.phone_number?.phone_number_id;
      const secret = made?.webhook?.dispatch_signing_secret;
      if (!id || !secret) throw new Error("xAI registration returned no id or signing secret");
      return { id, secret };
    },
    remove,
  };
}
