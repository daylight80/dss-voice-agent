/**
 * An in-memory stand-in for the Twilio and xAI HTTP APIs. The production
 * clients run unchanged against it. Nothing here opens a socket.
 */
export type Recorded = { method: string; url: URL; body: Record<string, unknown> };

export const LIVE = "+442081941993";

export function fakeTelephony() {
  const requests: Recorded[] = [];
  const numbers: Array<{ sid: string; phone_number: string; friendly_name: string; trunk_sid: string | null }> = [
    { sid: "PNlive", phone_number: LIVE, friendly_name: "DSS live", trunk_sid: "TKlive" },
  ];
  const trunks: Array<{ sid: string; friendly_name: string; secure: boolean; transfer_mode: string; urls: string[]; numbers: string[] }> = [
    { sid: "TKlive", friendly_name: "DSS live", secure: true, transfer_mode: "enable-all", urls: [], numbers: ["PNlive"] },
  ];
  const registrations: Array<{ phone_number_id: string; phone_number: string; name: string; url: string }> = [];
  const calls: Array<Record<string, string>> = [];
  const available = { local: ["+441737000001"], mobile: ["+447700900001"] };
  const bundles: Record<string, string> = { BUlocal: "twilio-approved", BUmobile: "twilio-approved" };
  /** Each entry makes the next matching request fail once. */
  const faults: Array<{ method: string; path: RegExp; status?: number; after?: boolean }> = [];
  let counter = 0;

  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

  function route(method: string, url: URL, body: Record<string, string> & { [key: string]: any }): Response {
    const path = url.pathname;
    if (url.host === "numbers.twilio.com") {
      const sid = path.split("/").pop() as string;
      return bundles[sid] ? json({ sid, status: bundles[sid] }) : json({ message: "not found" }, 404);
    }
    if (url.host === "api.twilio.com") {
      if (path.includes("/AvailablePhoneNumbers/GB/")) {
        const list = path.endsWith("Local.json") ? available.local : available.mobile;
        const contains = url.searchParams.get("Contains") ?? "+";
        return json({ available_phone_numbers: list.filter((n) => n.startsWith(contains)).map((n) => ({ phone_number: n })) });
      }
      if (path.endsWith("/IncomingPhoneNumbers.json")) {
        if (method === "GET") {
          const name = url.searchParams.get("FriendlyName");
          return json({ incoming_phone_numbers: numbers.filter((n) => !name || n.friendly_name === name) });
        }
        const bought = { sid: `PN${++counter}`, phone_number: body.PhoneNumber, friendly_name: body.FriendlyName, trunk_sid: null };
        numbers.push(bought);
        return json(bought, 201);
      }
      if (path.includes("/IncomingPhoneNumbers/")) {
        const sid = path.split("/").pop()?.replace(".json", "");
        const at = numbers.findIndex((n) => n.sid === sid);
        if (method === "DELETE") {
          if (at < 0) return json({ message: "not found" }, 404);
          numbers.splice(at, 1);
          return new Response(null, { status: 204 });
        }
        return at >= 0 ? json(numbers[at]) : json({ message: "not found" }, 404);
      }
      if (path.endsWith("/Calls.json")) {
        calls.push(body);
        return json({ sid: `CA${++counter}` }, 201);
      }
    }
    if (url.host === "trunking.twilio.com") {
      const [, , , trunkSid, sub] = path.split("/");
      if (!trunkSid) {
        if (method === "GET") return json({ trunks, meta: { next_page_url: null } });
        const trunk = {
          sid: `TK${++counter}`,
          friendly_name: body.FriendlyName,
          secure: body.Secure === "true",
          transfer_mode: body.TransferMode,
          urls: [] as string[],
          numbers: [] as string[],
        };
        trunks.push(trunk);
        return json(trunk, 201);
      }
      const trunk = trunks.find((t) => t.sid === trunkSid);
      if (!trunk) return json({ message: "not found" }, 404);
      if (!sub) return json(trunk);
      if (sub === "OriginationUrls") {
        if (method === "GET") return json({ origination_urls: trunk.urls.map((sip_url) => ({ sip_url })) });
        trunk.urls.push(body.SipUrl);
        return json({ sip_url: body.SipUrl }, 201);
      }
      if (sub === "PhoneNumbers") {
        const numberSid = path.split("/")[5];
        if (method === "DELETE") {
          const at = trunk.numbers.indexOf(numberSid);
          if (at < 0) return json({ message: "not found" }, 404);
          trunk.numbers.splice(at, 1);
          const number = numbers.find((n) => n.sid === numberSid);
          if (number) number.trunk_sid = null;
          return new Response(null, { status: 204 });
        }
        if (method === "GET") return json({ phone_numbers: trunk.numbers.map((sid) => ({ sid })) });
        trunk.numbers.push(body.PhoneNumberSid);
        const number = numbers.find((n) => n.sid === body.PhoneNumberSid);
        if (number) number.trunk_sid = trunk.sid;
        return json({ sid: body.PhoneNumberSid }, 201);
      }
    }
    if (url.host === "api.x.ai") {
      if (method === "GET") return json({ phone_numbers: registrations });
      if (method === "DELETE") {
        const id = path.split("/").pop();
        const at = registrations.findIndex((r) => r.phone_number_id === id);
        if (at >= 0) registrations.splice(at, 1);
        return new Response(null, { status: 204 });
      }
      const id = `xai-${++counter}`;
      const webhook = body.webhook as unknown as { url: string };
      registrations.push({ phone_number_id: id, phone_number: body.phone_number, name: body.name, url: webhook.url });
      return json({ phone_number: { phone_number_id: id }, webhook: { dispatch_signing_secret: `whsec_${id}` } }, 201);
    }
    return json({ message: "unknown route" }, 404);
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" || init?.body instanceof URLSearchParams ? String(init.body) : "";
    const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    requests.push({ method, url, body });
    const at = faults.findIndex((f) => f.method === method && f.path.test(url.pathname));
    if (at >= 0) {
      const [fault] = faults.splice(at, 1);
      // "after": the service did the work but the reply was lost.
      if (fault.after) route(method, url, body);
      if (fault.status) return json({ message: "secret-response-detail" }, fault.status);
      throw new TypeError("fetch failed");
    }
    return route(method, url, body);
  }) as typeof fetch;

  return { fetchImpl, requests, numbers, trunks, registrations, calls, available, bundles, faults };
}

export type FakeTelephony = ReturnType<typeof fakeTelephony>;
