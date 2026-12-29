import assert from "node:assert/strict";
import test from "node:test";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { sendClientPush } from "../../src/receptionist/companion/push.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

test("a phone Expo no longer knows is removed and not counted as sent", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
    for (const token of ["ExponentPushToken[live]", "ExponentPushToken[gone]"]) {
      await pool.query("insert into client_push_tokens (client_id, expo_push_token, platform) values ($1, $2, 'android')", [id, token]);
    }
    const expo: typeof fetch = async (_url, init) => {
      const messages = JSON.parse(String(init?.body)) as Array<{ to: string }>;
      return Response.json({
        data: messages.map((message) =>
          message.to.includes("gone") ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok" },
        ),
      });
    };
    const result = await sendClientPush(pool, id, { title: "T", body: "B" }, expo);
    assert.equal(result.sent, 1);
    const left = await pool.query("select expo_push_token from client_push_tokens");
    assert.deepEqual(left.rows, [{ expo_push_token: "ExponentPushToken[live]" }]);
  });
});
