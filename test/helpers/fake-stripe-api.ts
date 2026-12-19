/** An in-memory stand-in for the few Stripe endpoints overage uses. The real SDK runs against it. */
export function fakeStripeApi() {
  const requests: Array<{ method: string; path: string }> = [];
  const items: Array<Record<string, string>> = [];
  const invoices: Array<Record<string, string>> = [];
  const sent: string[] = [];
  const subscription = { status: "active", cancel_at_period_end: false };
  /** Each entry makes the next matching POST fail once. "after": the work was done, the reply lost. */
  const faults: Array<{ path: RegExp; after?: boolean }> = [];
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const list = (rows: Array<Record<string, string>>, customer: string | null) => ({
    object: "list",
    has_more: false,
    data: rows
      .filter((row) => row.customer === customer)
      .map((row) => ({ id: row.id, metadata: { period_id: row["metadata[period_id]"] } })),
  });

  function route(method: string, url: URL, body: Record<string, string>): Response {
    const path = url.pathname;
    if (path.startsWith("/v1/subscriptions/")) {
      return json({ id: "sub_1", customer: "cus_1", items: { data: [] }, metadata: {}, ...subscription });
    }
    if (path === "/v1/invoiceitems") {
      if (method === "GET") return json(list(items, url.searchParams.get("customer")));
      const item = { id: `ii_${items.length + 1}`, ...body };
      items.push(item);
      return json(item);
    }
    if (path === "/v1/invoices") {
      if (method === "GET") return json(list(invoices, url.searchParams.get("customer")));
      const invoice = { id: `in_${invoices.length + 1}`, status: "draft", ...body };
      invoices.push(invoice);
      return json(invoice);
    }
    const one = path.match(/^\/v1\/invoices\/([^/]+)$/);
    if (one && method === "GET") {
      const found = invoices.find((invoice) => invoice.id === one[1]);
      return found ? json({ id: found.id, status: found.status }) : json({ error: { message: "missing" } }, 404);
    }
    if (path.endsWith("/send")) {
      const sentInvoice = invoices.find((invoice) => invoice.id === path.split("/")[3]);
      if (sentInvoice) sentInvoice.status = "open";
      sent.push(path.split("/")[3]);
      return json({ id: path.split("/")[3] });
    }
    return json({ error: { message: "unknown route" } }, 404);
  }

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, path: url.pathname });
    const body = Object.fromEntries(new URLSearchParams(typeof init?.body === "string" ? init.body : ""));
    const at = method === "POST" ? faults.findIndex((f) => f.path.test(url.pathname)) : -1;
    if (at >= 0) {
      const [fault] = faults.splice(at, 1);
      if (fault.after) route(method, url, body);
      return json({ error: { message: "boom" } }, 400);
    }
    return route(method, url, body);
  }) as typeof fetch;

  return { fetchImpl, requests, items, invoices, sent, subscription, faults };
}
