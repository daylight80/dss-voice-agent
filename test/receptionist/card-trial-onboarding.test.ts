import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { issueAdminLink } from "../../src/receptionist/admin/pages.js";
import { dispatchUsageAlerts, type UsageAlerts } from "../../src/receptionist/calls/usage.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { loadCompanionProfile } from "../../src/receptionist/companion/profile.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import type { StripeGateway } from "../../src/receptionist/stripe/gateway.js";
import { checkOnboardingTrial, normaliseMobile, recordTrial } from "../../src/receptionist/stripe/trial.js";
import { newToken } from "../../src/receptionist/tokens.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

test("normaliseMobile treats +44, 0044 and 0 forms as the same number", () => {
  for (const value of ["07700 900123", "+447700900123", "+44 (0)7700 900123".replace("(0)", ""), "00447700900123", "07700-900-123"]) {
    assert.equal(normaliseMobile(value), "07700900123", value);
  }
  assert.equal(normaliseMobile(""), undefined);
  assert.equal(normaliseMobile("12345"), undefined);
  assert.equal(normaliseMobile(null), undefined);
});

test("checkOnboardingTrial blocks another school's website or mobile and records its own", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const a = await insertClient(pool, { plan: "entry", contactEmail: "a@school.test" });
    const b = await insertClient(pool, { plan: "entry", contactEmail: "b@school.test" });
    await recordTrial(pool, { email: "a@school.test", schoolKey: null, websiteDomain: null }, a);
    await recordTrial(pool, { email: "b@school.test", schoolKey: null, websiteDomain: null }, b);

    assert.equal(await checkOnboardingTrial(pool, a, { website: "https://www.Alpha-Driving.test/", mobile: "+447700900123" }), undefined);
    const saved = await pool.query("select website_domain, contact_mobile from trial_history where client_id = $1", [a]);
    assert.equal(saved.rows[0].website_domain, "alpha-driving.test");
    assert.equal(saved.rows[0].contact_mobile, "07700900123");
    // The same school again is not blocked by itself.
    assert.equal(await checkOnboardingTrial(pool, a, { website: "https://alpha-driving.test", mobile: "07700 900123" }), undefined);

    assert.equal(await checkOnboardingTrial(pool, b, { website: "http://alpha-driving.test/pricing" }), "website");
    assert.equal(await checkOnboardingTrial(pool, b, { mobile: "0044 7700 900123" }), "mobile");
    const untouched = await pool.query("select website_domain, contact_mobile from trial_history where client_id = $1", [b]);
    assert.equal(untouched.rows[0].website_domain, null);
    assert.equal(untouched.rows[0].contact_mobile, null);
    assert.equal(await checkOnboardingTrial(pool, b, { website: "https://other.test", mobile: "07911 123456" }), undefined);
  });
});

test("onboarding submit blocks a repeat card-backed trial before provisioning, and leaves other clients alone", { skip: databaseSkip }, async () => {
  const saved = [process.env.WP_THANK_YOU_URL, process.env.ADMIN_EMAIL, process.env.PUBLIC_BASE_URL];
  process.env.WP_THANK_YOU_URL = "https://example.test/thank-you";
  process.env.ADMIN_EMAIL = "grant@example.test";
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  try {
    await withSchema(async (pool) => {
      const mails: ReceptionistMail[] = [];
      const cancelled: string[] = [];
      const stripe = {
        async cancelSubscription(id: string) {
          cancelled.push(id);
        },
      } as unknown as StripeGateway;
      const app = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: testEncryptionKey(),
          stripe,
          sendMail: async (message) => {
            mails.push(message);
          },
        },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      try {
        const cardTrial = async (email: string, subscription: string) => {
          const id = await insertClient(pool, { plan: "entry", contactEmail: email, contactName: "Sam" });
          await pool.query("update clients set trial_card_required = true, stripe_subscription_id = $2 where id = $1", [id, subscription]);
          await recordTrial(pool, { email, schoolKey: null, websiteDomain: null }, id);
          return id;
        };
        const first = await cardTrial("first@alpha.test", "sub_first");
        const second = await cardTrial("second@beta.test", "sub_second");
        const legacy = await insertClient(pool, { plan: "entry", contactEmail: "old@gamma.test", contactName: "Sam" });

        const firstResult = await submitOnboarding(pool, base, first, "first@alpha.test", "07700900123");
        assert.equal(firstResult.status, 303);
        assert.equal(
          (await pool.query("select contact_mobile from trial_history where client_id = $1", [first])).rows[0].contact_mobile,
          "07700900123",
        );
        assert.equal(cancelled.length, 0);

        mails.length = 0;
        const blocked = await submitOnboarding(pool, base, second, "second@beta.test", "+44 7700 900123");
        assert.equal(blocked.status, 200);
        assert.match(blocked.html, /second free trial is not available/i);
        assert.match(blocked.html, /not been charged/);
        assert.deepEqual(cancelled, ["sub_second"]);
        const row = (await pool.query("select status, trial_blocked_reason from clients where id = $1", [second])).rows[0];
        assert.equal(row.status, "closed");
        assert.equal(row.trial_blocked_reason, "mobile");
        assert.equal((await pool.query("select 1 from script_versions where client_id = $1", [second])).rowCount, 0);
        assert.equal((await pool.query("select 1 from client_numbers where client_id = $1", [second])).rowCount, 0);
        assert.equal((await pool.query("select 1 from audit_log where client_id = $1 and action = 'card_trial_blocked'", [second])).rowCount, 1);
        assert.ok(mails.some((mail) => mail.to === "second@beta.test" && /not been charged/.test(mail.text) && /\/amber\/checkout\?plan=entry/.test(mail.text)));
        assert.ok(mails.some((mail) => mail.to === "grant@example.test" && mail.subject === "AI Call Assist repeat trial blocked"));
        assert.ok(!mails.some((mail) => mail.subject === "AI Call Assist set-up details submitted"));

        // A client that is not a card-backed trial is never blocked here.
        const proceeded = await submitOnboarding(pool, base, legacy, "old@gamma.test", "07700900123");
        assert.equal(proceeded.status, 303);
        assert.notEqual((await pool.query("select status from clients where id = $1", [legacy])).rows[0].status, "closed");
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    for (const [index, name] of ["WP_THANK_YOU_URL", "ADMIN_EMAIL", "PUBLIC_BASE_URL"].entries()) {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    }
  }
});

test("admin shows the trial type, status, dates and outcome with no card details", { skip: databaseSkip }, async () => {
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  try {
    await withSchema(async (pool) => {
      const id = await insertClient(pool, { plan: "entry", contactEmail: "t@school.test", schoolName: "<b>Trial</b> School" });
      await pool.query(
        `update clients set trial_card_required = true, subscription_status = 'trialing',
           trial_ends_at = '2026-06-22T09:00:00Z', trial_started_at = '2026-06-15T09:00:00Z',
           trial_cancelled_at = '2026-06-18T10:00:00Z', trial_blocked_reason = 'website' where id = $1`,
        [id],
      );
      const legacyId = await insertClient(pool, { plan: "entry", contactEmail: "l@school.test", schoolName: "Old Trial" });
      await pool.query("update clients set trial_ends_at = '2026-06-20T09:00:00Z' where id = $1", [legacyId]);
      const plainId = await insertClient(pool, { plan: "entry", contactEmail: "p@school.test", schoolName: "Plain School" });

      const app = createApp({ receptionist: { enabled: true, pool, encryptionKey: testEncryptionKey() } });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      try {
        const token = await issueAdminLink(pool, "grant@dss.test", new Date());
        const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(token!)}`, { method: "POST", redirect: "manual" });
        const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
        const list = await (await fetch(`${base}/amber/admin`, { headers: { cookie } })).text();
        assert.match(list, /Card-backed trial, status trialing, ends 22 June 2026, cancelled during the trial 18 June 2026, blocked: website/);
        assert.match(list, /No-card trial, ends 20 June 2026/);
        assert.equal(list.includes("<b>Trial</b>"), false);
        const detail = await (await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } })).text();
        assert.match(detail, /Trial: Card-backed trial/);
        assert.doesNotMatch(detail, /last4|fingerprint|card_number|pm_/i);
        const plain = await (await fetch(`${base}/amber/admin/clients/${plainId}`, { headers: { cookie } })).text();
        assert.doesNotMatch(plain, /Trial:/);
        assert.ok(legacyId);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    if (saved === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = saved;
  }
});

test("the companion profile adds plan.trial_ends_at and keeps every existing plan field", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const now = new Date("2026-06-16T09:00:00Z");
    const id = await insertClient(pool, { plan: "entry", contactEmail: "c@school.test" });
    await pool.query("update clients set trial_ends_at = '2026-06-22T09:00:00Z' where id = $1", [id]);
    const onTrial = (await loadCompanionProfile(pool, id, now))!;
    assert.equal(onTrial.plan.trial, true);
    assert.equal(onTrial.plan.trial_ends_at, "2026-06-22T09:00:00.000Z");
    for (const field of ["key", "monthly_price_gbp", "allowance_minutes", "minutes_used", "minutes_remaining", "renewal_date", "overage_rate_pence", "overage_spend_limit_gbp"]) {
      assert.ok(field in onTrial.plan, field);
    }
    await pool.query("update clients set trial_ends_at = null where id = $1", [id]);
    const after = (await loadCompanionProfile(pool, id, now))!;
    assert.equal(after.plan.trial, false);
    assert.equal(after.plan.trial_ends_at, null);
  });
});

test("the trial-minutes email drops the add-a-card wording for a card-backed trial only", async () => {
  const alerts: UsageAlerts = {
    applied: true,
    eighty: false,
    cap: false,
    spendingLimit: false,
    trialCard: true,
    usedMinutes: 30,
    consumedMinutes: 30,
    remainingMinutes: 0,
    overageMinutes: 0,
    overagePence: 0,
    overageRatePence: 30,
  };
  const sent: Array<{ subject: string; text: string }> = [];
  const send = async (message: { subject: string; text: string }) => {
    sent.push(message);
  };
  const input = { schoolName: "Alpha", schoolEmails: ["a@alpha.test"], now: new Date(), send };
  await dispatchUsageAlerts(alerts, { ...input, cardTrial: true });
  await dispatchUsageAlerts(alerts, input);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[0].text, /add a card/i);
  assert.match(sent[0].text, /30 minutes/);
  assert.match(sent[0].text, /plan starts at the end of the trial/);
  assert.match(sent[1].text, /Add a card|add a card/);
});

async function submitOnboarding(
  pool: pg.Pool,
  base: string,
  clientId: string,
  email: string,
  mobile: string,
  extra: { postcode?: string; schoolName?: string } = {},
): Promise<{ status: number; html: string; reviewStatus: number; reviewHtml: string }> {
  const { token, hash } = newToken();
  await pool.query(
    "insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'onboarding', $2, now() + interval '1 day')",
    [clientId, hash],
  );
  const opened = await fetch(`${base}/amber/magic?t=${encodeURIComponent(token)}`, { method: "POST", redirect: "manual" });
  const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
  const websitePage = await (await fetch(`${base}/amber/onboarding/website`, { headers: { cookie } })).text();
  const csrf = websitePage.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
  await fetch(`${base}/amber/onboarding/website`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, choice: "skip" }),
    redirect: "manual",
  });
  const form = new URLSearchParams({
    csrf,
    go: "review",
    school_name: extra.schoolName ?? `Alpha Driving ${email}`.slice(0, 30),
    ...(extra.postcode === undefined ? { school_postcode: "RH2 0AA" } : extra.postcode ? { school_postcode: extra.postcode } : {}),
    contact_name: "Sam",
    contact_email: email,
    contact_mobile: mobile,
    assistant_name: "Amber",
    areas: "Reigate",
    lesson_manual: "yes",
    notify_emails: email,
    price_label: "Manual lesson",
    price_amount: "40",
  });
  for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"]) {
    form.set(`open_${day}`, "09:00");
    form.set(`close_${day}`, "17:00");
  }
  form.set("closed_saturday", "yes");
  form.set("closed_sunday", "yes");
  const reviewed = await fetch(`${base}/amber/onboarding`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  const done = await fetch(`${base}/amber/onboarding/submit`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, prices_confirmed: "yes", terms_accepted: "yes" }),
    redirect: "manual",
  });
  return { status: done.status, html: await done.text(), reviewStatus: reviewed.status, reviewHtml: await reviewed.text() };
}

test("checkOnboardingTrial blocks the same school name and postcode area, not a different one", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const a = await insertClient(pool, { plan: "entry", contactEmail: "a@school.test" });
    const b = await insertClient(pool, { plan: "entry", contactEmail: "b@school.test" });
    await recordTrial(pool, { email: "a@school.test", schoolKey: null, websiteDomain: null }, a);
    await recordTrial(pool, { email: "b@school.test", schoolKey: null, websiteDomain: null }, b);

    assert.equal(await checkOnboardingTrial(pool, a, { name: "Alpha Driving School", postcode: "SM1 4DP" }), undefined);
    assert.equal((await pool.query("select school_key from trial_history where client_id = $1", [a])).rows[0].school_key, "school:alpha driving school|SM1");
    // Same school, different spacing, case and street within the same area.
    assert.equal(await checkOnboardingTrial(pool, b, { name: "ALPHA  driving school", postcode: "sm13xy" }), "school");
    assert.equal(await checkOnboardingTrial(pool, b, { name: "Alpha Driving School", postcode: "CR0 1AA" }), undefined);
    assert.equal(await checkOnboardingTrial(pool, b, { name: "Beta Driving School", postcode: "SM1 4DP" }), undefined);
    // Without a postcode nothing is checked or recorded.
    assert.equal(await checkOnboardingTrial(pool, a, { name: "Gamma", postcode: undefined }), undefined);
  });
});

test("a card-backed trial must give a valid full postcode at set-up, and a school match is blocked", { skip: databaseSkip }, async () => {
  const saved = [process.env.ADMIN_EMAIL, process.env.PUBLIC_BASE_URL, process.env.WP_THANK_YOU_URL];
  process.env.WP_THANK_YOU_URL = "https://example.test/thank-you";
  process.env.ADMIN_EMAIL = "grant@example.test";
  process.env.PUBLIC_BASE_URL = "https://amber.example.test";
  try {
    await withSchema(async (pool) => {
      const cancelled: string[] = [];
      const stripe = {
        async cancelSubscription(id: string) {
          cancelled.push(id);
        },
      } as unknown as StripeGateway;
      const app = createApp({
        receptionist: { enabled: true, pool, encryptionKey: testEncryptionKey(), stripe, sendMail: async () => undefined },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      try {
        const cardTrial = async (email: string, subscription: string) => {
          const id = await insertClient(pool, { plan: "entry", contactEmail: email, contactName: "Sam" });
          await pool.query("update clients set trial_card_required = true, stripe_subscription_id = $2 where id = $1", [id, subscription]);
          await recordTrial(pool, { email, schoolKey: null, websiteDomain: null }, id);
          return id;
        };
        const legacy = await insertClient(pool, { plan: "entry", contactEmail: "old@gamma.test", contactName: "Sam" });
        const noCard = await submitOnboarding(pool, base, legacy, "old@gamma.test", "07700900999", { postcode: "" });
        assert.equal(noCard.reviewStatus, 303);
        assert.ok(!noCard.reviewHtml.includes("School postcode"));

        const missing = await cardTrial("m@alpha.test", "sub_m");
        const none = await submitOnboarding(pool, base, missing, "m@alpha.test", "07700900301", { postcode: "" });
        assert.equal(none.reviewStatus, 200);
        assert.match(none.reviewHtml, /School postcode/);
        assert.match(none.reviewHtml, /full postcode/);
        assert.equal(none.status, 400);
        assert.equal((await pool.query("select status from clients where id = $1", [missing])).rows[0].status, "onboarding");

        const bad = await cardTrial("b@alpha.test", "sub_b");
        const junk = await submitOnboarding(pool, base, bad, "b@alpha.test", "07700900302", { postcode: "SM1" });
        assert.equal(junk.reviewStatus, 200);
        assert.match(junk.reviewHtml, /full postcode/);

        const first = await cardTrial("first@alpha.test", "sub_first");
        const ok = await submitOnboarding(pool, base, first, "first@alpha.test", "07700900303", {
          postcode: "sm14dp",
          schoolName: "Alpha Driving School",
        });
        assert.equal(ok.reviewStatus, 303);
        assert.equal(ok.status, 303);
        assert.equal(cancelled.length, 0);

        const repeat = await cardTrial("again@other.test", "sub_again");
        const blocked = await submitOnboarding(pool, base, repeat, "again@other.test", "07700900304", {
          postcode: "SM1 3XY",
          schoolName: "alpha driving  school",
        });
        assert.equal(blocked.status, 200);
        assert.match(blocked.html, /second free trial is not available/i);
        assert.deepEqual(cancelled, ["sub_again"]);
        const row = (await pool.query("select status, trial_blocked_reason from clients where id = $1", [repeat])).rows[0];
        assert.equal(row.status, "closed");
        assert.equal(row.trial_blocked_reason, "school");

        // Same name in a different postcode area is a different school.
        const elsewhere = await cardTrial("else@other.test", "sub_else");
        const fine = await submitOnboarding(pool, base, elsewhere, "else@other.test", "07700900305", {
          postcode: "CR0 1AA",
          schoolName: "Alpha Driving School",
        });
        assert.equal(fine.status, 303);
        assert.equal(cancelled.length, 1);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    for (const [index, name] of ["ADMIN_EMAIL", "PUBLIC_BASE_URL", "WP_THANK_YOU_URL"].entries()) {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    }
  }
});
