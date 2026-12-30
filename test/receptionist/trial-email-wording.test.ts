import assert from "node:assert/strict";
import test from "node:test";
import { SUPPORT_EMAIL } from "../../src/receptionist/email-design.js";
import { formatMonthlyPrice, PLANS } from "../../src/receptionist/plans.js";
import { cardTrialReminderText, cardTrialStartMails, planStartedText } from "../../src/receptionist/stripe/handle.js";
import { trialStartedAtGoLiveText } from "../../src/receptionist/stripe/golive.js";
import { noCardTrialReminderText } from "../../src/receptionist/stripe/trial.js";

const PRICE = formatMonthlyPrice(PLANS.entry.pricePence);
const CARD_LINK = "https://amber.example.test/amber/checkout?plan=entry";
const PORTAL = "https://amber.example.test/amber/billing/portal?t=abc";
const LOCAL_NUMBER = new RegExp(
  `If you would prefer a local or non-geographic number instead, please contact us at ${SUPPORT_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`,
);

function assertNoEmoji(text: string): void {
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, text);
}

test("trial emails say £29.99 a month once", () => {
  assert.equal(PRICE, "£29.99 a month");
  const start = cardTrialStartMails({
    email: "sam@school.test",
    link: "https://amber.example.test/amber/magic?t=abc",
    portal: PORTAL,
    price: PRICE,
    clientId: "client-1",
    grant: "",
    goLive: true,
  });
  const texts = [
    start[0]?.text ?? "",
    cardTrialReminderText("Alpha School", "22 June 2026", PRICE, PORTAL),
    planStartedText("Alpha School", "Entry", PRICE, 100, PORTAL),
    trialStartedAtGoLiveText("Alpha School", 7, "27 June 2026", PRICE, PORTAL),
  ];
  for (const text of texts) {
    assert.match(text, /£29\.99 a month/);
    assert.equal(text.includes("a month a month"), false, text);
  }
});

test("a no-card trial reminder offers to keep the number or ask for a local one", () => {
  const text = noCardTrialReminderText("Test Driving School Sutton", "27 December 2026", CARD_LINK);
  assert.equal(
    text,
    [
      "The free trial for Test Driving School Sutton ends on 27 December 2026.",
      `To keep your existing number, add a card here:\n\n${CARD_LINK}`,
      `If you would prefer a local or non-geographic number instead, please contact us at ${SUPPORT_EMAIL}.`,
    ].join("\n\n"),
  );
  assert.match(text, LOCAL_NUMBER);
  assertNoEmoji(text);
});

test("a no-card trial reminder without a checkout link still offers both number choices", () => {
  const text = noCardTrialReminderText("Alpha School", "27 December 2026", "");
  assert.match(text, /To keep your existing number, reply to this email if you want to add a card\./);
  assert.match(text, LOCAL_NUMBER);
  assert.equal(text.includes("/amber/checkout"), false);
  assertNoEmoji(text);
});

test("a card-backed trial reminder offers to keep the number or ask for a local one", () => {
  const text = cardTrialReminderText("Alpha School", "22 June 2026", PRICE, PORTAL);
  assert.equal(
    text,
    [
      "The free trial for Alpha School ends on 22 June 2026.",
      `To keep your existing number, you do not need to do anything. After that, ${PRICE} is charged to the card you gave when you signed up. No VAT is added.`,
      `To cancel before then and pay nothing, or to change the card:\n\n${PORTAL}`,
      `If you would prefer a local or non-geographic number instead, please contact us at ${SUPPORT_EMAIL}.`,
    ].join("\n\n"),
  );
  assert.match(text, /£29\.99 a month/);
  assert.equal(text.includes("a month a month"), false);
  assertNoEmoji(text);
});

test("a card-backed trial reminder without a portal link still offers both number choices", () => {
  const text = cardTrialReminderText("Alpha School", "22 June 2026", PRICE, "");
  assert.match(text, /To keep your existing number, you do not need to do anything\./);
  assert.match(text, /Reply to this email if you want to cancel or change the card\./);
  assert.match(text, LOCAL_NUMBER);
  assertNoEmoji(text);
});
