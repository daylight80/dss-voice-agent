import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("the WordPress draft has the button URLs and does not approve a money-back promise", () => {
  const text = fs.readFileSync(new URL("../../docs/wordpress-changes.md", import.meta.url), "utf8");
  assert.match(text, /\/amber\/checkout\?plan=entry/);
  assert.match(text, /\/amber\/checkout\?plan=plan200/);
  assert.match(text, /\/amber\/checkout\?plan=plan300/);
  assert.match(text, /\/amber\/checkout\?plan=entry&trial=1/);
  assert.match(text, /tel:\+442081941993/);
  assert.match(text, /No set-up fee/);
  assert.match(text, /pupils/);
  assert.match(text, /not approved/i);
  assert.equal(text.includes("plugin"), true);
  assert.equal(/sk_|whsec_|AC[0-9a-f]{32}/i.test(text), false);
});
