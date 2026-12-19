import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TOPUP_PRICES,
  PLANS,
  SpendingLimitError,
  assertSpendingLimitPence,
  formatMonthlyPrice,
  overagePence,
  topupPricePence,
} from "../../src/receptionist/plans.js";
import { billableMinutes } from "../../src/receptionist/calls/billing.js";

test("plan prices, allowances and overage match the decided table, with no VAT and no set-up fee", () => {
  assert.equal(PLANS.entry.pricePence, 2999);
  assert.equal(PLANS.entry.allowanceMinutes, 100);
  assert.equal(PLANS.plan200.pricePence, 4499);
  assert.equal(PLANS.plan200.allowanceMinutes, 200);
  assert.equal(PLANS.plan300.pricePence, 5999);
  assert.equal(PLANS.plan300.allowanceMinutes, 300);
  assert.equal(overagePence("entry"), 30);
  assert.equal(overagePence("plan200"), 25);
  assert.equal(overagePence("plan300"), 20);
  assert.equal(formatMonthlyPrice(PLANS.entry.pricePence), "£29.99 a month");
  assert.equal(formatMonthlyPrice(PLANS.entry.pricePence).toLowerCase().includes("vat"), false);
  assert.equal(formatMonthlyPrice(PLANS.entry.pricePence).toLowerCase().includes("set-up"), false);
  assert.deepEqual(DEFAULT_TOPUP_PRICES.entry, { 50: 1500, 100: 3000 });
  assert.equal(topupPricePence("plan200", 50), 1250);
  assert.equal(topupPricePence("plan200", 100), 2500);
  assert.equal(topupPricePence("plan300", 50), 1000);
  assert.equal(topupPricePence("plan300", 100), 2000);
});

test("a spending limit is whole pounds from £0 to £100, stored as pence", () => {
  assert.equal(assertSpendingLimitPence(null), null);
  assert.equal(assertSpendingLimitPence(undefined), null);
  assert.equal(assertSpendingLimitPence(0), 0);
  assert.equal(assertSpendingLimitPence(100), 100);
  assert.equal(assertSpendingLimitPence(2500), 2500);
  assert.equal(assertSpendingLimitPence(10_000), 10_000);
  for (const value of [1, 50, 99, 150, 10_001, -100, 1.5]) {
    assert.throws(() => assertSpendingLimitPence(value), SpendingLimitError);
  }
});

test("billable minutes round up, and a test call is free", () => {
  assert.equal(billableMinutes(61, false), 2);
  assert.equal(billableMinutes(60, false), 1);
  assert.equal(billableMinutes(0, false), 0);
  assert.equal(billableMinutes(61, true), 0);
});
