/**
 * A client may only be quoted prices on their confirmed list.
 * With no confirmed prices, any pound amount is unknown. A dollar amount is always unknown.
 */
export function mentionsUnknownClientPrice(text: string, allowedPence: readonly number[]): boolean {
  if (/\$\s?\d/.test(text)) return true;
  const allowed = new Set(allowedPence);
  for (const found of poundAmounts(text)) {
    if (!allowed.has(found.pence)) return true;
  }
  return false;
}

export function redactUnknownPrices(text: string, allowedPence: readonly number[]): string {
  const allowed = new Set(allowedPence);
  const withoutDollars = text.replace(/\$\s?\d[\d,]*(?:\.\d{1,2})?/g, "[price removed]");
  return withoutDollars.replace(POUND, (full) => {
    const parsed = poundAmounts(full)[0];
    if (!parsed) return full;
    return allowed.has(parsed.pence) ? full : "[price removed]";
  });
}

const POUND = /£\s?(?:\d{1,3}(?:,\d{3})*|\d+)(?:\.\d{1,2})?/g;

function poundAmounts(text: string): Array<{ pence: number }> {
  const found: Array<{ pence: number }> = [];
  for (const match of text.matchAll(/£\s?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?/g)) {
    const whole = Number(match[1].replace(/,/g, ""));
    const decimals = match[2];
    const pence = decimals === undefined ? whole * 100 : whole * 100 + Number((decimals + "00").slice(0, 2));
    if (Number.isInteger(pence)) found.push({ pence });
  }
  return found;
}
