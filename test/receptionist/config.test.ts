import assert from "node:assert/strict";
import test from "node:test";
import { receptionistConfig, missingRequired } from "../../src/receptionist/config.js";
import { createPool, databaseSsl } from "../../src/receptionist/db/pool.js";

test("the receptionist module is off unless the flag is set", () => {
  const previous = process.env.RECEPTIONIST_ENABLED;
  delete process.env.RECEPTIONIST_ENABLED;
  assert.equal(receptionistConfig.enabled, false);
  process.env.RECEPTIONIST_ENABLED = "true";
  assert.equal(receptionistConfig.enabled, true);
  process.env.RECEPTIONIST_ENABLED = "false";
  assert.equal(receptionistConfig.enabled, false);
  restore("RECEPTIONIST_ENABLED", previous);
});

test("a disabled module does not require the database, and an enabled one names the missing variables", () => {
  const previousEnabled = process.env.RECEPTIONIST_ENABLED;
  const previousUrl = process.env.DATABASE_URL;
  const previousKey = process.env.APP_ENCRYPTION_KEY;
  delete process.env.DATABASE_URL;
  delete process.env.APP_ENCRYPTION_KEY;
  process.env.RECEPTIONIST_ENABLED = "false";
  assert.deepEqual(missingRequired(), ["DATABASE_URL", "APP_ENCRYPTION_KEY"]);
  process.env.RECEPTIONIST_ENABLED = "true";
  assert.deepEqual(missingRequired(), ["DATABASE_URL", "APP_ENCRYPTION_KEY"]);
  restore("RECEPTIONIST_ENABLED", previousEnabled);
  restore("DATABASE_URL", previousUrl);
  restore("APP_ENCRYPTION_KEY", previousKey);
});

test("decided defaults are used until an environment variable overrides them", () => {
  const saved: Array<[string, string | undefined]> = [
    ["TRIAL_DAYS", process.env.TRIAL_DAYS],
    ["TRIAL_MINUTES", process.env.TRIAL_MINUTES],
    ["TRIAL_REQUIRES_CARD", process.env.TRIAL_REQUIRES_CARD],
    ["NUMBER_POOL_HOLD_DAYS", process.env.NUMBER_POOL_HOLD_DAYS],
    ["TRIAL_NUMBER_HOLD_DAYS", process.env.TRIAL_NUMBER_HOLD_DAYS],
    ["PAYMENT_FAILED_GRACE_DAYS", process.env.PAYMENT_FAILED_GRACE_DAYS],
    ["PROVISIONING_DRY_RUN", process.env.PROVISIONING_DRY_RUN],
    ["VERIFY_TRANSFER_NUMBER", process.env.VERIFY_TRANSFER_NUMBER],
    ["BANK_HOLIDAYS_ENABLED", process.env.BANK_HOLIDAYS_ENABLED],
    ["NUMBER_TYPE", process.env.NUMBER_TYPE],
    ["NUMBER_FALLBACK_TYPE", process.env.NUMBER_FALLBACK_TYPE],
    ["LOCAL_AREA_CODES", process.env.LOCAL_AREA_CODES],
    ["STRIPE_ALLOW_PROMO_CODES", process.env.STRIPE_ALLOW_PROMO_CODES],
    ["CLIENTS_COPY_DSS", process.env.CLIENTS_COPY_DSS],
    ["TOPUP_PRICES_CONFIRMED", process.env.TOPUP_PRICES_CONFIRMED],
    ["TOPUP_EXPIRY_DAYS", process.env.TOPUP_EXPIRY_DAYS],
    ["GBP_MODE", process.env.GBP_MODE],
    ["FEATURE_MY_AMBER", process.env.FEATURE_MY_AMBER],
    ["MAX_CONCURRENT_CALLS_PER_CLIENT", process.env.MAX_CONCURRENT_CALLS_PER_CLIENT],
    ["MAX_CALL_SECONDS", process.env.MAX_CALL_SECONDS],
  ];
  for (const [name] of saved) delete process.env[name];
  assert.equal(receptionistConfig.trialDays, 7);
  assert.equal(receptionistConfig.trialMinutes, 30);
  assert.equal(receptionistConfig.trialRequiresCard, false);
  assert.equal(receptionistConfig.numberPoolHoldDays, 30);
  assert.equal(receptionistConfig.trialNumberHoldDays, 7);
  assert.equal(receptionistConfig.paymentFailedGraceDays, 7);
  assert.equal(receptionistConfig.provisioningDryRun, true);
  assert.equal(receptionistConfig.verifyTransferNumber, false);
  assert.equal(receptionistConfig.bankHolidaysEnabled, false);
  assert.equal(receptionistConfig.numberType, "local");
  assert.equal(receptionistConfig.numberFallbackType, "mobile");
  assert.deepEqual(receptionistConfig.localAreaCodes, ["01737"]);
  assert.equal(receptionistConfig.stripeAllowPromoCodes, false);
  assert.equal(receptionistConfig.copyDssDefault, false);
  assert.equal(receptionistConfig.topupPricesConfirmed, true);
  assert.equal(receptionistConfig.topupExpiryDays, 90);
  assert.equal(receptionistConfig.gbpMode, "link_only");
  assert.equal(receptionistConfig.featureMyAmber, false);
  assert.equal(receptionistConfig.maxConcurrentCallsPerClient, 2);
  assert.equal(receptionistConfig.maxCallSeconds, 900);
  for (const [name, value] of saved) restore(name, value);
});

test("TLS is required off the local machine and the session pooler is the supported mode", async () => {
  assert.equal(databaseSsl("postgresql://amber@127.0.0.1:5432/amber_test"), false);
  assert.equal(databaseSsl("postgresql://amber@/amber_test?host=/var/run/postgresql"), false);
  assert.deepEqual(databaseSsl("postgresql://amber@aws-0-eu-west-2.pooler.supabase.com:5432/postgres"), {
    rejectUnauthorized: true,
  });
  const previous = process.env.DATABASE_POOLER_MODE;
  process.env.DATABASE_POOLER_MODE = "transaction";
  assert.throws(() => createPool("postgresql://amber@127.0.0.1:5432/amber_test"), /DATABASE_POOLER_MODE/);
  restore("DATABASE_POOLER_MODE", previous);
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
