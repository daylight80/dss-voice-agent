import assert from "node:assert/strict";
import test from "node:test";
import { amberCssHref, amberCssVersion, amberPageHtml } from "../../src/receptionist/web/html.js";

test("Amber pages cache-bust the stylesheet with a content hash", () => {
  const version = amberCssVersion();
  assert.match(version, /^[0-9a-f]{12}$/);
  assert.equal(amberCssHref(), `/amber/static/amber.css?v=${version}`);
  assert.match(amberPageHtml("Schools", "<p>Ready.</p>"), new RegExp(`/amber/static/amber\\.css\\?v=${version}`));
});
