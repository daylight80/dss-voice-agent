import { request, ServiceError, type HttpDeps } from "./request.js";

const BASE = "https://api.x.ai/v2/phone-numbers";

export type XaiNumber = { id: string; e164: string };
export type XaiCreated = { id?: string; secret?: string; e164?: string };

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/**
 * The xAI calls admin uses for a new pool number. It only ever creates, and
 * removes an ID it is given: unlike the provisioning registrar it never clears
 * a registration to make room.
 */
export function createPoolXaiClient(deps: HttpDeps & { apiKey: string }) {
  const headers = { authorization: `Bearer ${deps.apiKey}`, "content-type": "application/json" };
  return {
    async list(): Promise<XaiNumber[]> {
      const numbers: XaiNumber[] = [];
      let token = "";
      do {
        const url = token ? `${BASE}?pagination_token=${encodeURIComponent(token)}` : BASE;
        const page = await request(deps, "xAI number list", url, { method: "GET", headers });
        if (!Array.isArray(page?.phone_numbers)) throw new Error("malformed xAI number list");
        for (const item of page.phone_numbers) {
          const id = text(item?.phone_number_id);
          const e164 = text(item?.phone_number);
          if (!id || !e164) throw new Error("malformed xAI number list");
          numbers.push({ id, e164 });
        }
        token = page.pagination_token ?? "";
      } while (token);
      return numbers;
    },

    async create(input: { e164: string; name: string; webhookUrl: string }): Promise<XaiCreated> {
      const made = await request(deps, "xAI registration", BASE, {
        method: "POST",
        headers,
        body: JSON.stringify({
          origin: "byo_trunk",
          name: input.name,
          phone_number: input.e164,
          webhook: { name: input.name, url: input.webhookUrl },
        }),
      });
      return {
        id: text(made?.phone_number?.phone_number_id),
        secret: text(made?.webhook?.dispatch_signing_secret),
        e164: text(made?.phone_number?.phone_number),
      };
    },

    /** Already gone counts as removed. */
    async remove(id: string): Promise<void> {
      try {
        await request(deps, "xAI number removal", `${BASE}/${encodeURIComponent(id)}`, { method: "DELETE", headers });
      } catch (err) {
        if (!(err instanceof ServiceError && err.status === 404)) throw err;
      }
    },
  };
}
