"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Store } = require("../src/store");

async function freshStore(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dinodia-home-cleanup-erase-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return new Store(path.join(directory, "dinodia.json"));
}

test("owner-history erase compacts unsent history in place, keeps structural events and every cursor, and clears local history", async (t) => {
  const store = await freshStore(t);
  await store.queueSyncEvent("update.status", "updater", { revision: 1, trustState: "unprovisioned" }, { critical: true });
  await store.queueSyncEvent("usage.bucket", "bucket-1", { onSeconds: 10 });
  await store.queueSyncEvent("temperature.sample", "sample-1", { value: 20 });
  await store.queueSyncEvent("area.upsert", "area-1", { name: "Kitchen" }, { critical: true });
  await store.queueSyncEvent("analytics.day", "day-1", { total: 5 });
  await store.mutateAtomically((state) => {
    state.heatingUsage = { schemaVersion: 2, entities: { a: { x: 1 } }, totals: { a: 5 }, intervals: [{ s: 1 }], config: { keep: true }, lastResetAt: "2026-01-01T00:00:00.000Z" };
    state.electricUsage = { schemaVersion: 1, entities: { e: { onSeconds: 9 } }, pending: [{ p: 1 }], lastResetAt: null };
    state.activity.records = [{ id: 1 }]; state.activity.activeIncidents = { i: {} };
    state.events = [{ id: "e" }]; state.automationExecutions = [{ id: "x" }]; state.automationIdempotency = { k: 1 }; state.automationOccurrences = { o: 1 };
    state.syncUsage.buckets = { b: { onSeconds: 1 } }; state.syncUsage.queuedRevisions = { b: 1 }; state.syncUsage.temperatureQueuedKeys = ["k"];
    state.syncUsage.dailyAnalytics = { version: 1, config: { c: 1 }, days: { d: {} }, temperatures: { t: {} }, queuedRevisions: { d: 1 }, queuedSequences: { d: 1 }, assignmentEpochs: { keep: 1 }, barrierQueued: true };
    state.syncUsage.stateAnalytics = { version: 1, config: { c: 1 }, sources: { keep: 1 }, days: { d: {} }, queued: { d: 1 } };
  });
  const before = store.getSyncOutbox();
  const result = await store.eraseOwnerHistoryForHomeCleanup();
  const after = store.getSyncOutbox();
  assert.equal(result.compacted, 3);
  assert.equal(result.retainedInFlight, 0);
  assert.deepEqual(after.events.map((event) => event.sequence), before.events.map((event) => event.sequence), "contiguous sequences are unchanged");
  assert.deepEqual(after.events.map((event) => event.type), ["update.status", "sync.compacted", "sync.compacted", "area.upsert", "sync.compacted"]);
  assert.equal(after.streamId, before.streamId);
  assert.equal(after.nextSequence, before.nextSequence);
  assert.equal(after.acknowledgedSequence, before.acknowledgedSequence);
  for (const event of after.events.filter((entry) => entry.type === "sync.compacted")) {
    assert.deepEqual(Object.keys(event.payload), ["supersededBy"], "no history payload survives");
    assert.equal(event.aggregateId, "");
  }
  const state = store.state;
  assert.deepEqual(state.heatingUsage, { schemaVersion: 2, entities: {}, totals: {}, intervals: [], config: { keep: true }, lastResetAt: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual(state.electricUsage.entities, {}); assert.deepEqual(state.electricUsage.pending, []);
  assert.deepEqual(state.activity.records, []); assert.deepEqual(state.activity.activeIncidents, {});
  assert.deepEqual([state.events, state.automationExecutions, state.automationIdempotency, state.automationOccurrences], [[], [], {}, {}]);
  assert.deepEqual(state.syncUsage.buckets, {}); assert.deepEqual(state.syncUsage.temperatureQueuedKeys, []);
  assert.deepEqual(state.syncUsage.dailyAnalytics.days, {}); assert.deepEqual(state.syncUsage.dailyAnalytics.queuedSequences, {});
  assert.deepEqual(state.syncUsage.dailyAnalytics.assignmentEpochs, { keep: 1 }, "live accounting identity is kept");
  assert.equal(state.syncUsage.dailyAnalytics.barrierQueued, true);
  assert.deepEqual(state.syncUsage.stateAnalytics.days, {}); assert.deepEqual(state.syncUsage.stateAnalytics.sources, { keep: 1 });
  assert.deepEqual((await store.eraseOwnerHistoryForHomeCleanup()), { compacted: 0, retainedInFlight: 0 }, "a second erase is a no-op");
});

test("a batch already prepared for upload is never rewritten; its history is only counted", async (t) => {
  const store = await freshStore(t);
  await store.queueSyncEvent("usage.bucket", "bucket-1", { onSeconds: 10 });
  const batch = await store.prepareSyncBatch("hub-1", { kind: "dinodia_os", version: "test", capabilities: {} });
  await store.queueSyncEvent("temperature.sample", "sample-2", { value: 21 });
  const result = await store.eraseOwnerHistoryForHomeCleanup();
  assert.equal(result.retainedInFlight, 1);
  assert.equal(result.compacted, 1, "only the not-yet-prepared event is compacted");
  const after = store.getSyncOutbox();
  assert.deepEqual(after.inFlight.events.map((event) => event.type), batch.events.map((event) => event.type), "the signed in-flight range is untouched");
  assert.equal(after.inFlight.events[0].type, "usage.bucket");
});

async function storeWithPreparedHistory(t) {
  const store = await freshStore(t);
  await store.queueSyncEvent("usage.bucket", "bucket-1", { onSeconds: 10 });
  await store.queueSyncEvent("temperature.sample", "sample-1", { value: 20 });
  const batch = await store.prepareSyncBatch("hub-1", { kind: "dinodia_os", version: "test", capabilities: {} });
  await store.eraseOwnerHistoryForHomeCleanup();
  return { store, batch };
}

test("a prepared batch the Platform provably never accepted is dropped and its history compacted", async (t) => {
  const { store } = await storeWithPreparedHistory(t);
  const streamId = store.getSyncOutbox().streamId;
  const outcome = await store.resolveInFlightOwnerHistory({ serverAcceptedSequence: 0, serverStreamId: null });
  assert.deepEqual(outcome, { resolved: true, action: "dropped", compacted: 2 });
  const outbox = store.getSyncOutbox();
  assert.equal(outbox.inFlight, null);
  assert.deepEqual(outbox.events.map((event) => event.type), ["sync.compacted", "sync.compacted"]);
  assert.equal(outbox.streamId, streamId);
  assert.equal(outbox.acknowledgedSequence, 0);
});

test("a prepared batch the Platform already accepted needs no rewrite and cannot leak", async (t) => {
  const { store, batch } = await storeWithPreparedHistory(t);
  const outcome = await store.resolveInFlightOwnerHistory({ serverAcceptedSequence: batch.toSequence, serverStreamId: store.getSyncOutbox().streamId });
  assert.deepEqual(outcome, { resolved: true, action: "already_accepted" });
  assert.ok(store.getSyncOutbox().inFlight, "the accepted batch is left for its normal acknowledgement");
});

test("an unprovable cursor keeps release blocked and changes nothing", async (t) => {
  const { store } = await storeWithPreparedHistory(t);
  const before = JSON.stringify(store.getSyncOutbox());
  for (const input of [
    { serverAcceptedSequence: 1, serverStreamId: store.getSyncOutbox().streamId },   // inside the range
    { serverAcceptedSequence: 0, serverStreamId: "some-other-stream-identity" },     // stream mismatch
    { serverAcceptedSequence: 5, serverStreamId: null },                              // null stream cannot have progress
    { serverAcceptedSequence: Number.NaN, serverStreamId: null },
  ]) assert.equal((await store.resolveInFlightOwnerHistory(input)).resolved, false, JSON.stringify(input));
  assert.equal(JSON.stringify(store.getSyncOutbox()), before);
});
