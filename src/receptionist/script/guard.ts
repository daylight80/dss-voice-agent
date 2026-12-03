/**
 * Does text state a price the school has not confirmed? With no confirmed
 * prices, any amount counts.
 */
export function mentionsUnconfirmedPrice(text: string, confirmedPence: Iterable<number>): boolean {
  if (/\$\s?\d/.test(text)) return true;
  const allowed = new Set(confirmedPence);
  const amounts = /£\s?(\d[\d,]*(?:\.\d{1,2})?)|(\d[\d,]*(?:\.\d{1,2})?)\s*(?:pounds|quid)\b/gi;
  for (const match of text.matchAll(amounts)) {
    const pence = Math.round(Number((match[1] ?? match[2]).replace(/,/g, "")) * 100);
    if (!allowed.has(pence)) return true;
  }
  return false;
}
