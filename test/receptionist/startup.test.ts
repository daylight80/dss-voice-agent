import assert from "node:assert/strict";
import { test } from "node:test";
import { startReceptionist, startReceptionistOrCarryOn } from "../../src/receptionist/startup.js";

test("a receptionist that cannot start leaves the service running and raises an alert", async () => {
  const alerts: string[] = [];
  const alert = async (reason: string) => void alerts.push(reason);

  const badSettings = () => startReceptionist({ RECEPTIONIST_ENABLED: "true" });
  assert.equal(await startReceptionistOrCarryOn(badSettings, alert), undefined);
  assert.match(alerts[0], /DATABASE_URL/);

  const hangs = () => new Promise<undefined>(() => undefined);
  assert.equal(await startReceptionistOrCarryOn(hangs, alert, 20), undefined);
  assert.match(alerts[1], /took longer/);

  assert.equal(await startReceptionistOrCarryOn(() => startReceptionist({}), alert), undefined);
  assert.equal(alerts.length, 2);
});
