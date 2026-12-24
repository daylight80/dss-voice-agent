import assert from "node:assert/strict";
import test from "node:test";
import { isShortNoticeTest } from "../../src/receptionist/calls/short-notice.js";
import { parseFacts } from "../../src/receptionist/clients/facts.js";
import { instructionsForCall } from "../../src/receptionist/script/render.js";
import { sampleFacts } from "../helpers/facts.js";

const NOW = new Date("2026-06-30T23:30:00Z"); // 1 July in London
const rule = { short_notice_test_weeks: 4, short_notice_test_policy: "assessment_required" as const };

test("a full test date decides whether it is short notice, counted in London days", () => {
  assert.equal(isShortNoticeTest({ test_date: "2026-07-29" }, rule, NOW), true);
  assert.equal(isShortNoticeTest({ test_date: "2026-07-30" }, rule, NOW), false);
  assert.equal(isShortNoticeTest({ test_date: "2026-06-30" }, rule, NOW), false);
  assert.equal(isShortNoticeTest({ test_date: "2027-01-01", short_notice_test: true }, rule, NOW), false);
  assert.equal(isShortNoticeTest({ test_date: "next month", short_notice_test: true }, rule, NOW), true);
});

test("nothing is tagged when the school accepts short-notice tests", () => {
  assert.equal(isShortNoticeTest({ test_date: "2026-07-05", short_notice_test: true }, {}, NOW), false);
  assert.equal(
    isShortNoticeTest({ test_date: "2026-07-05" }, { ...rule, short_notice_test_policy: "allow" }, NOW),
    false,
  );
});

test("the rule is kept by the facts parser and added to the call script only when set", () => {
  const parsed = parseFacts({ ...sampleFacts(), ...rule });
  assert.ok(parsed.ok);
  assert.equal(parsed.facts.short_notice_test_weeks, 4);
  const bad = parseFacts({ ...sampleFacts(), short_notice_test_weeks: 40, short_notice_test_policy: "no" });
  assert.ok(bad.ok && !("short_notice_test_weeks" in bad.facts) && !("short_notice_test_policy" in bad.facts));

  const script = (facts: ReturnType<typeof sampleFacts>) =>
    instructionsForCall({ base: "Base", facts, now: NOW, bankHolidays: false });
  assert.match(script({ ...sampleFacts(), ...rule }), /within 4 weeks/);
  assert.match(script({ ...sampleFacts(), ...rule, short_notice_test_policy: "decline" }), /Do not promise a callback/);
  assert.doesNotMatch(script(sampleFacts()), /Short-notice/);
});
