/**
 * The few Twilio calls provisioning needs, over its REST API. Bundles are only
 * ever read.
 */

import { request, type Fetch } from "./http.js";

export type OwnedNumber = { sid: string; e164: string; status: string };

export type TwilioApi = {
  bundleStatus: (bundleSid: string) => Promise<string>;
  findOwned: (friendlyName: string) => Promise<OwnedNumber | undefined>;
  findAvailable: (type: "mobile" | "local") => Promise<string | undefined>;
  buy: (order: { e164: string; bundleSid: string; addressSid?: string; friendlyName: string }) => Promise<OwnedNumber>;
  getNumber: (sid: string) => Promise<OwnedNumber>;
  placeCall: (call: { to: string; from: string; twiml: string }) => Promise<string>;
  /** Take the number off its trunk, delete the trunk and give the number up. */
  release: (number: { numberSid: string; trunkSid?: string }) => Promise<void>;
  /** Create or complete the trunk of this name. Safe to repeat. */
  ensureTrunk: (trunk: { friendlyName: string; secure: boolean; originationUrl: string; numberSid: string }) => Promise<string>;
};

type RawNumber = { sid: string; phone_number: string; status?: string };
type Page = { meta?: { next_page_url?: string | null } };

const owned = (raw: RawNumber): OwnedNumber => ({ sid: raw.sid, e164: raw.phone_number, status: raw.status ?? "in-use" });

export function twilioApi(
  keys: { accountSid: string; keySid: string; keySecret: string },
  fetcher: Fetch = fetch,
): TwilioApi {
  const headers = { Authorization: `Basic ${Buffer.from(`${keys.keySid}:${keys.keySecret}`).toString("base64")}` };
  const account = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(keys.accountSid)}`;
  const trunks = "https://trunking.twilio.com/v1/Trunks";
  const get = <T>(url: string) => request<T>(fetcher, "Twilio", url, { headers });
  const post = <T>(url: string, form: Record<string, string>) =>
    request<T>(fetcher, "Twilio", url, { method: "POST", headers, body: new URLSearchParams(form) });

  /** Every item of a paged trunking list. */
  async function all<T>(url: string, key: string): Promise<T[]> {
    const items: T[] = [];
    for (let next: string | null | undefined = `${url}?PageSize=100`; next; ) {
      const page: Page & Record<string, unknown> = await get(next);
      items.push(...(page[key] as T[]));
      next = page.meta?.next_page_url;
    }
    return items;
  }

  return {
    bundleStatus: async (sid) =>
      (await get<{ status: string }>(
        `https://numbers.twilio.com/v2/RegulatoryCompliance/Bundles/${encodeURIComponent(sid)}`,
      )).status,

    findOwned: async (friendlyName) => {
      const result = await get<{ incoming_phone_numbers: RawNumber[] }>(
        `${account}/IncomingPhoneNumbers.json?FriendlyName=${encodeURIComponent(friendlyName)}`,
      );
      return result.incoming_phone_numbers[0] && owned(result.incoming_phone_numbers[0]);
    },

    findAvailable: async (type) => {
      const result = await get<{ available_phone_numbers: Array<{ phone_number: string }> }>(
        `${account}/AvailablePhoneNumbers/GB/${type === "mobile" ? "Mobile" : "Local"}.json?VoiceEnabled=true&PageSize=1`,
      );
      return result.available_phone_numbers[0]?.phone_number;
    },

    buy: async (order) =>
      owned(await post<RawNumber>(`${account}/IncomingPhoneNumbers.json`, {
        PhoneNumber: order.e164,
        FriendlyName: order.friendlyName,
        BundleSid: order.bundleSid,
        ...(order.addressSid ? { AddressSid: order.addressSid } : {}),
      })),

    getNumber: async (sid) => owned(await get<RawNumber>(`${account}/IncomingPhoneNumbers/${encodeURIComponent(sid)}.json`)),

    placeCall: async ({ to, from, twiml }) =>
      (await post<{ sid: string }>(`${account}/Calls.json`, { To: to, From: from, Twiml: twiml, TimeLimit: "120" })).sid,

    release: async ({ numberSid, trunkSid }) => {
      const remove = (url: string) =>
        request(fetcher, "Twilio", url, { method: "DELETE", headers }).catch((err: unknown) => {
          // Already gone, from an earlier try.
          if (!/returned 404/.test((err as Error).message)) throw err;
        });
      if (trunkSid) {
        await remove(`${trunks}/${encodeURIComponent(trunkSid)}/PhoneNumbers/${encodeURIComponent(numberSid)}`);
        await remove(`${trunks}/${encodeURIComponent(trunkSid)}`);
      }
      await remove(`${account}/IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`);
    },

    ensureTrunk: async ({ friendlyName, secure, originationUrl, numberSid }) => {
      const existing = (await all<{ sid: string; friendly_name: string }>(trunks, "trunks"))
        .find((trunk) => trunk.friendly_name === friendlyName);
      const sid = existing?.sid ?? (await post<{ sid: string }>(trunks, {
        FriendlyName: friendlyName,
        Secure: String(secure),
        TransferMode: "enable-all",
        TransferCallerId: "from-transferee",
      })).sid;

      const urls = await all<{ sip_url: string }>(`${trunks}/${sid}/OriginationUrls`, "origination_urls");
      if (!urls.some((url) => url.sip_url === originationUrl)) {
        await post(`${trunks}/${sid}/OriginationUrls`, {
          FriendlyName: friendlyName,
          SipUrl: originationUrl,
          Priority: "1",
          Weight: "1",
          Enabled: "true",
        });
      }
      const numbers = await all<{ sid: string }>(`${trunks}/${sid}/PhoneNumbers`, "phone_numbers");
      if (!numbers.some((number) => number.sid === numberSid)) {
        await post(`${trunks}/${sid}/PhoneNumbers`, { PhoneNumberSid: numberSid });
      }
      return sid;
    },
  };
}
