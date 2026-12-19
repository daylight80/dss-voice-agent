import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type AddressLookup = (hostname: string) => Promise<string[]>;

export type UrlSafety =
  | { ok: true; url: URL }
  | { ok: false; reason: "scheme" | "credentials" | "port" | "private" | "empty" };

const BLOCKED_HOSTS = new Set(["metadata.google.internal", "metadata.google.com"]);

/** Default resolver. Tests pass their own so a fixture host need not exist. */
export async function resolveHost(hostname: string): Promise<string[]> {
  if (isIP(hostname)) return [hostname];
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

/**
 * Accept only http(s) on ports 80 and 443, with no user name or password.
 * A missing scheme becomes https. Refuse a host that resolves to a private,
 * loopback, link-local, carrier-grade NAT, multicast, unspecified or cloud
 * metadata address.
 */
export async function checkScanUrl(raw: string, lookup: AddressLookup = resolveHost): Promise<UrlSafety> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  let parsed: URL;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: "scheme" };
  }
  if (parsed.username || parsed.password) return { ok: false, reason: "credentials" };
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "scheme" };
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  if (port !== 80 && port !== 443) return { ok: false, reason: "port" };
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host)) return { ok: false, reason: "private" };
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await lookup(host);
  } catch {
    return { ok: false, reason: "private" };
  }
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address))) {
    return { ok: false, reason: "private" };
  }
  parsed.hostname = host;
  parsed.hash = "";
  return { ok: true, url: parsed };
}

export function sameSite(left: URL, right: URL): boolean {
  return siteHost(left.hostname) === siteHost(right.hostname);
}

export function siteHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

export function isBlockedAddress(address: string): boolean {
  const mapped = address.toLowerCase().replace(/^::ffff:/, "");
  if (mapped.includes(":")) return blockedV6(mapped);
  return blockedV4(mapped);
}

function blockedV4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function blockedV6(address: string): boolean {
  const value = address.toLowerCase();
  if (value === "::" || value === "::1") return true;
  if (value.startsWith("fc") || value.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (value.startsWith("ff")) return true;
  return false;
}
