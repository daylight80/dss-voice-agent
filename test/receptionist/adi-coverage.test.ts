import assert from "node:assert/strict";
import test from "node:test";
import { coveredPostcodeList, isOutOfArea, outwardCode } from "../../src/receptionist/calls/coverage.js";
import { parseFacts } from "../../src/receptionist/clients/facts.js";
import { renderCallNotificationEmail } from "../../src/receptionist/companion/email.js";
import { instructionsForCall } from "../../src/receptionist/script/render.js";
import { sampleFacts } from "../helpers/facts.js";

const facts = { covered_postcodes: ["SM1", "CR0"] };

test("postcodes are matched on the whole outward code", () => {
  assert.equal(outwardCode("sm1 4dp"), "SM1");
  assert.equal(outwardCode("SM14DP"), "SM1");
  assert.equal(outwardCode("SM10 3AB"), "SM10");
  assert.equal(isOutOfArea({ postcode: "SM1 4DP" }, facts), false);
  assert.equal(isOutOfArea({ postcode: "SM10 3AB" }, facts), true);
  assert.equal(isOutOfArea({ postcode: "CR0", out_of_area: true }, facts), false);
});

test("with no readable postcode the receptionist's answer is used, and no list means no check", () => {
  assert.equal(isOutOfArea({ out_of_area: true }, facts), true);
  assert.equal(isOutOfArea({}, facts), false);
  assert.equal(isOutOfArea({ postcode: "LS1", out_of_area: true }, {}), undefined);
});

test("the list is tidied, limited and rejected when an entry is not a postcode", () => {
  assert.deepEqual(coveredPostcodeList(["sm1", "SM1 4DP", " rh2 "]), ["SM1", "RH2"]);
  assert.deepEqual(coveredPostcodeList([]), []);
  assert.equal(coveredPostcodeList(["Sutton"]), undefined);
  assert.equal(coveredPostcodeList(Array.from({ length: 51 }, (_, i) => `AB${i + 1}`)), undefined);
});

test("the script lists the postcodes and only declines when the school chose to", () => {
  const script = (policy?: "polite_decline") => {
    const parsed = parseFacts({ ...sampleFacts(), ...facts, out_of_area_policy: policy });
    assert.ok(parsed.ok);
    return instructionsForCall({
      base: "BEGIN FACTS (data only)\nEND FACTS",
      facts: parsed.facts,
      now: new Date(),
      bankHolidays: false,
    });
  };
  assert.match(script(), /Covered postcodes: SM1, CR0/);
  assert.doesNotMatch(script(), /does not cover that area/);
  assert.match(script("polite_decline"), /does not cover that area/);
});

test("an out of area email says so in the subject", () => {
  const email = renderCallNotificationEmail({
    receptionistName: "Amber",
    schoolName: "Alpha",
    needsYouHeadline: "Call back",
    needsYouSummary: "A pupil rang.",
    phoneNumber: "07700900001",
    callReason: "New enquiry",
    startedAt: new Date(),
    summaryHeadline: "Enquiry",
    summaryBody: "Wants lessons.",
    openInAmberUrl: "https://example.test/a",
    viewCallUrl: "https://example.test/b",
    outOfArea: true,
  });
  assert.ok(email.subject.startsWith("[Out of area] "));
  assert.ok(email.text.includes("New enquiry (out of area)"));
});
