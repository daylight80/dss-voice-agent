import { LIVE_DSS_NUMBER, refuseLiveNumber } from "./live-number.js";
import { request, ServiceError, type HttpDeps } from "./request.js";
import type { NumberKind, NumberProvider } from "./run.js";

export type TwilioDeps = HttpDeps & { accountSid: string; keySid: string; keySecret: string };

export type TwilioProvider = NumberProvider & {
  placeCall(input: { to: string; from: string; twiml: string }): Promise<{ sid: string }>;
  /** Releases a number back to Twilio. Safe to run again if the number is already gone. */
  releaseNumber(input: { e164: string; numberSid: string; trunkSid?: string | null }): Promise<void>;
};

type Listed = { sid: string; phone_number: string; friendly_name: string; trunk_sid: string | null };
type Trunk = { sid: string; friendly_name: string; secure: boolean };

export function createTwilioProvider(deps: TwilioDeps): TwilioProvider {
  const authorization = `Basic ${Buffer.from(`${deps.keySid}:${deps.keySecret}`).toString("base64")}`;
  const account = `https://api.twilio.com/2010-04-01/Accounts/${deps.accountSid}`;
  const trunking = "https://trunking.twilio.com/v1/Trunks";

  const get = (label: string, url: string) => request(deps, label, url, { method: "GET", headers: { authorization } });
  const post = (label: string, url: string, form: Record<string, string>) =>
    request(deps, label, url, {
      method: "POST",
      headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
  const del = (label: string, url: string) => request(deps, label, url, { method: "DELETE", headers: { authorization } });

  async function delIgnoreMissing(label: string, url: string): Promise<void> {
    try {
      await del(label, url);
    } catch (err) {
      if (err instanceof ServiceError && err.status === 404) return;
      throw err;
    }
  }

  async function incoming(query: Record<string, string>): Promise<Listed[]> {
    const url = `${account}/IncomingPhoneNumbers.json?${new URLSearchParams(query)}`;
    return (await get("Twilio number list", url)).incoming_phone_numbers ?? [];
  }

  async function findTrunk(name: string): Promise<Trunk | undefined> {
    let url: string | null = `${trunking}?PageSize=100`;
    while (url) {
      const page: any = await get("Twilio trunk list", url);
      const found = (page.trunks as Trunk[]).find((trunk) => trunk.friendly_name === name);
      if (found) return found;
      url = page.meta?.next_page_url ?? null;
    }
    return undefined;
  }

  /** Reads the live line's trunk so new trunks match it. Nothing on it is written. */
  async function liveTrunkIsSecure(): Promise<boolean> {
    const live = (await incoming({ PhoneNumber: LIVE_DSS_NUMBER })).find((n) => n.phone_number === LIVE_DSS_NUMBER);
    if (!live?.trunk_sid) throw new Error("The live line's trunk could not be read, so no trunk was made");
    return Boolean((await get("Twilio trunk read", `${trunking}/${live.trunk_sid}`)).secure);
  }

  return {
    async checkBundle(sid) {
      const url = `https://numbers.twilio.com/v2/RegulatoryCompliance/Bundles/${encodeURIComponent(sid)}`;
      return { status: String((await get("Twilio bundle check", url)).status) };
    },

    async search(kind: NumberKind, areaCode?: string) {
      const query = new URLSearchParams({ VoiceEnabled: "true", PageSize: "5" });
      if (kind === "local" && areaCode) query.set("Contains", `+44${areaCode.replace(/^0/, "")}`);
      const type = kind === "local" ? "Local" : "Mobile";
      const found = await get("Twilio number search", `${account}/AvailablePhoneNumbers/GB/${type}.json?${query}`);
      const e164 = found.available_phone_numbers?.[0]?.phone_number;
      return e164 ? { e164 } : undefined;
    },

    async findOwned(friendlyName, known) {
      const found = (await incoming({ FriendlyName: friendlyName })).find(
        (n) => n.friendly_name === friendlyName && !known?.has(n.phone_number),
      );
      return found ? { sid: found.sid, e164: found.phone_number } : undefined;
    },

    async owns(numberSid) {
      try {
        await get("Twilio number read", `${account}/IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`);
        return true;
      } catch (err) {
        if (err instanceof ServiceError && err.status === 404) return false;
        throw err;
      }
    },

    async buy(input) {
      refuseLiveNumber(input.e164);
      const made = await post("Twilio number purchase", `${account}/IncomingPhoneNumbers.json`, {
        PhoneNumber: input.e164,
        BundleSid: input.bundleSid,
        FriendlyName: input.friendlyName,
        ...(input.addressSid ? { AddressSid: input.addressSid } : {}),
      });
      return { sid: made.sid };
    },

    /** Safe to run again: it finishes whatever an earlier attempt left undone. */
    async createTrunk({ name, e164, numberSid }) {
      refuseLiveNumber(e164);
      const trunk: Trunk =
        (await findTrunk(name)) ??
        (await post("Twilio trunk create", trunking, {
          FriendlyName: name,
          TransferMode: "enable-all",
          TransferCallerId: "from-transferee",
          Secure: String(await liveTrunkIsSecure()),
        }));
      const base = `${trunking}/${trunk.sid}`;
      const sipUrl = `sip:${e164}@sip.voice.x.ai;transport=tls`;
      const urls = (await get("Twilio origination list", `${base}/OriginationUrls`)).origination_urls ?? [];
      if (!urls.some((u: { sip_url: string }) => u.sip_url === sipUrl)) {
        await post("Twilio origination create", `${base}/OriginationUrls`, {
          FriendlyName: name,
          SipUrl: sipUrl,
          Priority: "1",
          Weight: "1",
          Enabled: "true",
        });
      }
      const attached = (await get("Twilio trunk numbers", `${base}/PhoneNumbers`)).phone_numbers ?? [];
      if (!attached.some((n: { sid: string }) => n.sid === numberSid)) {
        await post("Twilio trunk attach", `${base}/PhoneNumbers`, { PhoneNumberSid: numberSid });
      }
      return { sid: trunk.sid };
    },

    async placeCall({ to, from, twiml }) {
      refuseLiveNumber(to);
      const made = await post("Twilio test call", `${account}/Calls.json`, { To: to, From: from, Twiml: twiml });
      return { sid: made.sid };
    },

    async releaseNumber({ e164, numberSid, trunkSid }) {
      refuseLiveNumber(e164);
      let trunk = trunkSid?.trim() || "";
      try {
        const owned = await get(
          "Twilio number read",
          `${account}/IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`,
        );
        if (typeof owned?.phone_number === "string") refuseLiveNumber(owned.phone_number);
        if (!trunk && typeof owned?.trunk_sid === "string") trunk = owned.trunk_sid;
      } catch (err) {
        if (err instanceof ServiceError && err.status === 404) return;
        throw err;
      }
      if (trunk) {
        await delIgnoreMissing(
          "Twilio trunk detach",
          `${trunking}/${encodeURIComponent(trunk)}/PhoneNumbers/${encodeURIComponent(numberSid)}`,
        );
      }
      await delIgnoreMissing(
        "Twilio number release",
        `${account}/IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`,
      );
    },
  };
}
