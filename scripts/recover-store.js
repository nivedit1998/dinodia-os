#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { Store } = require("../src/store");
const { INITIALIZED_MARKER_SUFFIX, writeBytesAtomically } = require("../src/durableStoreFile");

const INCIDENT = Object.freeze({
  source: "/var/backups/dinodia-rad-sync-recovery-20261016T061910Z.m8C0bQ/dinodia.json",
  target: "/var/lib/dinodia-os/dinodia.json",
  backupSha256: "04d5ff25c8635544ec5de686572b4b4449aa7014e20b22b4e25c97b54bc1da60",
  damagedStoreSha256: "48866d70dfa53f0f47b45ba3d1cad0c44660c46390629914155af0c0c0e70fd5",
  damagedStoreBytes: 2234720,
  homeId: "a8218a24-8394-4d5b-8f23-06d205887abb",
  hubInstallId: "76b31e09-ebdd-4970-959a-6b9a9423cbbd",
  deviceId: "zigbee:c09b9efffeadb2a3",
  ieeeAddress: "c09b9efffeadb2a3",
  deviceName: "Room 1 Radiator",
  areaName: "Room 1",
  areaId: "d1e249c0-bb8a-472c-91ee-f53a8b742741",
  canonicalAreaId: "b03ce33e-cffb-4655-9eb5-96ded4768573",
  areaCount: 12,
  coordinatorPath: "/dev/serial/by-id/usb-SONOFF_SONOFF_Dongle_Lite_MG21_38fd633590a0ef1192769fa361ce3355-if00-port0",
});

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function inspectBackupDocument(document, expected = INCIDENT) {
  if (!document || typeof document !== "object" || Array.isArray(document) || Number(document.version) !== 10) {
    fail("recovery_store_schema_invalid", "The selected backup is not a supported Native OS Store schema-10 document");
  }
  const platform = document.platform || {};
  if (platform.paired !== true || String(platform.homeId || "") !== expected.homeId
    || String(platform.hubInstallId || "") !== expected.hubInstallId) {
    fail("recovery_store_identity_mismatch", "Backup Home/hub pairing identity does not match the verified incident identity");
  }
  const areas = document.areas && typeof document.areas === "object" && !Array.isArray(document.areas) ? document.areas : {};
  if (Object.keys(areas).length !== expected.areaCount) {
    fail("recovery_store_area_mismatch", "Backup does not contain the complete expected 12-Area Home inventory");
  }
  const device = document.devices?.[expected.deviceId];
  const areaId = String(device?.areaId || "");
  const assignedArea = areas[areaId];
  if (!assignedArea || String(assignedArea.id || "") !== areaId
    || String(assignedArea.name || "").trim() !== expected.areaName
    || expected.areaId && areaId !== expected.areaId) {
    fail("recovery_store_area_mismatch", "Radiator is not assigned to the reviewed Room 1 Area identity");
  }
  const ieee = String(device?.protocolIdentity?.ieeeAddress || "").replace(/^0x/i, "").toLowerCase();
  const policy = platform.devicePolicies?.[expected.deviceId];
  const bindings = Array.isArray(platform.areaBindings) ? platform.areaBindings : [];
  const assignedBindings = bindings.filter((binding) => String(binding?.hubAreaId || "") === areaId);
  const canonicalAreaId = String(assignedBindings[0]?.areaId || "");
  if (!device || String(device.id || "") !== expected.deviceId || String(device.name || "") !== expected.deviceName
    || ieee !== expected.ieeeAddress || String(device.areaId || "") !== areaId
    || !Array.isArray(device.labelIds || device.labels) || !(device.labelIds || device.labels).map(String).includes("radiator")
    || policy?.managementClass !== "PROPERTY_DEVICE" || policy?.ownerMembershipId != null
    || policy?.lifecycle !== "INSTALLED" || policy?.analyticsCategory !== "RADIATOR"
    || !Array.isArray(policy.osAreaIds) || policy.osAreaIds.length !== 1 || String(policy.osAreaIds[0]) !== areaId
    || assignedBindings.length !== 1 || canonicalAreaId !== expected.canonicalAreaId
    || !Array.isArray(policy.canonicalAreaIds) || policy.canonicalAreaIds.length !== 1
    || String(policy.canonicalAreaIds[0]) !== canonicalAreaId) {
    fail("recovery_store_device_mismatch", "Backup does not match the paired Room 1 Radiator identity, permanent-device policy, category and label");
  }
  if (String(document.zigbee?.adapterPath || "") !== expected.coordinatorPath) {
    fail("recovery_store_coordinator_mismatch", "Backup does not select the confirmed …38fd Zigbee coordinator");
  }
  const outbox = document.syncOutbox || {};
  const acknowledged = Number(outbox.acknowledgedSequence);
  const next = Number(outbox.nextSequence);
  const pending = (Array.isArray(outbox.events) ? outbox.events : []).filter((event) => Number(event?.sequence) > acknowledged);
  if (typeof outbox.streamId !== "string" || !/^[a-zA-Z0-9._:-]{16,80}$/.test(outbox.streamId)
    || !Number.isSafeInteger(acknowledged) || acknowledged < 0 || !Number.isSafeInteger(next) || next <= acknowledged
    || outbox.inFlight != null || outbox.gapDetected === true || outbox.criticalBacklog === true
    || outbox.telemetryPaused === true || Number(outbox.droppedTelemetryCount || 0) !== 0
    || pending.length !== next - acknowledged - 1
    || pending.some((event, index) => Number(event.sequence) !== acknowledged + index + 1)) {
    fail("recovery_store_outbox_invalid", "Backup sync outbox is not a complete, non-inflight, gap-free sequence and cannot be safely reconciled");
  }
  if (document.syncOutboxRecovery != null) fail("recovery_store_already_marked", "The source backup already has a Store rollback recovery marker");
  return {
    homeId: String(platform.homeId),
    hubInstallId: String(platform.hubInstallId),
    deviceId: expected.deviceId,
    areaId,
    canonicalAreaId,
    areaCount: Object.keys(areas).length,
    streamId: outbox.streamId,
    acknowledgedSequence: acknowledged,
    nextSequence: next,
    pendingCount: pending.length,
    coordinator: String(document.zigbee.adapterPath),
  };
}

function recoveryDocument(sourceBytes, expected = INCIDENT, now = new Date()) {
  const digest = sha256(sourceBytes);
  if (digest !== expected.backupSha256) fail("recovery_backup_hash_mismatch", "The selected Store backup SHA-256 does not match the reviewed recovery source");
  let document;
  try { document = JSON.parse(sourceBytes.toString("utf8")); }
  catch (error) { fail("recovery_backup_json_invalid", `The selected Store backup is not valid JSON (${error.message})`); }
  const summary = inspectBackupDocument(document, expected);
  document.syncOutboxRecovery = {
    version: 1,
    backupSha256: digest,
    previousStreamId: summary.streamId,
    backupAcknowledgedSequence: summary.acknowledgedSequence,
    homeId: summary.homeId,
    hubInstallId: summary.hubInstallId,
    preparedAt: now.toISOString(),
  };
  return { document, summary, bytes: Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8") };
}

function systemdMainPid() {
  const result = spawnSync("systemctl", ["show", "dinodia-os.service", "--property=MainPID", "--property=ActiveState", "--value"], { encoding: "utf8" });
  if (result.status !== 0) fail("recovery_service_status_unavailable", "Could not verify the Dinodia OS service state");
  const [rawPid, activeState] = result.stdout.trim().split(/\s+/);
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid !== 0 || ["active", "activating", "deactivating"].includes(activeState)) {
    fail("recovery_service_not_stopped", "Dinodia OS is active, starting or stopping; stop it before restoring its Store");
  }
}

function validateIncidentFiles({ source = INCIDENT.source, target = INCIDENT.target, expected = INCIDENT } = {}) {
  if (path.resolve(source) !== INCIDENT.source || path.resolve(target) !== INCIDENT.target) {
    fail("recovery_path_not_authorized", "This recovery packet is pinned to the reviewed Pi backup and /var/lib/dinodia-os/dinodia.json only");
  }
  const parent = path.dirname(target);
  const parentInfo = fs.lstatSync(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) fail("recovery_target_parent_invalid", "The Store data directory is not a regular directory");
  const sourceInfo = fs.lstatSync(source);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) fail("recovery_source_invalid", "The selected recovery source is not a regular file");
  const sourceBytes = fs.readFileSync(source);
  const prepared = recoveryDocument(sourceBytes, expected);
  const currentInfo = fs.lstatSync(target);
  if (!currentInfo.isFile() || currentInfo.isSymbolicLink() || currentInfo.size !== expected.damagedStoreBytes
    || sha256(fs.readFileSync(target)) !== expected.damagedStoreSha256) {
    fail("recovery_current_store_changed", "The current Store no longer matches the inspected zero-filled incident file; stop and inspect before replacing it");
  }
  return { parent, sourceInfo, sourceBytes, prepared, currentInfo };
}

async function writeRootOwnedMarker(markerPath, uid, gid) {
  try {
    const info = fs.lstatSync(markerPath);
    if (!info.isFile() || info.isSymbolicLink() || fs.readFileSync(markerPath, "utf8") !== "dinodia-store-initialized-v1\n") {
      fail("recovery_store_marker_conflict", "Existing Store initialization marker is not a supported regular file");
    }
    return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await writeBytesAtomically(markerPath, Buffer.from("dinodia-store-initialized-v1\n", "utf8"), { mode: 0o600 });
  fs.chownSync(markerPath, uid, gid);
  const descriptor = fs.openSync(markerPath, "r");
  try { fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  const directory = fs.openSync(path.dirname(markerPath), "r");
  try { fs.fsyncSync(directory); }
  finally { fs.closeSync(directory); }
}

async function restoreIncidentBackup({ source = INCIDENT.source, target = INCIDENT.target, expected = INCIDENT } = {}) {
  if (process.getuid?.() !== 0) fail("recovery_root_required", "Run the guarded Store restore as root");
  systemdMainPid();
  const { parent, prepared, currentInfo } = validateIncidentFiles({ source, target, expected });
  if (!Number.isSafeInteger(currentInfo.uid) || !Number.isSafeInteger(currentInfo.gid)) {
    fail("recovery_target_invalid", "The Store target does not match the reviewed Pi path/ownership");
  }

  // Normalize/validate the exact staged document in a private, disposable
  // sibling before touching the damaged target. The original selected backup
  // remains untouched and its source hash is recorded in the marker.
  const stagePath = path.join(parent, `.dinodia-recovery-stage-${process.pid}-${crypto.randomUUID()}.json`);
  const descriptor = fs.openSync(stagePath, "wx", currentInfo.mode & 0o777);
  try {
    fs.writeFileSync(descriptor, prepared.bytes);
    fs.fchownSync(descriptor, currentInfo.uid, currentInfo.gid);
    fs.fchmodSync(descriptor, currentInfo.mode & 0o777);
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  let stagedStore;
  try {
    stagedStore = new Store(stagePath);
    const normalized = stagedStore.snapshot();
    if (normalized.platform?.homeId !== expected.homeId || !normalized.devices?.[expected.deviceId]
      || normalized.areas && Object.keys(normalized.areas).length !== expected.areaCount) {
      fail("recovery_staged_store_invalid", "Staged Native OS Store failed its normalized identity/inventory checks");
    }
  } catch (error) {
    fs.unlinkSync(stagePath);
    try { fs.unlinkSync(`${stagePath}${INITIALIZED_MARKER_SUFFIX}`); } catch { /* absent marker */ }
    throw error;
  }
  try { fs.unlinkSync(`${stagePath}${INITIALIZED_MARKER_SUFFIX}`); } catch { /* absent marker */ }

  await writeRootOwnedMarker(`${target}${INITIALIZED_MARKER_SUFFIX}`, currentInfo.uid, currentInfo.gid);
  const corruptPath = `${target}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try { fs.lstatSync(corruptPath); fail("recovery_corrupt_archive_exists", "The exact corrupt-Store archive path already exists"); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  await fs.promises.rename(target, corruptPath);
  try {
    await fs.promises.rename(stagePath, target);
    const directory = await fs.promises.open(parent, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (!fs.existsSync(target) && fs.existsSync(corruptPath)) await fs.promises.rename(corruptPath, target).catch(() => {});
    throw error;
  }
  const restored = new Store(target).snapshot();
  const result = {
    restored: true,
    sourceSha256: prepared.summary ? expected.backupSha256 : null,
    corruptCurrentPreservedAt: corruptPath,
    homeId: restored.platform.homeId,
    areaCount: Object.keys(restored.areas).length,
    deviceId: expected.deviceId,
    deviceName: restored.devices[expected.deviceId]?.name,
    deviceArea: restored.areas[restored.devices[expected.deviceId]?.areaId]?.name,
    analyticsCategory: restored.platform.devicePolicies?.[expected.deviceId]?.analyticsCategory,
    previousStreamId: restored.syncOutboxRecovery?.previousStreamId,
    backupAcknowledgedSequence: restored.syncOutboxRecovery?.backupAcknowledgedSequence,
  };
  if (result.homeId !== expected.homeId || result.areaCount !== expected.areaCount
    || result.deviceName !== expected.deviceName || result.deviceArea !== expected.areaName
    || result.analyticsCategory !== "RADIATOR") {
    fail("recovery_post_restore_validation_failed", "Restored Store failed final Home, Area or Radiator checks; leave the service stopped");
  }
  return result;
}

if (require.main === module) {
  if (process.argv.includes("--help")) {
    process.stdout.write("Guarded Pi Store recovery; use --check for read-only preflight or --restore only after the exact release switch. No custom paths are accepted.\n");
    process.exit(0);
  }
  const action = process.argv[2];
  if (process.argv.length !== 3 || !["--check", "--restore"].includes(action)) {
    process.stderr.write("Usage: node scripts/recover-store.js --check|--restore\n");
    process.exit(64);
  }
  const operation = action === "--check"
    ? Promise.resolve().then(() => {
      if (process.getuid?.() !== 0) fail("recovery_root_required", "Run the guarded Store preflight as root");
      const result = validateIncidentFiles();
      return { preflight: true, sourceSha256: result.prepared.summary ? INCIDENT.backupSha256 : null,
        damagedStoreSha256: INCIDENT.damagedStoreSha256, homeId: result.prepared.summary.homeId,
        areaCount: result.prepared.summary.areaCount, deviceId: result.prepared.summary.deviceId,
        streamId: result.prepared.summary.streamId, acknowledgedSequence: result.prepared.summary.acknowledgedSequence,
        pendingCount: result.prepared.summary.pendingCount };
    })
    : restoreIncidentBackup();
  operation.then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch((error) => {
    process.stderr.write(`STORE_RECOVERY_REFUSED code=${String(error.code || "recovery_failed")} message=${String(error.message || error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { INCIDENT, inspectBackupDocument, recoveryDocument, restoreIncidentBackup, validateIncidentFiles };
