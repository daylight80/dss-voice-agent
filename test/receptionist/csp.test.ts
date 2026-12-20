import assert from "node:assert/strict";
import test from "node:test";
import { amberContentSecurityPolicy } from "../../src/receptionist/web/html.js";

test("Amber CSP form-action allows the configured thank-you origin and Stripe billing", () => {
  const savedThankYou = process.env.WP_THANK_YOU_URL;
  const savedProduct = process.env.WP_PRODUCT_URL;
  process.env.WP_THANK_YOU_URL = "https://drivingschoolsolutions.co.uk/amber-thank-you/";
  process.env.WP_PRODUCT_URL = "https://drivingschoolsolutions.co.uk/services/ai-voice-receptionist-for-driving-schools/";
  try {
    const csp = amberContentSecurityPolicy();
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /https:\/\/drivingschoolsolutions\.co\.uk/);
    assert.match(csp, /https:\/\/billing\.stripe\.com/);
    assert.match(csp, /https:\/\/checkout\.stripe\.com/);
    assert.equal(csp.includes("amber-thank-you"), false);
    assert.equal(/form-action 'self'\s*;/.test(csp) || csp.endsWith("form-action 'self'"), false);
  } finally {
    if (savedThankYou === undefined) delete process.env.WP_THANK_YOU_URL;
    else process.env.WP_THANK_YOU_URL = savedThankYou;
    if (savedProduct === undefined) delete process.env.WP_PRODUCT_URL;
    else process.env.WP_PRODUCT_URL = savedProduct;
  }
});

test("Amber CSP ignores an unusable thank-you URL", () => {
  const saved = process.env.WP_THANK_YOU_URL;
  process.env.WP_THANK_YOU_URL = "javascript:alert(1)";
  try {
    const csp = amberContentSecurityPolicy();
    assert.equal(csp.includes("javascript:"), false);
    assert.match(csp, /form-action 'self'/);
  } finally {
    if (saved === undefined) delete process.env.WP_THANK_YOU_URL;
    else process.env.WP_THANK_YOU_URL = saved;
  }
});
