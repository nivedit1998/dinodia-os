"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Store } = require("../src/store");
const { EXTERNAL_PHASE } = require("../src/updater/executor");

// Mirror of Platform's hubSyncEnvelope `update.status` validation (exact keys and enumerations).
// A Hub that emits anything outside it would have its whole sync batch rejected, so every state
// the new executor can report must stay inside this contract.
const KEYS = ["trustState", "phase", "activeReleaseVersion", "attemptId", "releaseId", "attemptPhase", "resultCode", "updatedAt", "busy", "revision"];
const PHASES = ["idle", "downloading", "verifying", "staged", "maintenance", "activating", "health_check", "active", "failed", "rolled_back", "unavailable"];
const ATTEMPT_PHASES = ["downloading", "verifying", "staged", "maintenance", "activating", "health_check", "active", "failed", "rolled_back"];
function platformAccepts(payload) {
  return Object.keys(payload).sort().join() === [...KEYS].sort().join()
    && ["ready", "unprovisioned", "unavailable"].includes(payload.trustState) && PHASES.includes(payload.phase)
    && (payload.attemptId === null || (typeof payload.attemptId === "string" && payload.attemptId.length >= 1 && payload.attemptId.length <= 96))
    && (payload.releaseId === null || payload.releaseId.length <= 96)
    && (payload.attemptPhase === null || ATTEMPT_PHASES.includes(payload.attemptPhase))
    && (payload.resultCode === null || /^[A-Z0-9_-]{1,96}$/.test(payload.resultCode))
    && typeof payload.busy === "boolean" && Number.isSafeInteger(payload.revision) && payload.revision >= 1
    && !(payload.phase === "active" && payload.trustState !== "ready");
}

const RESULTS = ["activated", "activated_after_interruption", "rolled_back", "rollback_blocked_store_incompatible", "recovery_failed", "interrupted_attempt_restored",
  "interrupted_before_activation", "deferred_outside_window", "deferred_not_before", "deferred_jitter", "deferred_awaiting_current_authorization", "deferred_authorization_expired",
  "DOWNLOAD_INTERRUPTED", "DOWNLOAD_INCOMPLETE", "ARTIFACT_HASH_MISMATCH", "HUB_NOT_AUTHORIZED", "SEQUENCE_NOT_NEWER", "CANDIDATE_PROBATION_FAILED", "INSTALLER_CONFLICT", "CLOCK_ROLLED_BACK"];

test("every phase and result the OTA executor can report is accepted by Platform's update.status contract", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-ota-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, "dinodia.json"));
  await store.persist();
  let emitted = 0;
  for (const internal of Object.keys(EXTERNAL_PHASE)) {
    for (const result of RESULTS) {
      const status = {
        phase: EXTERNAL_PHASE[internal], phaseDetail: internal, trustState: "ready", activeReleaseVersion: "2.1.0", busy: false, sequenceFloor: 3, manualRecovery: internal === "manual_recovery",
        deferred: null, lastAttempt: { attemptId: "attempt-1-r2", releaseId: "native-v2-0123456789abcdef01234567", phase: EXTERNAL_PHASE[internal], result, updatedAt: "2026-11-22T12:00:00.000Z" },
      };
      const before = store.state.syncOutbox.events.length;
      const changed = await store.ensureUpdaterStatusEvent(status, Date.parse("2026-11-22T12:00:00Z"));
      if (!changed) continue;
      emitted += 1;
      const event = store.state.syncOutbox.events.at(-1);
      assert.equal(event.type, "update.status");
      assert.ok(platformAccepts(event.payload), `${internal}/${result}: ${JSON.stringify(event.payload)}`);
      assert.ok(store.state.syncOutbox.events.length >= before);
    }
  }
  assert.ok(emitted > 20, "many distinct states were exercised");
});

test("OTA-only status fields (phaseDetail, sequenceFloor, deferred, manualRecovery) never leak into the cloud event", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-ota-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, "dinodia.json"));
  await store.persist();
  await store.ensureUpdaterStatusEvent({ phase: "staged", phaseDetail: "staged", trustState: "ready", activeReleaseVersion: "2.0.0", busy: false, sequenceFloor: 9, manualRecovery: true,
    deferred: { releaseId: "x", reason: "outside_window", retryAt: "2026-11-23T01:00:00Z" }, lastAttempt: { attemptId: "a", releaseId: "r", phase: "staged", result: "deferred_outside_window", updatedAt: "2026-11-22T12:00:00Z" } }, Date.now());
  const payload = store.state.syncOutbox.events.at(-1).payload;
  assert.deepEqual(Object.keys(payload).sort(), [...KEYS].sort());
  assert.equal(JSON.stringify(payload).includes("retryAt"), false);
});
