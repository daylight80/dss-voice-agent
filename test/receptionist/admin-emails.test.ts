import assert from "node:assert/strict";
import test from "node:test";
import { checkMobileNumber, formatClientDetails } from "../../src/receptionist/clients/contact-details.js";
import { planCheckout } from "../../src/receptionist/stripe/checkout.js";

test("Grant's client-details block lists all six fields and marks blanks as Not provided", () => {
  const filled = formatClientDetails({
    contactName: "Sam Taylor",
    schoolName: "Alpha Driving School",
    contactMobile: "+447700900123",
    contactEmail: "sam@alpha.test",
    websiteUrl: "https://alpha.test/",
    gbpUrl: "https://maps.example/alpha",
  });
  assert.equal(
    filled,
    [
      "Client's name: Sam Taylor",
      "Driving school name: Alpha Driving School",
      "Mobile number: +447700900123",
      "Email address: sam@alpha.test",
      "Website: https://alpha.test/",
      "Google Business Profile: https://maps.example/alpha",
    ].join("\n"),
  );

  const blank = formatClientDetails({});
  assert.match(blank, /Client's name: Not provided/);
  assert.match(blank, /Driving school name: Not provided/);
  assert.match(blank, /Mobile number: Not provided/);
  assert.match(blank, /Email address: Not provided/);
  assert.match(blank, /Website: Not provided/);
  assert.match(blank, /Google Business Profile: Not provided/);
});

test("a UK mobile is accepted and a landline is refused", () => {
  assert.deepEqual(checkMobileNumber("07700 900123"), { ok: true, e164: "+447700900123" });
  assert.equal(checkMobileNumber("01737 123456").ok, false);
  assert.equal(checkMobileNumber("").ok, false);
});

test("Stripe Checkout stays email-only and does not add extra fields", () => {
  const session = planCheckout({
    plan: "entry",
    priceId: "price_entry",
    trial: true,
    trialDays: 7,
    successUrl: "https://amber.example.test/amber/welcome?cs={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://example.test/pricing",
    allowPromotionCodes: false,
  });
  assert.equal("customFields" in session, false);
  assert.equal("phoneNumberCollection" in session, false);
  assert.deepEqual(Object.keys(session).sort(), [
    "allowPromotionCodes",
    "automaticTax",
    "billingAddressCollection",
    "cancelUrl",
    "lineItems",
    "locale",
    "metadata",
    "mode",
    "paymentMethodCollection",
    "submitMessage",
    "subscriptionData",
    "successUrl",
    "termsOfService",
  ]);
});
