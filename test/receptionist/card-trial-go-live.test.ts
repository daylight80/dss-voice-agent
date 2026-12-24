import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { decideApproval } from "../../src/receptionist/approval/flow.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { planCheckout } from "../../src/receptionist/stripe/checkout.js";
import type { StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { receiveStripeEvent } from "../../src/receptionist/stripe/handle.js";
import { runBillingMaintenance } from "../../src/receptionist/stripe/maintenance.js";
import { newToken, hashToken } from "../../src/receptionist/tokens.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const NOW = new Date("2026-06-20T09:00:00.000Z");
const DAY = 24 * 3600 * 1000;
const KEY = Buffer.alloc(32);

type Fake = StripeGateway & { trialEnds: Array<[string, Date]>; cancelled: string[]; failTrialEnd: boolean; failCancel: boolean };

function fakeGateway(): Fake {
  const gateway: Fake = {
    trialEnds: [],
    cancelled: [],
    failTrialEnd: false,
    failCancel: false,
    async createCheckoutSession() {
      return { id: "cs", url: "https://checkout.stripe.test/x" };
    },
    async retrieveCheckoutSession() {
      return undefined;
    },
    async retrieveSubscription() {
      return undefined;
    },
    async createPortalSession() {
      return { url: "https://billing.stripe.test/s" };
    },
    async cancelSubscription(id) {
      if (gateway.failCancel) throw new Error("stripe down");
      gateway.cancelled.push(id);
    },
    async cancelAtPeriodEnd() {},
    async setTrialEnd(id, end) {
      if (gateway.failTrialEnd) throw new Error("stripe down");
      gateway.trialEnds.push([id, end]);
    },
  };
  return gateway;
}

async function cardClient(
  pool: pg.Pool,
  email: string,
  options: { cardBacked?: boolean; trialEnd?: Date; status?: string; subscription?: string } = {},
): Promise<string> {
  const id = await insertClient(pool, { plan: "entry", contactEmail: email, contactName: "Sam", schoolName: "Alpha Driving" });
  const cardBacked = options.cardBacked ?? true;
  const trialEnd = options.trialEnd ?? new Date(NOW.getTime() - 5 * DAY + 7 * DAY);
  await pool.query(
    `update clients set trial_card_required = $2, stripe_subscription_id = $3, stripe_customer_id = $4,
       subscription_status = 'trialing', trial_ends_at = $5, trial_started_at = $6, status = $7 where id = $1`,
    [id, cardBacked, options.subscription ?? `sub_${id.slice(0, 8)}`, `cus_${id.slice(0, 8)}`, trialEnd, new Date(trialEnd.getTime() - 7 * DAY), options.status ?? "awaiting_approval"],
  );
  await pool.query("insert into usage_periods (client_id, period_start, period_end, allowance_minutes) values ($1, $2, $3, 100)", [
    id,
    new Date(trialEnd.getTime() - 7 * DAY),
    trialEnd,
  ]);
  return id;
}

async function approvalToken(pool: pg.Pool, clientId: string): Promise<string> {
  const { token, hash } = newToken();
  await pool.query("insert into approvals (client_id, script_version, requested_at) values ($1, 1, $2)", [clientId, NOW]);
  await pool.query(
    "insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'approval', $2, $3)",
    [clientId, hash, new Date(NOW.getTime() + 7 * DAY)],
  );
  assert.equal(hashToken(token), hash);
  return token;
}

async function decide(
  pool: pg.Pool,
  clientId: string,
  decision: "approved" | "rejected",
  gateway: StripeGateway | undefined,
  mails: ReceptionistMail[],
) {
  const token = await approvalToken(pool, clientId);
  return decideApproval(pool, {
    token,
    decision,
    note: "",
    key: KEY,
    now: NOW,
    stripe: gateway,
    sendMail: async (message) => {
      mails.push(message);
    },
  });
}

async function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const ENV = { PUBLIC_BASE_URL: "https://amber.example.test", ADMIN_EMAIL: "grant@example.test", TRIAL_CLOCK_START: undefined, TRIAL_DAYS: undefined };

test("approval moves the Stripe trial end to approval plus seven days and tells the school", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      const mails: ReceptionistMail[] = [];
      const id = await cardClient(pool, "a@school.test", { subscription: "sub_a" });
      const result = await decide(pool, id, "approved", gateway, mails);
      assert.equal(result.ok, true);
      const expected = new Date(NOW.getTime() + 7 * DAY);
      assert.deepEqual(gateway.trialEnds, [["sub_a", expected]]);
      const row = (await pool.query("select status, trial_ends_at, trial_started_at from clients where id = $1", [id])).rows[0];
      assert.equal(row.status, "active");
      assert.equal(row.trial_ends_at.toISOString(), expected.toISOString());
      assert.equal(row.trial_started_at.toISOString(), NOW.toISOString());
      const period = (await pool.query("select period_end from usage_periods where client_id = $1", [id])).rows[0];
      assert.equal(period.period_end.toISOString(), expected.toISOString());
      assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'trial_clock_started'", [id])).rowCount, 1);
      const mail = mails.find((message) => message.subject === "Your AI Call Assist free trial has started");
      assert.ok(mail);
      assert.match(mail.text, /27 June 2026/);
      assert.match(mail.text, /£29\.99 a month/);
      assert.equal(mail.text.includes("a month a month"), false);
      assert.match(mail.text, /\/amber\/billing\/portal\?t=/);
    }),
  );
});

test("approval stands when Stripe cannot move the trial end, and Grant is alerted", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      gateway.failTrialEnd = true;
      const mails: ReceptionistMail[] = [];
      const id = await cardClient(pool, "b@school.test");
      const before = (await pool.query("select trial_ends_at from clients where id = $1", [id])).rows[0].trial_ends_at;
      const result = await decide(pool, id, "approved", gateway, mails);
      assert.equal(result.ok, true);
      const row = (await pool.query("select status, trial_ends_at from clients where id = $1", [id])).rows[0];
      assert.equal(row.status, "active");
      assert.equal(row.trial_ends_at.toISOString(), before.toISOString());
      assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'trial_clock_failed'", [id])).rowCount, 1);
      assert.ok(mails.some((mail) => mail.to === "grant@example.test" && /not started/.test(mail.subject)));
      assert.ok(!mails.some((mail) => mail.subject === "Your AI Call Assist free trial has started"));
    }),
  );
});

test("approval does not touch Stripe for no-card trials, or when the clock starts at checkout", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      const mails: ReceptionistMail[] = [];
      const legacy = await cardClient(pool, "old@school.test", { cardBacked: false });
      assert.equal((await decide(pool, legacy, "approved", gateway, mails)).ok, true);
      assert.equal(gateway.trialEnds.length, 0);
      await withEnv({ TRIAL_CLOCK_START: "checkout" }, async () => {
        const id = await cardClient(pool, "c@school.test");
        assert.equal((await decide(pool, id, "approved", gateway, mails)).ok, true);
        assert.equal(gateway.trialEnds.length, 0);
      });
    }),
  );
});

test("rejection cancels a card-backed subscription with no charge, once, and says so", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      const mails: ReceptionistMail[] = [];
      const id = await cardClient(pool, "r@school.test", { subscription: "sub_r" });
      assert.equal((await decide(pool, id, "rejected", gateway, mails)).ok, true);
      assert.deepEqual(gateway.cancelled, ["sub_r"]);
      const row = (await pool.query("select status, trial_cancelled_at from clients where id = $1", [id])).rows[0];
      assert.equal(row.status, "rejected");
      assert.ok(row.trial_cancelled_at);
      const sent = mails.filter((mail) => mail.to === "r@school.test");
      assert.equal(sent.length, 1);
      assert.match(sent[0].text, /Nothing has been charged/);

      // Stripe's own deletion event then arrives: no second email, status stays rejected.
      const before = mails.length;
      await receiveStripeEvent(
        pool,
        {
          id: "evt_del",
          type: "customer.subscription.deleted",
          data: { object: { id: "sub_r", customer: `cus_${id.slice(0, 8)}`, status: "canceled" } },
        } as never,
        { sendMail: async (message) => void mails.push(message), now: () => NOW },
      );
      assert.equal(mails.length, before);
      assert.equal((await pool.query("select status from clients where id = $1", [id])).rows[0].status, "rejected");
    }),
  );
});

test("a rejection leaves no-card trials alone and alerts Grant if Stripe fails", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      const mails: ReceptionistMail[] = [];
      const legacy = await cardClient(pool, "l@school.test", { cardBacked: false });
      await decide(pool, legacy, "rejected", gateway, mails);
      assert.equal(gateway.cancelled.length, 0);

      gateway.failCancel = true;
      const id = await cardClient(pool, "f@school.test");
      assert.equal((await decide(pool, id, "rejected", gateway, mails)).ok, true);
      assert.equal((await pool.query("select status from clients where id = $1", [id])).rows[0].status, "rejected");
      assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'trial_reject_cancel_failed'", [id])).rowCount, 1);
      assert.ok(mails.some((mail) => mail.to === "grant@example.test" && /still subscribed/.test(mail.subject)));
    }),
  );
});

test("an unapproved trial near its end is extended before any charge, and Grant is told", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      const mails: ReceptionistMail[] = [];
      const end = new Date(NOW.getTime() + DAY);
      const due = await cardClient(pool, "due@school.test", { trialEnd: end, subscription: "sub_due" });
      const far = await cardClient(pool, "far@school.test", { trialEnd: new Date(NOW.getTime() + 5 * DAY), subscription: "sub_far" });
      const approved = await cardClient(pool, "ok@school.test", { trialEnd: end, subscription: "sub_ok" });
      await pool.query("update clients set approved_at = $2 where id = $1", [approved, NOW]);
      const cancelled = await cardClient(pool, "can@school.test", { trialEnd: end, subscription: "sub_can" });
      await pool.query("update clients set trial_cancelled_at = $2 where id = $1", [cancelled, NOW]);
      const legacy = await cardClient(pool, "leg@school.test", { cardBacked: false, trialEnd: end, subscription: "sub_leg" });

      await runBillingMaintenance(pool, NOW, async (message) => void mails.push(message), gateway);
      const expected = new Date(end.getTime() + 7 * DAY);
      assert.deepEqual(gateway.trialEnds, [["sub_due", expected]]);
      const row = (await pool.query("select trial_ends_at from clients where id = $1", [due])).rows[0];
      assert.equal(row.trial_ends_at.toISOString(), expected.toISOString());
      assert.equal(
        (await pool.query("select period_end from usage_periods where client_id = $1", [due])).rows[0].period_end.toISOString(),
        expected.toISOString(),
      );
      assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'trial_extended'", [due])).rowCount, 1);
      assert.equal(mails.filter((mail) => mail.to === "grant@example.test" && /extended/.test(mail.subject)).length, 1);
      for (const untouched of [far, approved, cancelled, legacy]) {
        assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'trial_extended'", [untouched])).rowCount, 0);
      }

      // Running again the same day does nothing more.
      await runBillingMaintenance(pool, NOW, async (message) => void mails.push(message), gateway);
      assert.equal(gateway.trialEnds.length, 1);
      assert.equal(mails.filter((mail) => /extended/.test(mail.subject)).length, 1);
    }),
  );
});

test("a failed extension is audited and alerted, and the clock is left as it was", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      gateway.failTrialEnd = true;
      const mails: ReceptionistMail[] = [];
      const end = new Date(NOW.getTime() + DAY);
      const id = await cardClient(pool, "x@school.test", { trialEnd: end });
      await runBillingMaintenance(pool, NOW, async (message) => void mails.push(message), gateway);
      assert.equal((await pool.query("select trial_ends_at from clients where id = $1", [id])).rows[0].trial_ends_at.toISOString(), end.toISOString());
      assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'trial_extend_failed'", [id])).rowCount, 1);
      assert.ok(mails.some((mail) => mail.to === "grant@example.test" && /could not be extended/.test(mail.subject)));
    }),
  );
});

test("no extension happens when the clock starts at checkout", { skip: databaseSkip }, async () => {
  await withEnv({ ...ENV, TRIAL_CLOCK_START: "checkout" }, () =>
    withSchema(async (pool) => {
      const gateway = fakeGateway();
      await cardClient(pool, "z@school.test", { trialEnd: new Date(NOW.getTime() + DAY) });
      await runBillingMaintenance(pool, NOW, async () => {}, gateway);
      assert.equal(gateway.trialEnds.length, 0);
    }),
  );
});

test("the trial reminder waits for approval under the go-live clock", { skip: databaseSkip }, async () => {
  await withEnv(ENV, () =>
    withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const id = await cardClient(pool, "w@school.test", { subscription: "sub_w" });
      const event = (eventId: string) =>
        ({
          id: eventId,
          type: "customer.subscription.trial_will_end",
          data: { object: { id: "sub_w", customer: `cus_${id.slice(0, 8)}`, trial_end: Math.floor((NOW.getTime() + 3 * DAY) / 1000) } },
        }) as never;
      const deps = { sendMail: async (message: ReceptionistMail) => void mails.push(message), now: () => NOW };
      await receiveStripeEvent(pool, event("evt_w1"), deps);
      assert.equal(mails.length, 0);
      await pool.query("update clients set approved_at = $2 where id = $1", [id, NOW]);
      await receiveStripeEvent(pool, event("evt_w2"), deps);
      assert.equal(mails.filter((mail) => mail.subject === "Your AI Call Assist free trial ends soon").length, 1);
    }),
  );
});

test("the Checkout message says the trial starts when the number goes live", () => {
  const base = {
    plan: "entry" as const,
    priceId: "price_entry",
    trial: true,
    trialDays: 7,
    trialRequiresCard: true,
    trialMinutes: 30,
    successUrl: "https://amber.example.test/amber/welcome?cs={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://drivingschoolsolutions.co.uk/#pricing",
    allowPromotionCodes: false,
  };
  const live = planCheckout({ ...base, trialClockStart: "go_live" }).submitMessage;
  assert.match(live, /starting when your number goes live/);
  assert.match(live, /£29\.99 a month/);
  assert.doesNotMatch(planCheckout({ ...base, trialClockStart: "checkout" }).submitMessage, /goes live/);
  assert.doesNotMatch(planCheckout(base).submitMessage, /goes live/);
});
