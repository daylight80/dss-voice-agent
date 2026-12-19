import assert from "node:assert/strict";
import test from "node:test";
import { checkTransferNumber } from "../../src/receptionist/clients/transfer-number.js";

const cases: Array<{ number: string; ok: boolean; reason?: string }> = [
  { number: "+447700900123", ok: true },
  { number: "07700 900123", ok: true },
  { number: "+442081941993", ok: true },
  { number: "+441737000111", ok: true },
  { number: "+443001112233", ok: true },
  { number: "+447012345678", ok: false, reason: "personal" },
  { number: "+447612345678", ok: false, reason: "pager" },
  { number: "+449001112233", ok: false, reason: "premium" },
  { number: "+441181234567", ok: true },
  { number: "0118 123 4567", ok: true },
  { number: "+44118500", ok: false, reason: "directory" },
  { number: "+44118118", ok: false, reason: "directory" },
  { number: "+448001112233", ok: false, reason: "freephone" },
  { number: "+448081112233", ok: false, reason: "freephone" },
  { number: "+448431112233", ok: false, reason: "service_number" },
  { number: "+448441112233", ok: false, reason: "service_number" },
  { number: "+448451112233", ok: false, reason: "service_number" },
  { number: "+448701112233", ok: false, reason: "service_number" },
  { number: "+448711112233", ok: false, reason: "service_number" },
  { number: "+448721112233", ok: false, reason: "service_number" },
  { number: "+448731112233", ok: false, reason: "service_number" },
  { number: "+445001112233", ok: false, reason: "not_accepted" },
  { number: "+33123456789", ok: false, reason: "not_uk" },
  { number: "", ok: false, reason: "empty" },
];

test("transfer numbers follow the UK class rules", () => {
  for (const item of cases) {
    const result = checkTransferNumber(item.number);
    assert.equal(result.ok, item.ok, item.number);
    if (!result.ok) assert.equal(result.reason, item.reason, item.number);
    if (result.ok) assert.equal(result.ownership, "not_checked");
  }
});

test("a school's own receptionist number cannot be the transfer target", () => {
  const result = checkTransferNumber("+447700900123", { ownNumbers: ["+447700900123"] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "own_number");
});

test("an ownership check is not available, so a valid number is still accepted", () => {
  const result = checkTransferNumber("+447700900123", { verifyOwnership: true });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.ownership, "not_available");
});
