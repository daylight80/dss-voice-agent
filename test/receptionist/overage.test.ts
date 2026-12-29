import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import Stripe from "stripe";
import { createApp } from "../../src/index.js";
import { issueAdminLink } from "../../src/receptionist/admin/pages.js";
import { dispatchUsageAlerts } from "../../src/receptionist/calls/usage.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { createLiveStripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { chargeOverage } from "../../src/receptionist/stripe/overage.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";
import { fakeStripeApi } from "../helpers/fake-stripe-api.js";

const NOW = new Date("2027-03-03T12:00:00Z");
const DRAFT = { draft: { customerId: "cus_1", invoiceId: "in_draft" } };

async function school(pool: pg.Pool, over: { customer?: string; end?: string; pence?: number } = {}) {
  const id = await insertClient(pool, { plan: "entry", contactEmail: `${Math.random()}@s.test`, schoolName: "Alpha" });
  const customer = over.customer ?? "cus_1";
  await pool.query("update clients set stripe_customer_id = $2, stripe_subscription_id = $3 where id = $1", [id, customer, `sub_${customer}`]);
  const period = await pool.query<{ id: string }>(
    `insert into usage_periods (client_id, period_start, period_end, allowance_minutes, used_minutes, overage_minutes, overage_pence)
     values ($1, '2027-02-01', $2, 100, 100, 7, $3) returning id`,
    [id, over.end ?? "2027-03-01T00:00:00Z", over.pence ?? 210],
  );
  return { id, periodId: period.rows[0].id };
}

async function run(fn: (ctx: { pool: pg.Pool; api: ReturnType<typeof fakeStripeApi>; charge: (extra?: object) => Promise<number> }) => Promise<void>) {
  const saved = process.env.OVERAGE_CHARGING_FROM;
  process.env.OVERAGE_CHARGING_FROM = "2027-01-01";
  try {
    await withSchema(async (pool) => {
      const api = fakeStripeApi();
      const gateway = createLiveStripeGateway("sk_test_fake", api.fetchImpl);
      await fn({ pool, api, charge: (extra) => chargeOverage(pool, gateway, { now: NOW, ...extra }) });
    });
  } finally {
    if (saved === undefined) delete process.env.OVERAGE_CHARGING_FROM;
    else process.env.OVERAGE_CHARGING_FROM = saved;
  }
}

const billed = async (pool: pg.Pool) =>
  (await pool.query("select overage_billed_at, overage_invoice_item_id from usage_periods")).rows[0];

test("overage: nothing is charged until a start date is set", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    delete process.env.OVERAGE_CHARGING_FROM;
    await school(pool);
    assert.equal(await charge(), 0);
    assert.equal(api.requests.length, 0);
  });
});

test("overage: a finished period goes on the renewal draft, once", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    const { periodId } = await school(pool);
    assert.equal(await charge(DRAFT), 1);
    assert.equal(await charge(DRAFT), 0);
    assert.equal(api.items.length, 1);
    assert.equal(api.items[0].amount, "210");
    assert.equal(api.items[0].currency, "gbp");
    assert.equal(api.items[0].customer, "cus_1");
    assert.equal(api.items[0].invoice, "in_draft");
    assert.equal(api.items[0]["metadata[period_id]"], periodId);
    assert.match(api.items[0].description, /7 extra minutes/);
    assert.equal(api.invoices.length, 0);
    assert.equal((await billed(pool)).overage_invoice_item_id, api.items[0].id);
  });
});

test("overage: the sweep leaves nothing waiting on an active school", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    await school(pool);
    assert.equal(await charge(), 0);
    assert.equal(api.items.length, 0);
    assert.equal((await billed(pool)).overage_billed_at, null);
  });
});

test("overage: a school that cancels after a missed renewal is still billed", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    await school(pool);
    await charge();
    api.subscription.status = "canceled";
    assert.equal(await charge(), 1);
    assert.equal(api.items[0].invoice, api.invoices[0].id);
    assert.deepEqual(api.sent, [api.invoices[0].id]);
  });
});

test("overage: periods before the start date, unfinished ones and dates in the future are left", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    await school(pool, { end: "2027-04-01" });
    process.env.OVERAGE_CHARGING_FROM = "2027-03-02";
    await school(pool, { customer: "cus_2" });
    assert.equal(await charge(), 0);
    assert.equal(api.requests.length, 0);
  });
});

test("overage: a lost reply does not charge twice", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    await school(pool);
    api.faults.push({ path: /invoiceitems/, after: true });
    assert.equal(await charge(DRAFT), 0);
    assert.equal((await billed(pool)).overage_billed_at, null);
    assert.equal(await charge(DRAFT), 1);
    assert.equal(api.items.length, 1);
  });
});

test("overage: a cancelled school gets its own emailed invoice", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    api.subscription.status = "canceled";
    await school(pool);
    assert.equal(await charge(), 1);
    assert.equal(api.invoices.length, 1);
    assert.equal(api.invoices[0].collection_method, "send_invoice");
    // Anything already waiting for a next invoice must not be stranded.
    assert.equal(api.invoices[0].pending_invoice_items_behavior, "include");
    assert.equal(api.items[0].invoice, api.invoices[0].id);
    assert.deepEqual(api.sent, [api.invoices[0].id]);
  });
});

test("overage: a school about to cancel waits for its closing invoice", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    api.subscription.cancel_at_period_end = true;
    await school(pool);
    assert.equal(await charge(), 0);
    assert.equal(api.items.length, 0);
  });
});

test("overage: one school failing does not stop the next", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    api.subscription.status = "canceled";
    await school(pool);
    await school(pool, { customer: "cus_2", end: "2027-03-01T01:00:00Z" });
    api.faults.push({ path: /invoiceitems/ });
    assert.equal(await charge(), 1);
  });
});

test("overage: the renewal invoice webhook puts the item on that draft", { skip: databaseSkip }, async () => {
  const saved = process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = "signing-secret-for-tests";
  try {
    await run(async ({ pool, api }) => {
      await school(pool, { end: NOW.toISOString() });
      const app = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: Buffer.alloc(32),
          stripe: createLiveStripeGateway("sk_test_fake", api.fetchImpl),
          now: () => NOW,
        },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        const payload = JSON.stringify({
          id: "evt_draft",
          type: "invoice.created",
          data: { object: { id: "in_renewal", customer: "cus_1", status: "draft", billing_reason: "subscription_cycle" } },
        });
        const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: "signing-secret-for-tests" });
        const reply = await fetch(`http://127.0.0.1:${port}/amber/stripe/webhook`, {
          method: "POST",
          headers: { "content-type": "application/json", "stripe-signature": signature },
          body: payload,
        });
        assert.equal(reply.status, 200);
        assert.equal(api.items[0].invoice, "in_renewal");
      } finally {
        server.close();
      }
    });
  } finally {
    if (saved === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = saved;
  }
});

test("overage: the spending limit email says how the minutes will be billed", { skip: databaseSkip }, async () => {
  await run(async () => {
    const texts: string[] = [];
    const alerts = {
      applied: true, eighty: false, cap: false, spendingLimit: true, trialCard: false, usedMinutes: 100,
      consumedMinutes: 100, remainingMinutes: 0, overageMinutes: 7, overagePence: 210, overageRatePence: 30,
    };
    const send = async (m: { text: string }) => void texts.push(m.text);
    const input = { schoolName: "Alpha", schoolEmails: ["a@s.test"], now: NOW, send };
    await dispatchUsageAlerts(alerts, input);
    delete process.env.OVERAGE_CHARGING_FROM;
    await dispatchUsageAlerts(alerts, input);
    assert.match(texts[0], /added to your next invoice/);
    assert.match(texts[1], /not charged in Stripe yet/);
  });
});

test("overage: the admin client page shows minutes not yet charged", { skip: databaseSkip }, async () => {
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  try {
    await withSchema(async (pool) => {
      const { id } = await school(pool);
      const token = await issueAdminLink(pool, "grant@dss.test", new Date());
      const app = createApp({ receptionist: { enabled: true, pool, encryptionKey: Buffer.alloc(32) } });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      try {
        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
        const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
        const page = await (await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } })).text();
        assert.match(page, /Extra minutes not yet charged: 7, £2\.10/);
      } finally {
        server.close();
      }
    });
  } finally {
    if (saved === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = saved;
  }
});

test("overage: a cancellation given as a date is noticed", { skip: databaseSkip }, async () => {
  const saved = process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = "signing-secret-for-tests";
  try {
    await run(async ({ pool, api }) => {
      const { id } = await school(pool);
      await pool.query("update clients set status = 'active' where id = $1", [id]);
      const gateway = createLiveStripeGateway("sk_test_fake", api.fetchImpl);
      Object.assign(api.subscription, { cancel_at: 1806537600, cancel_at_period_end: false });
      assert.equal((await gateway.retrieveSubscription("sub_cus_1"))?.cancelAtPeriodEnd, true);
      const app = createApp({ receptionist: { enabled: true, pool, encryptionKey: Buffer.alloc(32), stripe: gateway, now: () => NOW } });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        const payload = JSON.stringify({
          id: "evt_cancel_at",
          type: "customer.subscription.updated",
          data: {
            object: { id: "sub_cus_1", customer: "cus_1", status: "active", cancel_at: 1806537600, cancel_at_period_end: false, items: { data: [] }, metadata: {} },
          },
        });
        const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: "signing-secret-for-tests" });
        const reply = await fetch(`http://127.0.0.1:${port}/amber/stripe/webhook`, {
          method: "POST",
          headers: { "content-type": "application/json", "stripe-signature": signature },
          body: payload,
        });
        assert.equal(reply.status, 200);
        const client = await pool.query("select status from clients where id = $1", [id]);
        assert.equal(client.rows[0].status, "cancelling");
      } finally {
        server.close();
      }
    });
  } finally {
    if (saved === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = saved;
  }
});

test("overage: a school whose subscription never started is billed like a cancelled one", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    api.subscription.status = "incomplete_expired";
    await school(pool);
    assert.equal(await charge(), 1);
    assert.equal(api.invoices.length, 1);
    assert.deepEqual(api.sent, [api.invoices[0].id]);
  });
});

test("overage: a lost save after the closing invoice went out does not send it again", { skip: databaseSkip }, async () => {
  await run(async ({ pool, api, charge }) => {
    api.subscription.status = "canceled";
    await school(pool);
    // The invoice is sent, then the reply is lost, so the period is not marked as charged.
    api.faults.push({ path: /\/send$/, after: true });
    assert.equal(await charge(), 0);
    assert.equal((await billed(pool)).overage_billed_at, null);
    assert.equal(api.sent.length, 1);
    assert.equal(await charge(), 1);
    assert.equal(api.sent.length, 1);
    assert.equal(api.items.length, 1);
    assert.notEqual((await billed(pool)).overage_billed_at, null);
  });
});
