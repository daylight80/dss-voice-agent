import assert from "node:assert/strict";
import test from "node:test";
import { formatMonthlyPrice, PLANS } from "../../src/receptionist/plans.js";
import { cardTrialReminderText, cardTrialStartMails, planStartedText } from "../../src/receptionist/stripe/handle.js";
import { trialStartedAtGoLiveText } from "../../src/receptionist/stripe/golive.js";

const PRICE = formatMonthlyPrice(PLANS.entry.pricePence);

test("trial emails say £29.99 a month once", () => {
  assert.equal(PRICE, "£29.99 a month");
  const start = cardTrialStartMails({
    email: "sam@school.test",
    link: "https://amber.example.test/amber/magic?t=abc",
    portal: "https://amber.example.test/amber/billing/portal?t=abc",
    price: PRICE,
    clientId: "client-1",
    grant: "",
    goLive: true,
  });
  const texts = [
    start[0]?.text ?? "",
    cardTrialReminderText("Alpha School", "22 June 2026", PRICE, "https://amber.example.test/portal"),
    planStartedText("Alpha School", "Entry", PRICE, 100, "https://amber.example.test/portal"),
    trialStartedAtGoLiveText("Alpha School", 7, "27 June 2026", PRICE, "https://amber.example.test/portal"),
  ];
  for (const text of texts) {
    assert.match(text, /£29\.99 a month/);
    assert.equal(text.includes("a month a month"), false, text);
  }
});
