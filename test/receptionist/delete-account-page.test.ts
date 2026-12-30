import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";

test("the account deletion page is public and says how to ask, what goes and what stays", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/amber/delete-account`);
    assert.equal(res.status, 200);
    const page = await res.text();
    for (const words of [/AI Call Assist/, /Driving School Solutions Limited/, /within 30 days/, /What we delete/, /What we keep/]) {
      assert.match(page, words);
    }
    assert.match(page, /href="mailto:aicallassist@drivingschoolsolutions\.co\.uk\?subject=Delete%20my%20account"/);
  } finally {
    server.close();
  }
});
