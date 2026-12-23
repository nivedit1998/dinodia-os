const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { inspectBackupDocument, recoveryDocument } = require("../scripts/recover-store");

function incidentFixture() {
  const expected = {
    backupSha256: "",
    homeId: "home-recovery-test",
    hubInstallId: "install-recovery-test",
    deviceId: "zigbee:c09b9efffeadb2a3",
    ieeeAddress: "c09b9efffeadb2a3",
    deviceName: "Room 1 Radiator",
    areaName: "Room 1",
    areaId: "area-1",
    canonicalAreaId: "cloud-room-1",
    areaCount: 12,
    coordinatorPath: "/dev/serial/by-id/usb-test-38fd-if00-port0",
  };
  const areas = Object.fromEntries(Array.from({ length: expected.areaCount }, (_, index) => {
    const id = `area-${index + 1}`;
    return [id, { id, name: index < 2 ? expected.areaName : `Room ${index + 1}` }];
  }));
  const document = {
    version: 10,
    platform: {
      paired: true,
      homeId: expected.homeId,
      hubInstallId: expected.hubInstallId,
      devicePolicies: {
        [expected.deviceId]: {
          managementClass: "PROPERTY_DEVICE", ownerMembershipId: null, lifecycle: "INSTALLED",
          analyticsCategory: "RADIATOR", canonicalAreaIds: ["cloud-room-1"], osAreaIds: ["area-1"],
        },
      },
      areaBindings: [{ areaId: "cloud-room-1", hubAreaId: "area-1" }],
    },
    areas,
    devices: {
      [expected.deviceId]: {
        id: expected.deviceId, name: expected.deviceName, areaId: "area-1",
        protocolIdentity: { ieeeAddress: expected.ieeeAddress }, labelIds: ["radiator"],
      },
    },
    zigbee: { adapterPath: "/dev/serial/by-id/usb-test-38fd-if00-port0" },
    syncOutbox: {
      streamId: "verified-test-stream-0001", acknowledgedSequence: 7, nextSequence: 10,
      inFlight: null, gapDetected: false, criticalBacklog: false, telemetryPaused: false, droppedTelemetryCount: 0,
      events: [8, 9].map((sequence) => ({ sequence, id: `event-${sequence}`, type: "device.upsert", payload: { osDeviceId: expected.deviceId } })),
    },
  };
  const bytes = Buffer.from(JSON.stringify(document));
  expected.backupSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { expected, document, bytes };
}

test("incident Store recovery resolves the radiator's bound Area when Area names are duplicated", () => {
  const { expected, document } = incidentFixture();
  const summary = inspectBackupDocument(document, expected);
  assert.equal(summary.homeId, expected.homeId);
  assert.equal(summary.areaCount, 12);
  assert.equal(summary.areaId, "area-1");
  assert.equal(summary.canonicalAreaId, "cloud-room-1");
  assert.equal(summary.deviceId, expected.deviceId);
  assert.equal(summary.pendingCount, 2);
  assert.equal(Object.values(document.areas).filter((area) => area.name === "Room 1").length, 2);

  assert.throws(() => inspectBackupDocument({ ...document, platform: { ...document.platform, homeId: "other-home" } }, expected),
    (error) => error.code === "recovery_store_identity_mismatch");
  assert.throws(() => inspectBackupDocument({ ...document, zigbee: { adapterPath: "/dev/serial/by-id/other-if00-port0" } }, expected),
    (error) => error.code === "recovery_store_coordinator_mismatch");
  const wrongAssignedArea = structuredClone(document);
  wrongAssignedArea.devices[expected.deviceId].areaId = "area-2";
  assert.throws(() => inspectBackupDocument(wrongAssignedArea, expected),
    (error) => error.code === "recovery_store_area_mismatch");
  const missingCanonicalBinding = structuredClone(document);
  missingCanonicalBinding.platform.areaBindings[0].areaId = "other-cloud-area";
  assert.throws(() => inspectBackupDocument(missingCanonicalBinding, expected),
    (error) => error.code === "recovery_store_device_mismatch");
  const ambiguousBinding = structuredClone(document);
  ambiguousBinding.platform.areaBindings.push({ areaId: "cloud-room-1", hubAreaId: "area-1" });
  assert.throws(() => inspectBackupDocument(ambiguousBinding, expected),
    (error) => error.code === "recovery_store_device_mismatch");
  const gap = structuredClone(document);
  gap.syncOutbox.events[1].sequence = 10;
  assert.throws(() => inspectBackupDocument(gap, expected), (error) => error.code === "recovery_store_outbox_invalid");
});

test("incident recovery binds its durable marker to exact source bytes and never mutates the supplied backup", () => {
  const { expected, bytes } = incidentFixture();
  const before = Buffer.from(bytes);
  const recovered = recoveryDocument(bytes, expected, new Date("2026-10-16T12:00:00.000Z"));
  assert.equal(recovered.document.syncOutboxRecovery.backupSha256, expected.backupSha256);
  assert.equal(recovered.document.syncOutboxRecovery.previousStreamId, "verified-test-stream-0001");
  assert.deepEqual(bytes, before);
  assert.notEqual(recovered.bytes.toString("utf8"), bytes.toString("utf8"));
  assert.throws(() => recoveryDocument(bytes, { ...expected, backupSha256: "0".repeat(64) }),
    (error) => error.code === "recovery_backup_hash_mismatch");
});
