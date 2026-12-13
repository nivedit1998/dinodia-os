"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { PlatformPairing: PlatformPairingService } = require("../src/platformPairing");

function relay({ apply, clock = { now: 1_000_000 } } = {}) {
  const calls = [];
  const service = Object.create(PlatformPairingService.prototype);
  service.clock = () => clock.now;
  service.applyUpdateOffer = apply || (async (envelope, authorization) => { calls.push({ envelope, authorization }); return { ok: true }; });
  service.updateOfferState = { key: null, at: 0, rejected: false, inFlight: false };
  return { service, calls, clock };
}
const envelope = (attemptId = "attempt-1") => ({ payload: { attemptId }, signature: "s" });
const offer = (extra = {}) => ({ offerId: "offer-1", mode: "activate", activationLeaseMs: 20_000, envelope: envelope(), ...extra });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a missing, null or malformed offer is ignored and can never break the heartbeat path", async () => {
  const { service, calls } = relay();
  for (const bad of [undefined, null, 5, "x", [], {}, { offerId: "o", mode: "activate" }, offer({ mode: "run" }), offer({ extra: 1 }), offer({ offerId: "../x" }),
    offer({ envelope: { payload: {} } }), offer({ envelope: { payload: {}, signature: "s", command: "reboot" } }), offer({ envelope: { payload: { pad: "x".repeat(20_000) }, signature: "s" } })]) {
    assert.equal(service.relayUpdateOffer(bad), false);
  }
  await settle();
  assert.equal(calls.length, 0);
  const noUpdater = relay();
  noUpdater.service.applyUpdateOffer = null;
  assert.equal(noUpdater.service.relayUpdateOffer(offer()), false, "an unconfigured Hub ignores offers (old Hub behaviour)");
});

test("activate offers carry live authorization, stage offers do not, and repeats are deduplicated", async () => {
  const { service, calls, clock } = relay();
  assert.equal(service.relayUpdateOffer(offer(), null, 1_000_000), true);
  await settle();
  assert.equal(calls[0].authorization, 1_020_000);
  assert.equal(service.relayUpdateOffer(offer()), false, "same offer within a minute is not re-sent");
  clock.now += 61_000;
  assert.equal(service.relayUpdateOffer(offer()), true, "re-sent after a minute so an opening window is noticed");
  await settle();
  clock.now += 61_000;
  assert.equal(service.relayUpdateOffer(offer({ offerId: "offer-2", mode: "stage" })), true);
  await settle();
  assert.equal(calls.at(-1).authorization, "stage");
});

test("a refused offer backs off, a busy updater is left alone, and a failing updater never throws", async () => {
  const clock = { now: 5_000_000 };
  const seen = [];
  const { service } = relay({ clock, apply: async () => { seen.push(1); return { ok: false, code: "HUB_NOT_AUTHORIZED" }; } });
  assert.equal(service.relayUpdateOffer(offer()), true);
  await settle();
  clock.now += 120_000;
  assert.equal(service.relayUpdateOffer(offer()), false, "refused offers are retried at most every 15 minutes");
  clock.now += 15 * 60_000;
  assert.equal(service.relayUpdateOffer(offer()), true);
  await settle();
  assert.equal(seen.length, 2);
  assert.equal(service.relayUpdateOffer(offer({ offerId: "offer-9" }), { busy: true }), false, "never started while an install is running");
  const throwing = relay({ apply: async () => { throw new Error("updater service unavailable"); } });
  assert.equal(throwing.service.relayUpdateOffer(offer()), true);
  await settle();
  const sync = relay({ apply: () => { throw new Error("sync throw"); } });
  assert.doesNotThrow(() => sync.service.relayUpdateOffer(offer()));
});

test("the updater reading is taken only after Platform's stamp arrived, and in-flight work counts as busy", async () => {
  const { service } = relay();
  const status = { phase: "idle", phaseDetail: "idle", busy: false, manualRecovery: false, deferred: null, lastAttempt: { result: "recovery_failed" } };
  let reads = 0;
  service.getUpdaterStatus = async () => { reads += 1; return status; };
  service.updateObservationStamp = null;
  assert.equal(await service.updaterObservation(), null, "no stamp (first poll or an older Platform): nothing is claimed");
  assert.equal(reads, 0);
  service.updateObservationStamp = "1700000000000.sig";
  assert.deepEqual(await service.updaterObservation(), { stamp: "1700000000000.sig", busy: false, phase: "idle", phaseDetail: "idle", manualRecovery: false, deferred: false, resultCode: "RECOVERY_FAILED" });
  service.updateOfferState.inFlight = true;
  assert.equal((await service.updaterObservation()).busy, true);
  service.getUpdaterStatus = async () => ({ phase: "unavailable", trustState: "unavailable", busy: false });
  assert.equal(await service.updaterObservation(), null, "an unreadable updater proves nothing");
  service.getUpdaterStatus = async () => { throw new Error("socket closed"); };
  assert.equal(await service.updaterObservation(), null);
});
