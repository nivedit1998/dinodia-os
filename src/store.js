const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { resolveStateEvidence, exactSource, scalarFor } = require('./observation/stateEvidence');
const measuredTemperature = require('./observation/measuredTemperature');
const logicalDevices = require('./capabilities/logicalDevices');
const areaDeletion = require('./lifecycle/areaDeletion');
const { AsyncLocalStorage } = require("node:async_hooks");
const { isDeepStrictEqual } = require("node:util");
const { resolveCategoryBinding } = require("./analytics/resolveBinding");
const { projectActivity } = require("./analytics/projectActivity");
const { fixedLabelState } = require("./labelCatalog");
const { normalizeCapability, text } = require("./capabilities/schema");
const { buildPresentation, isConfigured, labelId, sourceFingerprint } = require("./capabilities/devicePresentation");
const { DEFAULT_HEATING_DEMAND_CONFIG, DEFAULT_HEATING_DEMAND_RUNTIME } = require("./heatingDemandController");
const { NATIVE_AUTOMATION_STORE_VERSION, LIMITS } = require("./automations/constants");
const { migrateLegacyAutomations } = require("./automations/legacyAdapter");
const { getSurfaces } = require("./capabilities/devicePresentation");
const { observationTiming, serializeDevice } = require("./contracts/dinodiaV1");
const { SYNC_BATCH_MAX_EVENTS, compactOwnerHistoryEvents, ownerHistoryEventCount, compactUnregisteredPropertyDeviceEvents, enqueueSyncEventInState, initialSyncOutbox, nextSyncBatch, normalizeSyncOutbox } = require("./sync/syncOutbox");
const { validateCloudConfiguration, projectCloudDevicePolicies } = require("./sync/cloudConfiguration");
const { activityFor, advanceUsage, capUsageAtLastAlive, endUsageAssignment, endUsageDeviceAvailability, initialUsageState, observeUsage, usageClockTrusted } = require("./sync/usageBuckets");
const dailyAnalytics = require('./sync/dailyAnalytics');
const stateAnalytics = require('./sync/stateAnalytics');
const { assertNoRestorePendingSync, ensureInitializedMarkerSync, hasInitializedMarkerSync, persistStoreJson, writeBytesAtomically } = require("./durableStoreFile");

const STORE_MUTATION_CONTEXT = new AsyncLocalStorage();
const STORE_URGENT_CONTEXT = new AsyncLocalStorage();
const SERIALIZED_STORE_MUTATIONS = Object.freeze([
  "commit", "mutateAtomically", "persist", "fenceAreaDeletion", "progressAreaDeletion", "assignLogicalDevices", "activateLogicalDevicePolicies", "suppressLogicalDevice", "purgePrivateLogicalDevice", "acknowledgeTenantDeviceRemoval", "eraseOwnerHistoryForHomeCleanup", "resolveInFlightOwnerHistory", "upsertDevice", "migrateDeviceIdentity",
  "updateDeviceState", "deleteDevice", "deleteDevicesByProtocol", "saveArea", "ensureAreaByName", "removeArea", "deleteArea",
  "saveLabel", "deleteLabel", "saveZigbee", "clearZigbee", "markZigbeeAdapterRemoved", "saveThread", "clearThread",
  "updateDevice", "completeDeviceSetup", "clearDeviceSetup", "rebuildPresentation", "updateMatterCoverCommandList", "updateEntity", "removeEntity",
  "renameEntity", "saveIdentity", "saveSetup", "saveAuth", "saveSecurity", "prepareSyncBackupRecovery",
  "reconcileRejectedSyncBatchSize", "reconcileRejectedDescriptorSync", "reconcileRejectedCatalogOrder", "queueSyncEvent", "prepareSyncBatch", "prepareUsageClosureRecovery", "prepareSyncRequestLossRecovery",
  "prepareSyncStreamReconciliation", "ensureSyncSnapshot", "advanceSyncUsage", "ensureSyncIncidentEvents",
  "ensureUpdaterStatusEvent", "ensureAutomationOutcomeEvents", "ensureControlCatalogPublications", "acknowledgeSyncBatch", "acknowledgeSyncConfiguration",
  "putObservationPolicyRecord",
  "applySyncConfigurationSnapshot", "markSyncFailure", "savePlatform", "saveHive", "clearHive", "saveAlexa",
  "saveGoogleNest", "clearGoogleNest", "saveHeatingDemandControllerConfig", "saveHeatingDemandControllerRuntime",
  "resetHeatingDemandControllerRuntime", "saveConfigEntry", "deleteConfigEntry", "saveRemoteBinding", "deleteRemoteBinding",
  "factoryReset", "saveCloudflare", "saveAutomation", "deleteAutomation", "mutateNativeAutomation", "addEvent",
  "setActivityRuntime", "appendActivity", "updateActivity", "pruneActivity", "saveActiveIncident", "resolveActiveIncident",
  "queueIncidentEnvelope", "acknowledgeIncidentEnvelopes", "markIncidentUploadError",
]);

function sourceTimestamp(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .every((component, index) => component === Number(match[index + 1])) ? date.toISOString() : null;
}

function currentEntityValue(entity) {
  const value = entity?.state;
  return value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "state") ? value.state : value;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function canonicalHash(value) {
  return crypto.createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function restoreMissingCloudAreas(localAreas, configuration, timestamp) {
  const restored = localAreas && typeof localAreas === "object" && !Array.isArray(localAreas) ? { ...localAreas } : {};
  const seenHubAreaIds = new Set();
  for (const area of Array.isArray(configuration?.areas) ? configuration.areas : []) {
    const id = String(area?.osAreaId || "");
    if (!id || seenHubAreaIds.has(id)) continue;
    seenHubAreaIds.add(id);
    if (Object.hasOwn(restored, id)) continue;
    const name = String(area.overrideName || area.originalName || "").trim();
    if (!name) continue;
    restored[id] = { id, name, icon: "room", updatedAt: String(timestamp || "") || new Date(0).toISOString() };
  }
  return restored;
}

function normalizePendingPropertyDevicePolicies(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = {};
  for (const [osDeviceId, policy] of Object.entries(source).slice(-5000)) {
    if (!/^[A-Za-z0-9:_-]{1,160}$/.test(osDeviceId) || !policy || typeof policy !== "object" || Array.isArray(policy)
      || policy.managementClass !== "PROPERTY_DEVICE" || policy.ownerMembershipId != null
      || !["INSTALLED", "VIEW_ONLY"].includes(String(policy.lifecycle || ""))
      || !/^[0-9a-f-]{36}$/i.test(String(policy.platformDeviceId || ""))
      || !/^[0-9a-f-]{36}$/i.test(String(policy.installationRequestId || ""))
      || !Array.isArray(policy.canonicalAreaIds) || policy.canonicalAreaIds.length < 1 || policy.canonicalAreaIds.length > 64
      || policy.canonicalAreaIds.some((id) => !/^[0-9a-f-]{36}$/i.test(String(id)))
      || !["ready", "no_safe_controls", "unsupported"].includes(String(policy.catalogueStatus || ""))
      || typeof policy.usefulReadings !== "boolean"
      || !Number.isSafeInteger(Number(policy.descriptorRevision)) || Number(policy.descriptorRevision) < 1
      || !/^[a-f0-9]{64}$/i.test(String(policy.descriptorDigest || ""))) continue;
    const analyticsCategory = policy.analyticsCategory === undefined ? 'NONE' : policy.analyticsCategory;
    if (!['NONE', 'LIGHT', 'BOILER', 'RADIATOR'].includes(analyticsCategory)
      || policy.inventoryRevision !== undefined && (!Number.isSafeInteger(policy.inventoryRevision) || policy.inventoryRevision < 1)
      || policy.customerLabel !== undefined && policy.customerLabel !== null
        && (typeof policy.customerLabel !== 'string' || policy.customerLabel.length > 40)) continue;
    if (policy.logicalBinding && (!logicalDevices.validBinding(osDeviceId, policy.logicalBinding)
      || !Array.isArray(policy.osAreaIds) || policy.osAreaIds.length !== 1
      || typeof policy.osAreaIds[0] !== 'string' || policy.osAreaIds[0].length > 160)) continue;
    result[osDeviceId] = {
      managementClass: "PROPERTY_DEVICE", ownerMembershipId: null, lifecycle: String(policy.lifecycle),
      platformDeviceId: String(policy.platformDeviceId), installationRequestId: String(policy.installationRequestId),
      canonicalAreaIds: policy.canonicalAreaIds.map(String), catalogueStatus: String(policy.catalogueStatus), usefulReadings: policy.usefulReadings,
      analyticsCategory,
      ...(policy.inventoryRevision !== undefined ? { inventoryRevision: policy.inventoryRevision } : {}),
      ...(policy.customerLabel !== undefined ? { customerLabel: policy.customerLabel } : {}),
      descriptorRevision: Number(policy.descriptorRevision), descriptorDigest: String(policy.descriptorDigest),
      overrideName: typeof policy.overrideName === "string" ? policy.overrideName.slice(0, 80) : null,
      ...(policy.logicalBinding ? { logicalBinding: clone(policy.logicalBinding), osAreaIds: [...policy.osAreaIds] } : {}),
    };
  }
  return result;
}

function nativeSyncDeviceProjection(device, policy = null) {
  const protocol = String(device?.protocol || "unknown").toLowerCase();
  const presentationRevision = Math.max(1, Number(device?.presentation?.descriptorRevision) || 1);
  const policyRevision = Number(policy?.descriptorRevision);
  const policyDigest = String(policy?.descriptorDigest || "");
  const descriptorIsCanonical = policy?.managementClass === "PROPERTY_DEVICE"
    && Number.isSafeInteger(policyRevision) && policyRevision > 0
    && /^[a-f0-9]{64}$/i.test(policyDigest)
    && presentationRevision === policyRevision;
  return {
    osDeviceId: String(device?.id || "").slice(0, 160),
    name: String(device?.name || device?.id || "Device").slice(0, 160),
    areaId: device?.areaId ? String(device.areaId).slice(0, 160) : null,
    protocol: ["zigbee", "matter", "thread", "hive", "google_nest"].includes(protocol) ? protocol : "unknown",
    deviceType: String(device?.deviceType || device?.metadata?.device_type || device?.protocol || "unknown").slice(0, 120),
    technicalLabel: String(device?.technicalLabel || device?.deviceType || device?.protocol || "device").slice(0, 80),
    descriptorRevision: presentationRevision,
    // The commissioning service records a public, reviewed descriptor digest
    // in Platform. Reusing the internal source-fingerprint digest at the same
    // revision creates a permanent same-revision conflict on the sync stream.
    // A genuinely newer OS descriptor still carries its new source digest.
    descriptorDigest: descriptorIsCanonical ? policyDigest
      : crypto.createHash("sha256").update(String(device?.presentation?.sourceFingerprint || ""), "utf8").digest("hex"),
    available: device?.available !== false,
    ...(device?.batteryReading ? { batteryReading: device.batteryReading } : {}),
    observedAt: device?.lastSeenAt ? String(device.lastSeenAt) : null,
  };
}

function nativeSyncControlCatalogProjection(state, device) {
  const policy = state.platform?.devicePolicies?.[String(device?.id || "")];
  const homeId = String(state.platform?.homeId || "");
  const areaId = String(device?.areaId || "");
  if (policy?.managementClass !== "PROPERTY_DEVICE" || !homeId || !areaId || device?.retired === true
    || ['RETIRED', 'REMOVED', 'REMOVAL_PENDING', 'RECOMMISSION_REQUIRED'].includes(policy.lifecycle)) return null;
  const dto = serializeDevice({
    device,
    homeId,
    homeMembershipId: "native-sync-projection",
    role: "OWNER",
    areaIds: [areaId],
    surfaces: getSurfaces(device),
    revision: Number(device?.presentation?.descriptorRevision || 0),
  });
  if (!dto) return null;
  // serializeDevice is the existing Native V1 public descriptor projection;
  // it strips live values and executable integration bindings.
  return {
    osDeviceId: dto.id,
    catalogRevision: dto.descriptorRevision,
    descriptorDigest: String(nativeSyncDeviceProjection(device, policy).descriptorDigest),
    controls: dto.controls,
  };
}

function nativeControlId(deviceId, endpointId, logicalKey, declared = "") {
  const candidate = String(declared || "");
  if (/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(candidate)
    && !/^(?:internal|ha|hass|homeassistant):/i.test(candidate)) return candidate;
  const digest = crypto.createHash("sha256").update(`${String(deviceId)}\n${String(endpointId)}\n${String(logicalKey)}`, "utf8").digest("hex").slice(0, 40);
  return `ctrl_${digest}`;
}

function enqueueNativeDeviceSync(state, previous, current, options = {}) {
  const id = String(current?.id || previous?.id || "");
  const policy = state.platform?.devicePolicies?.[id];
  // Tenant-owned devices remain local/private. Platform policy may be delivered
  // to the hub so the tenant can control them, but their device identity and
  // activity are never projected back into owner/manager cloud sync.
  if (!id || policy?.managementClass !== "PROPERTY_DEVICE") return;
  const currentProjection = nativeSyncDeviceProjection(current, policy);
  enqueueSyncEventInState(state, "device.upsert", id, currentProjection, options);
  const currentCatalog = nativeSyncControlCatalogProjection(state, current);
  if (!currentCatalog) return;
  const previousCatalog = previous ? nativeSyncControlCatalogProjection(state, previous) : null;
  if (previousCatalog && previousCatalog.catalogRevision === currentCatalog.catalogRevision
    && JSON.stringify(previousCatalog.controls) === JSON.stringify(currentCatalog.controls)) return;
  enqueueSyncEventInState(state, "control.catalog.upsert", id, currentCatalog, { critical: true, ...(options.now !== undefined ? { now: options.now } : {}) });
  if (previousCatalog) {
    const retained = new Set(currentCatalog.controls.map((control) => String(control.controlId)));
    const removedControlIds = previousCatalog.controls.map((control) => String(control.controlId)).filter((controlId) => !retained.has(controlId));
    if (removedControlIds.length) enqueueSyncEventInState(state, "control.catalog.tombstone", id, {
      osDeviceId: id.slice(0, 160), catalogRevision: currentCatalog.catalogRevision,
      descriptorDigest: currentCatalog.descriptorDigest, controlIds: removedControlIds,
    }, { critical: true });
  }
}

function bucketEventProjection(bucket) {
  return {
    osDeviceId: bucket.osDeviceId, osAreaId: bucket.osAreaId, analyticsCategory: bucket.category,
    controlId: bucket.controlId, sourceGeneration: bucket.sourceGeneration, bucketStart: bucket.bucketStart,
    coverageStartAt: bucket.coverageStartAt, coverageEndAt: bucket.coverageEndAt,
    revision: bucket.revision, onSeconds: bucket.onSeconds, offSeconds: bucket.offSeconds,
    unknownSeconds: bucket.unknownSeconds, closedAt: bucket.closedAt, purgeAt: bucket.purgeAt,
    ...(bucket.bindingRevision > 0 ? { bindingRevision: bucket.bindingRevision, analyticsPolicyVersion: bucket.analyticsPolicyVersion || 2, analyticsIntervalId: bucket.analyticsIntervalId } : {}),
  };
}

function queueUsageBucket(state, bucketKey, now) {
  const usage = state.syncUsage = initialUsageState(state.syncUsage);
  const bucket = usage.buckets[bucketKey];
  if (!bucket) return false;
  const accountedSeconds = Number(bucket.onSeconds || 0) + Number(bucket.offSeconds || 0) + Number(bucket.unknownSeconds || 0);
  // Platform correctly rejects a fully covered hour without its closure
  // marker. Leave queuedRevisions untouched so the real boundary transition
  // can enqueue the next revision after closedAt is recorded.
  if (bucket.closedAt == null && accountedSeconds >= 3600) return false;
  usage.queuedRevisions = usage.queuedRevisions || {};
  if (Number(usage.queuedRevisions[bucketKey] || 0) >= bucket.revision) return false;
  const aggregateId = crypto.createHash("sha256").update(bucketKey, "utf8").digest("hex");
  const event = enqueueSyncEventInState(state, "usage.bucket", aggregateId, bucketEventProjection(bucket), { now });
  if (!event) return false;
  usage.queuedRevisions[bucketKey] = bucket.revision;
  return true;
}

// Durable observation-policy records (see src/observation/reconciler.js): bounded, plain data.
const OBSERVATION_POLICY_MAX_RECORDS = 500;
function normalizeObservationPolicy(value) {
  const records = value && typeof value === "object" && value.records && typeof value.records === "object" && !Array.isArray(value.records)
    ? value.records : {};
  const kept = Object.entries(records).filter(([key, record]) => typeof key === "string" && key.length <= 400
    && record && typeof record === "object" && !Array.isArray(record)).slice(-OBSERVATION_POLICY_MAX_RECORDS);
  return { version: 1, records: Object.fromEntries(kept.map(([key, record]) => [key, clone(record)])), lastCommandAt: Number(value?.lastCommandAt || 0) };
}

function readUsageAlive(filePath) {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const ms = Date.parse(String(value?.aliveThroughAt || ""));
    return Number.isSafeInteger(ms) ? ms : null;
  } catch {
    return null;
  }
}

// systemd-timesyncd creates this file once the clock is synchronized after boot. Where timesyncd
// is not in use (development machines), the clock is trusted as before.
function systemClockSynchronized() {
  if (process.platform !== "linux" || !fs.existsSync("/run/systemd/timesync")) return true;
  return fs.existsSync("/run/systemd/timesync/synchronized");
}

function freezeObservationDeadlines(previous, next) {
  const priorEntities = Object.values(previous?.entities || {});
  for (const entity of Object.values(next.entities || {})) {
    const observed = sourceTimestamp(entity.sourceObservedAt);
    if (!observed) { entity.sourceValidUntil = null; continue; }
    const prior = priorEntities.find(item => item.id === entity.id
      || item.capability?.controlId && item.capability.controlId === entity.capability?.controlId);
    const declared = observationTiming(next, entity, entity.capability || {}).maxStateValiditySeconds;
    const lifetime = Number.isSafeInteger(entity.sourceLifetimeSeconds) && entity.sourceLifetimeSeconds > 0 ? Math.min(declared, entity.sourceLifetimeSeconds) : declared;
    const computed = Date.parse(observed) + lifetime * 1000;
    const saved = prior?.sourceObservedAt === observed ? Date.parse(String(prior.sourceValidUntil || "")) : NaN;
    // A later policy may shorten current presentation but never extend an existing
    // sample. The next genuine observation takes the newly configured lifetime.
    const deadline = Number.isFinite(saved) ? Math.min(saved, computed) : computed;
    entity.sourceValidUntil = Number.isFinite(deadline) ? new Date(deadline).toISOString() : null;
    if (entity.lastReported?.observedAt === observed && Number.isFinite(deadline)) {
      const retainedDeadline = Date.parse(String(entity.lastReported.validUntil || ''));
      entity.lastReported.validUntil = new Date(Number.isFinite(retainedDeadline) ? Math.min(retainedDeadline, deadline) : deadline).toISOString();
    }
  }
}

function observationDeadline(entity, observedMs, maximumSeconds) {
  const saved = Date.parse(String(entity?.sourceValidUntil || ""));
  const computed = observedMs + maximumSeconds * 1000;
  return Number.isFinite(saved) ? Math.min(saved, computed) : computed;
}

function recordDeviceSyncObservations(state, device, nowMs, options = {}) {
  const deviceId = String(device?.id || "");
  const policy = state.platform?.devicePolicies?.[deviceId];
  // The installation generation belongs to the signed identity broker, not
  // the Store's local serial/instance identity record. It is supplied by the
  // runtime caller only after that broker has verified the current identity.
  const generation = Number(options.sourceGeneration);
  if (!Object.hasOwn(stateAnalytics.POLICIES,String(policy?.analyticsCategory))) stateAnalytics.suspend(state.syncUsage || {},deviceId);
  if (Object.hasOwn(stateAnalytics.POLICIES, String(policy?.analyticsCategory))) {
    const usage = state.syncUsage = initialUsageState(state.syncUsage);
    const daily = dailyAnalytics.initialize(usage, state.platform?.cloudConfiguration?.analyticsHistory, nowMs);
    stateAnalytics.initialize(usage, daily);
    const interval = policy.analyticsInterval;
    const permitted = policy.managementClass === 'PROPERTY_DEVICE' && !policy.ownerMembershipId
      && ['INSTALLED','VIEW_ONLY'].includes(policy.lifecycle) && policy.osAreaIds?.includes(String(device.areaId))
      && interval?.writerEnabled === true && interval.analyticsPolicyVersion === 4 && interval.sourceGeneration === generation;
    if (!permitted) {stateAnalytics.suspend(usage,deviceId);return false;}
    if (device.available === false) {stateAnalytics.end(usage, deviceId, nowMs);return false;}
    const catalog = nativeSyncControlCatalogProjection(state, device);
    const entities = Object.values(device.entities || {});
    const controls = (catalog?.controls || []).map(control => {
      const entity = entities.find(e => String(e.capability?.controlId || e.controlId || e.id || e.sourceId || '') === control.controlId);
      return {...control, endpointId:entity?.endpointId ?? entity?.binding?.endpoint,
        observationMeaning:entity?.capability?.observationMeaning};
    });
    const binding = resolveCategoryBinding({signedPolicy:policy,controls});
    const control = binding.status === 'resolved' ? controls.find(c => c.controlId === binding.primaryControlId) : null;
    if (!control) {stateAnalytics.end(usage, deviceId, nowMs);return false;}
    const entity = entities.find(e => String(e.capability?.controlId || e.controlId || e.id || e.sourceId || '') === control.controlId);
    const admitted = entity?.admittedEvidence;
    let evidence = entity && admitted?.quality === 'fresh' && admitted.observedAt === entity.sourceObservedAt
      && admitted.sourceGeneration === generation && admitted.controlId === control.controlId
      && admitted.sourceKey === exactSource(device,entity,control,generation).sourceKey
      ? admitted : entity ? resolveStateEvidence({device,control,entity,records:state.observationPolicy?.records || {},
        sourceGeneration:generation,authorityValid:true,clockTrusted:true,now:nowMs}) : null;
    if (Number.isSafeInteger(options.ignoreThroughMs) && Date.parse(evidence?.observedAt) <= options.ignoreThroughMs) evidence = null;
    return stateAnalytics.observe(usage,{osDeviceId:deviceId,osAreaId:String(device.areaId),analyticsCategory:policy.analyticsCategory,
      controlId:control.controlId,sourceGeneration:generation,bindingRevision:interval.revision,analyticsIntervalId:interval.id,
      analyticsPolicyVersion:4,assignmentEpochAt:dailyAnalytics.assignmentStart(usage,device,policy),validFrom:interval.validFrom,evidence},nowMs);
  }
  if (!policy || policy.managementClass !== "PROPERTY_DEVICE" || policy.lifecycle === "RETIRED"
    || policy.lifecycle === "REMOVED" || policy.lifecycle === "REMOVAL_PENDING"
    || !["LIGHT", "BOILER", "RADIATOR"].includes(policy.analyticsCategory)
    || !Number.isSafeInteger(generation) || generation < 1) return false;
  const catalog = nativeSyncControlCatalogProjection(state, device);
  if (!catalog) return false;
  let durableSyncMutation = false;
  const entities = Object.values(device.entities || {});
  const usage = state.syncUsage = initialUsageState(state.syncUsage);
  dailyAnalytics.initialize(usage, state.platform?.cloudConfiguration?.analyticsHistory, nowMs);
  durableSyncMutation = dailyAnalytics.reconcileAssignment(usage, device, policy);
  const assignmentEpochAt = dailyAnalytics.assignmentStart(usage, device, policy);
  if (device.available === false) {
    dailyAnalytics.endDevice(usage, deviceId, nowMs);
    const ended = endUsageDeviceAvailability(usage, deviceId, nowMs);
    state.syncUsage = ended.state;
    for (const key of ended.changedBuckets) queueUsageBucket(state, key, nowMs);
    return ended.changed;
  }
  const usageControls = catalog.controls.filter((control) => control.observable
    && Number.isSafeInteger(control.maxStateValiditySeconds) && control.maxStateValiditySeconds > 0
    && (policy.analyticsCategory === "LIGHT" && ["power", "brightness"].includes(String(control.semanticRole || "") )
      || policy.analyticsCategory === "RADIATOR" && control.semanticRole === "active_heat_demand"
      || policy.analyticsCategory === "BOILER" && control.semanticRole === "active_heat_production"));
  const entityFor = (item) => entities.find((entity) => String(entity.capability?.controlId || entity.controlId || entity.id || entity.sourceId || "") === item.controlId);
  const binding = resolveCategoryBinding({ signedPolicy: policy, controls: usageControls.map(control => {
    const entity = entityFor(control);
    const endpointId = entity?.endpointId ?? entity?.binding?.endpoint;
    return { ...control, endpointId, brightnessMeaning: entity?.capability?.brightnessMeaning,
      physicalSourceKey: entity?.binding?.property ? `${endpointId}|${entity.binding.property}|${control.semanticRole}` : null };
  }) });
  const interval = policy.analyticsInterval;
  const versionTwo = interval?.writerEnabled === true;
  const evidencePolicy = versionTwo && interval.analyticsPolicyVersion === 3;
  if (!versionTwo && Object.values(usage.sources).some(source => source.osDeviceId === deviceId && source.bindingRevision > 0)) return false;
  const selectedUsageControls = binding.status === "resolved"
    ? usageControls.filter(control => control.controlId === binding.primaryControlId) : [];
  for (const control of selectedUsageControls) {
    const role = String(control.semanticRole || "");
    const entity = entityFor(control);
    // Only adapter/source observation times establish telemetry freshness.
    // Entity update/snapshot read time is not evidence that the physical value
    // was observed now and must never renew analytics validity.
    const observedAt = sourceTimestamp(entity?.sourceObservedAt || "");
    if (!entity || !observedAt) continue;
    const observedMs = Date.parse(observedAt);
    if (assignmentEpochAt && Date.parse(assignmentEpochAt) > Date.parse(usage.dailyAnalytics.config.writerFrom)
      && observedMs < Date.parse(assignmentEpochAt)) continue;
    if (versionTwo && (interval.sourceGeneration !== generation || observedMs < Math.max(Date.parse(interval.validFrom), Date.parse(policy.analyticsStartAt || interval.validFrom)))) continue;
    if (observedMs > nowMs || !evidencePolicy && nowMs - observedMs > 30 * 60 * 1000) continue;
    const admission = entity.admittedEvidence;
    const evidence = evidencePolicy && admission?.quality === 'fresh' && admission.observedAt === observedAt
      && admission.sourceGeneration === generation && admission.controlId === control.controlId
      && admission.sourceKey === exactSource(device, entity, control, generation).sourceKey
      ? admission : evidencePolicy ? resolveStateEvidence({ device, control, entity,
      records: state.observationPolicy?.records || {}, sourceGeneration: generation,
      authorityValid: true, clockTrusted: true, now: nowMs }) : null;
    const validUntil = evidencePolicy ? evidence.validUntil || new Date(observedMs + 1).toISOString()
      : new Date(observationDeadline(entity, observedMs, control.maxStateValiditySeconds)).toISOString();
    const scalar = evidencePolicy && evidence?.quality === 'fresh' ? evidence.value : currentEntityValue(entity);
    const normalized = activityFor({ category: policy.analyticsCategory, role, value: scalar });
    const value = role === "brightness" ? scalar : normalized === "on" ? true : normalized === "off" ? false : null;
    // Generation admission above is supplied only while the caller's history clock is trusted.
    const activity = projectActivity({ binding, sample: { controlId: control.controlId, value, observedAt, validUntil, quality: evidencePolicy ? evidence.quality : "fresh" },
      nowMs: evidencePolicy && evidence?.quality === 'fresh' ? observedMs : nowMs,
      authorityValid: true, clockTrusted: true, deviceAvailable: device.available });
    // Expiry advances through existing accounting; never rewrite an old timestamp as Unknown.
    if (!evidencePolicy && Date.parse(validUntil) <= nowMs) continue;
    if (!observedAt || !validUntil || !activity) continue;
    if (Number.isSafeInteger(options.ignoreThroughMs) && Date.parse(observedAt) <= options.ignoreThroughMs) continue;
    const prior = usage.sources[[deviceId, policy.analyticsCategory, String(control.controlId), generation, ...(versionTwo ? [interval.revision] : [])].join("|")];
    // Registry/descriptor refreshes replay existing values. Their deadline was fixed
    // when observed (and may have been capped at shutdown); a new descriptor is not
    // new physical evidence. This also accepts legacy capped sources without
    // observationValidUntil, without extending their coverage or rewriting buckets.
    if (prior && prior.assignmentEndedAt == null && prior.osAreaId === String(device.areaId || "")
      && prior.lastObservedAt === observedAt && prior.activity === activity) continue;
    const result = observeUsage(usage, {
      osDeviceId: deviceId,
      osAreaId: String(device.areaId || ""),
      category: policy.analyticsCategory,
      controlId: String(control.controlId),
      sourceGeneration: generation,
      ...(versionTwo ? { bindingRevision: interval.revision, analyticsIntervalId: interval.id, analyticsPolicyVersion: evidencePolicy ? 3 : 2 } : {}),
      ...(assignmentEpochAt ? { assignmentEpochAt } : {}),
      activity,
      observedAt,
      validUntil,
      nowMs,
    });
    state.syncUsage = result.state;
    if (result.changed) durableSyncMutation = true;
    for (const key of result.changedBuckets) queueUsageBucket(state, key, nowMs);
  }

  // A temperature sample is accepted only from an explicitly observable
  // ambient-temperature descriptor and its source timestamp. Read time and
  // target temperature are never substituted for the sensor observation.
  if (policy.analyticsCategory === "RADIATOR") {
    for (const control of catalog.controls) {
      if (control.semanticRole !== "ambient_temperature" || !control.observable || !Number.isSafeInteger(control.maxStateValiditySeconds)) continue;
      const entity = entities.find((item) => String(item.capability?.controlId || item.controlId || item.id || item.sourceId || "") === control.controlId);
      const observedAt = sourceTimestamp(entity?.sourceObservedAt || "");
      const value = currentEntityValue(entity);
      if (!observedAt || typeof value !== "number" || !Number.isFinite(value) || value < -50 || value > 80) continue;
      const observedMs = Date.parse(observedAt);
      const admission = entity.admittedEvidence;
      const checked = evidencePolicy && admission?.policyRevision === 3 && admission.sourceGeneration === generation
        && admission.observedAt === observedAt && admission.controlId === control.controlId
        && admission.sourceKey === exactSource(device, entity, control, generation).sourceKey
        && admission.quality === 'fresh' && Number.isFinite(Date.parse(admission.validUntil));
      // Current freshness expires at the admitted deadline, but a delayed signed sync may
      // still carry legitimate historical evidence for the bounded retention
      // period. Do not replace source time with queue/delivery time.
      if (observedMs > nowMs || nowMs - observedMs > 366 * 24 * 60 * 60 * 1000) continue;
      if (Number.isSafeInteger(options.ignoreThroughMs) && observedMs <= options.ignoreThroughMs) continue;
      // Passive cadence history for this exact sensor, kept only for readings that passed the checks above.
      // Only a genuinely new source timestamp adds a gap.
      let measuredMs = null;
      if (evidencePolicy) {
        const cadenceKey = [deviceId, control.controlId, generation].join("|");
        const liveUsage = state.syncUsage;
        const history = measuredTemperature.recordObservation(liveUsage.temperatureCadence?.[cadenceKey], observedMs, control.maxStateValiditySeconds);
        liveUsage.temperatureCadence = measuredTemperature.pruneSources({ ...(liveUsage.temperatureCadence || {}), [cadenceKey]: history });
        // Without any reporting proof the reading counts for a bounded, measured time. Offline, untrusted-clock,
        // replayed, unsupported, tenant/owner-managed and proof-invalidated evidence keep their zero validity.
        const source = exactSource(device, entity, control, generation);
        const proofExists = Object.values(state.observationPolicy?.records || {}).some(record => record
          && record.deviceId === (device.physicalDeviceId || device.id) && record.controlId === control.controlId
          && String(record.endpoint) === String(source.endpoint) && record.property === source.property
          && record.cluster === source.cluster && record.attribute === source.attribute);
        const tenantManaged = String(device.managementClass || "").toUpperCase() === "TENANT_DEVICE" || device.ownerMembershipId
          || device.tenantOwnerMembershipId || policy.ownerMembershipId;
        if (!checked && !proofExists && !tenantManaged && admission?.quality === 'unknown' && admission.status === 'no_verified_guarantee'
          && admission.observedAt === observedAt && admission.sourceGeneration === generation
          && admission.controlId === control.controlId && admission.sourceKey === source.sourceKey && device.available !== false) {
          const seconds = measuredTemperature.measuredValiditySeconds(control, history);
          if (seconds) measuredMs = observedMs + seconds * 1000;
        }
      }
      const validUntil = evidencePolicy ? checked ? Date.parse(admission.validUntil) : measuredMs ?? observedMs
        : observedMs + Math.min(30 * 60 * 1000, control.maxStateValiditySeconds * 1000);
      const sourceEventKey = crypto.createHash("sha256").update([deviceId, control.controlId, generation, observedAt].join("\n"), "utf8").digest("hex");
      if (!versionTwo || observedMs >= Math.max(Date.parse(interval.validFrom), Date.parse(policy.analyticsStartAt || interval.validFrom)))
        dailyAnalytics.observeTemperature(usage, { osDeviceId: deviceId, osAreaId: String(device.areaId || ''),
        category: 'RADIATOR', controlId: String(control.controlId), sourceGeneration: generation,
        bindingRevision: interval?.revision || 0, analyticsIntervalId: interval?.id || null,
        analyticsPolicyVersion: evidencePolicy ? 3 : 2, observedAt,
        assignmentEpochAt,
        validUntil: new Date(validUntil).toISOString(), value: Math.round(value * 100) / 100 }, nowMs);
      usage.temperatureQueuedKeys = usage.temperatureQueuedKeys || [];
      if (usage.temperatureQueuedKeys.includes(sourceEventKey)) continue;
      const sample = enqueueSyncEventInState(state, "temperature.sample", sourceEventKey, {
        osDeviceId: deviceId, osAreaId: String(device.areaId || ""), controlId: String(control.controlId),
        sourceGeneration: generation, sourceEventKey, temperature: Math.round(value * 100) / 100,
        sourceObservedAt: observedAt, validUntil: new Date(validUntil).toISOString(), quality: evidencePolicy && !checked && measuredMs === null ? "unknown" : "fresh",
        ...(evidencePolicy ? { analyticsPolicyVersion: 3 } : {}),
      }, { now: nowMs });
      if (sample) {
        usage.temperatureQueuedKeys = [...usage.temperatureQueuedKeys, sourceEventKey].slice(-1024);
        durableSyncMutation = true;
      }
    }
  }
  return durableSyncMutation;
}

function nativeIncidentSyncProjection(envelope = {}, state = null) {
  const incidentId = String(envelope.incidentId || "");
  const revision = Number(envelope.revision || 1);
  if (!incidentId || !Number.isSafeInteger(revision) || revision < 1) return null;
  const sourceDeviceId = String(envelope.device?.id || envelope.osDeviceId || envelope.deviceId || "").trim();
  if (sourceDeviceId) {
    const policy = state?.platform?.devicePolicies?.[sourceDeviceId];
    if (policy?.managementClass !== "PROPERTY_DEVICE" || policy.ownerMembershipId != null
      || !["INSTALLED", "VIEW_ONLY"].includes(String(policy.lifecycle || ""))) return null;
  }
  const incidentKey = crypto.createHash("sha256").update(incidentId, "utf8").digest("hex");
  const occurredAt = new Date(envelope.occurredAt || Date.now());
  const firstObservedAt = new Date(envelope.firstObservedAt || occurredAt);
  const lastObservedAt = new Date(envelope.lastObservedAt || occurredAt);
  const resolved = String(envelope.state || "open").toLowerCase() === "resolved";
  const resolvedAt = resolved && envelope.resolvedAt ? new Date(envelope.resolvedAt) : null;
  if (![occurredAt, firstObservedAt, lastObservedAt, ...(resolvedAt ? [resolvedAt] : [])].every((date) => Number.isFinite(date.getTime()))) return null;
  return {
    incidentKey,
    revision,
    kind: String(envelope.kind || "device_offline").toLowerCase().replace(/[^a-z0-9_:-]/g, "_").slice(0, 80),
    state: resolved ? "resolved" : "open",
    severity: "critical",
    occurredAt: occurredAt.toISOString(),
    firstObservedAt: firstObservedAt.toISOString(),
    lastObservedAt: lastObservedAt.toISOString(),
    resolvedAt: resolvedAt?.toISOString() || null,
    osDeviceId: sourceDeviceId ? sourceDeviceId.slice(0, 160) : null,
  };
}

const ACTIVITY_MAX_RECORDS = 2000;
// Telemetry-only device reports coalesce into one whole-Store write per window.
const DEFERRED_PERSIST_MS = 10000;
const ACTIVITY_RETENTION_MONTHS = 4;
const CANONICAL_PLATFORM_ORIGIN = "https://dinodia-platform-v2.vercel.app";

function activityRetentionCutoff(now = new Date()) {
  const current = now instanceof Date ? new Date(now) : new Date(now);
  if (!Number.isFinite(current.getTime())) return activityRetentionCutoff(new Date());
  const day = current.getUTCDate();
  // Move from the first day of the month so dates such as 31 August do not
  // overflow into the wrong target month when subtracting four months.
  current.setUTCDate(1);
  current.setUTCMonth(current.getUTCMonth() - ACTIVITY_RETENTION_MONTHS);
  const lastDay = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 0)).getUTCDate();
  current.setUTCDate(Math.min(day, lastDay));
  return current;
}

function isRetainedActivityRecord(record, now = new Date()) {
  const timestamp = Date.parse(record?.occurredAt || "");
  return Number.isFinite(timestamp) && timestamp >= activityRetentionCutoff(now).getTime();
}

function initialActivityState() {
  return {
    nextSequence: 1,
    records: [],
    activeIncidents: {},
    retentionMonths: ACTIVITY_RETENTION_MONTHS,
    maxRecords: ACTIVITY_MAX_RECORDS,
    legacyEventsMigrated: false,
    lastShutdownClean: true,
    lastStartedAt: null,
    lastStoppedAt: null,
  };
}

function normalizeActivityState(value) {
  const base = initialActivityState();
  const input = value && typeof value === "object" ? value : {};
  const records = Array.isArray(input.records)
    ? input.records.filter((record) => record && typeof record === "object").map((record) => ({
      ...clone(record),
      schemaVersion: 1,
      id: String(record.id || crypto.randomUUID()),
      sequence: Math.max(0, Number(record.sequence) || 0),
    })).slice(0, ACTIVITY_MAX_RECORDS)
    : [];
  const maxSequence = records.reduce((max, record) => Math.max(max, record.sequence), 0);
  const activeIncidents = input.activeIncidents && typeof input.activeIncidents === "object" ? clone(input.activeIncidents) : {};
  return {
    ...base,
    nextSequence: Math.max(Number(input.nextSequence) || 1, maxSequence + 1),
    records,
    activeIncidents,
    retentionMonths: ACTIVITY_RETENTION_MONTHS,
    maxRecords: Math.max(100, Math.min(ACTIVITY_MAX_RECORDS, Number(input.maxRecords) || ACTIVITY_MAX_RECORDS)),
    legacyEventsMigrated: input.legacyEventsMigrated === true,
    lastShutdownClean: input.lastShutdownClean !== false,
    lastStartedAt: input.lastStartedAt || null,
    lastStoppedAt: input.lastStoppedAt || null,
  };
}

function migrateLegacyActivityEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.slice(0, 200).reverse().map((event, index) => {
    const type = String(event?.type || "legacy_event");
    const deviceId = String(event?.deviceId || "").trim();
    const areaId = String(event?.areaId || "").trim();
    const occurredAt = String(event?.timestamp || new Date().toISOString());
    return {
      schemaVersion: 1,
      id: `legacy:${String(event?.id || index)}`,
      sequence: index + 1,
      occurredAt,
      updatedAt: occurredAt,
      type,
      category: "system",
      severity: "system",
      statusLabel: "system",
      summary: humanize(type),
      detail: deviceId ? `Legacy event for ${deviceId}.` : "Imported from the legacy hub event history.",
      source: "legacy_events",
      actor: "system",
      device: deviceId ? { id: deviceId, name: String(event?.deviceName || deviceId), protocol: String(event?.protocol || "unknown") } : null,
      deviceId: deviceId || null,
      area: areaId ? { id: areaId, name: String(event?.areaName || areaId) } : null,
      change: null,
      occurrences: 1,
      dedupeKey: `legacy:${String(event?.id || index)}`,
      reportable: false,
      incident: null,
    };
  });
}

function normalizeIncidentOutbox(value) {
  const input = value && typeof value === "object" ? value : {};
  const pending = Array.isArray(input.pending)
    ? input.pending.filter((entry) => entry && typeof entry === "object" && entry.envelope && typeof entry.envelope === "object").map((entry) => ({
      ...clone(entry),
      id: String(entry.id || entry.envelope.id || crypto.randomUUID()),
      attempts: Math.max(0, Number(entry.attempts) || 0),
      createdAt: String(entry.createdAt || new Date().toISOString()),
    })).slice(0, 10_000)
    : [];
  return {
    pending,
    acknowledged: input.acknowledged && typeof input.acknowledged === "object" ? clone(input.acknowledged) : {},
    lastUploadAt: input.lastUploadAt || null,
    lastError: input.lastError || null,
  };
}

function normalizeElectricUsageState(value) {
  const input = value && typeof value === "object" ? value : {};
  const normalizeEntry = (entry, entityId = "") => {
    if (!entry || typeof entry !== "object") return null;
    return {
      ...clone(entry),
      entityId: String(entry.entityId || entityId),
      onSeconds: Math.max(0, Math.floor(Number(entry.onSeconds) || 0)),
      offSeconds: Math.max(0, Math.floor(Number(entry.offSeconds) || 0)),
      unknownSeconds: Math.max(0, Math.floor(Number(entry.unknownSeconds) || 0)),
      trackingEpoch: String(entry.trackingEpoch || crypto.randomUUID()),
      assignmentEpoch: String(entry.assignmentEpoch || crypto.randomUUID()),
      dirty: entry.dirty !== false,
    };
  };
  return {
    schemaVersion: 1,
    entities: Object.fromEntries(Object.entries(input.entities && typeof input.entities === "object" ? input.entities : {}).map(([id, entry]) => [id, normalizeEntry(entry, id)]).filter(([, entry]) => entry)),
    pending: Array.isArray(input.pending) ? input.pending.map((entry) => normalizeEntry(entry)).filter(Boolean).slice(0, 200) : [],
    lastResetAt: input.lastResetAt || null,
    ...(input.resetAckPendingAt ? { resetAckPendingAt: String(input.resetAckPendingAt) } : {}),
  };
}

function initialState() {
  return {
    version: NATIVE_AUTOMATION_STORE_VERSION,
    updatedAt: new Date().toISOString(),
    identity: { serial: "", instanceId: "", hostname: "dinodia" },
    setup: { state: "UNINITIALIZED", completed: [], updatedAt: null, pairing: null },
    auth: { haTokenHash: "", dashboardTokenHash: "", issuedAt: null, displayedAt: null, policyRevision: 0 },
    security: { offlineAuthorisations: {}, usedLanNonces: {}, usedStepUpProofs: {}, revokedOperatorJtis: {} },
    areas: {},
    labels: fixedLabelState(),
    devices: {},
    aliases: {},
    states: {},
    configEntries: {},
    automations: {},
    automationTriggers: {},
    automationActions: {},
    automationOccurrences: {},
    automationExecutions: [],
    automationIdempotency: {},
    automationRuntime: { schedulerRunning: false, lastTickAt: null, lastError: null, recoveredAt: null },
    legacyAutomations: {},
    nativeAutomationMigration: { fromVersion: NATIVE_AUTOMATION_STORE_VERSION, native: 0, legacy: 0, rejected: 0, completedAt: null },
    remoteBindings: {},
    platform: {
      apiUrl: "",
      paired: false,
      agentSeenVersion: 0,
      publishedVersion: 0,
      acceptedTokenHashes: [],
      areaBindings: [],
      homeId: null,
      cloudRevision: 0,
      cloudConfigurationChecksum: null,
      cloudConfiguration: null,
      devicePolicies: {},
      pendingPropertyDevicePolicies: {},
      pendingTenantDeviceRemovals: [],
      updaterStatus: null,
      updaterStatusRevision: 0,
      operatorCredentialStates: [],
      syncIntervalMinutes: 2,
      lastPairAt: null,
      lastSyncAt: null,
      lastError: null,
      operatorCredentialVersion: 0,
      operatorCredentialReceivedAt: null,
    },
    heatingUsage: { intervals: [], totals: {}, lastResetAt: null },
    electricUsage: { schemaVersion: 1, entities: {}, pending: [], lastResetAt: null },
    heatingDemandController: normalizeHeatingDemandControllerState(),
    events: [],
    activity: initialActivityState(),
    incidentOutbox: normalizeIncidentOutbox(),
    syncOutbox: initialSyncOutbox(),
    syncOutboxRecovery: null,
    syncUsage: initialUsageState(),
    observationPolicy: { version: 1, records: {} },
    cloudflare: { mode: "disabled", hostname: "", token: "", origin: "http://127.0.0.1:8123" },
    zigbee: { adapterPath: "", adapterName: "", adapterType: "", recommended: false, discoveryPrefix: "dinodia-ha", removedAdapterPaths: [] },
    thread: { configured: false, rcpDevice: "", rcpName: "", baudRate: 460800, infraIf: "eth0", threadIf: "wpan0", updatedAt: null },
    integrations: {
      zigbee: { discoveryPrefix: "dinodia-ha", converterVersion: "", image: "", lastSeenAt: null },
      matter: { modelVersion: "", image: "", lastSeenAt: null },
      thread: { configured: false, borderRouter: "external", lastSeenAt: null },
      hive: {
        enabled: true,
        configured: false,
        status: "disconnected",
        accountFingerprint: "",
        maskedUsername: "",
        adapterVersion: "1.0.9",
        connectedAt: null,
        lastAttemptAt: null,
        lastSuccessfulPollAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
        reauthRequired: false,
        consecutiveFailures: 0,
        ignoredDeviceIds: [],
        ignoredDeviceSummaries: [],
        heatingDeviceCount: 0,
        hotWaterDeviceCount: 0,
        unsupportedProductCount: 0,
      },
      googleNest: {
        enabled: true,
        configured: false,
        status: "disabled",
        releaseChannel: "sandbox_beta",
        accountFingerprint: "",
        connectedAt: null,
        lastAuthorizationAttemptAt: null,
        lastSuccessfulPollAt: null,
        nextPollAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
        reauthRequired: false,
        consecutiveFailures: 0,
        thermostatDeviceCount: 0,
        unsupportedDeviceCount: 0,
        ignoredDeviceIds: [],
        ignoredDeviceSummaries: [],
      },
      alexa: {
        enabled: true,
        linked: false,
        status: "disconnected",
        endpointCount: 0,
        catalogRevision: null,
        lastSuccessfulSyncAt: null,
        lastStatusCheckAt: null,
        errorCode: null,
        lastErrorAt: null,
        directiveReceipts: [],
      },
    },
    pairingSessions: {},
  };
}

function normalizeState(value) {
  const base = initialState();
  if (!value || typeof value !== "object") return base;
  const sourceVersion = Number(value.version || 0);
  const rawDevices = value.devices && typeof value.devices === "object" ? Object.fromEntries(Object.entries(value.devices).map(([id, device]) => [id, migrateLegacySetup({
    ...(device && typeof device === "object" ? device : {}),
    id: String((device && device.id) || id),
    capabilitySchemaVersion: 1,
    protocolIdentity: device && device.protocolIdentity && typeof device.protocolIdentity === "object" ? device.protocolIdentity : inferProtocolIdentity(device, id),
    definition: device && device.definition && typeof device.definition === "object" ? device.definition : { source: device?.protocol === "zigbee" ? "legacy-zigbee" : "legacy" },
    areaId: device && device.areaId ? String(device.areaId) : null,
    setup: {
      status: String(device?.setup?.status || "needs_setup"),
      assignmentMode: String(device?.setup?.assignmentMode || "device_inherited_v1"),
      completedAt: device?.setup?.completedAt || null,
      updatedAt: device?.setup?.updatedAt || null,
      reason: device?.setup?.reason || "area_and_label_required",
    },
    entities: device && device.entities && typeof device.entities === "object" ? device.entities : {},
  }, value.areas && typeof value.areas === "object" ? value.areas : {}, Number(value.version || 0))])) : {};
  const devices = Object.fromEntries(Object.entries(rawDevices).map(([id, device]) => {
    const presentation = device.presentation && typeof device.presentation === "object" ? device.presentation : null;
    const revision = Number(presentation?.descriptorRevision);
    const hasCurrentRevision = Number.isSafeInteger(revision) && revision >= 1 && presentation?.sourceFingerprint === sourceFingerprint(device);
    return [id, {
      ...device,
      // Backfill a trustworthy monotonic catalog revision for older hub data
      // and reconcile any cached surface whose source entities changed while
      // the OS was stopped. The source fingerprint is computed from current
      // stored authority, never from a client-supplied revision.
      presentation: hasCurrentRevision ? presentation : buildPresentation({ ...device, presentation },
        sourceTimestamp(device.updatedAt) || sourceTimestamp(value.updatedAt) || null),
    }];
  }));
  const aliases = value.aliases && typeof value.aliases === "object" ? { ...value.aliases } : {};
  for (const [id, device] of Object.entries(devices)) {
    for (const legacy of Array.isArray(device.legacyIds) ? device.legacyIds : []) aliases[String(legacy)] = String(id);
    if (device.metadata?.friendly_name && String(id) !== String(device.metadata.friendly_name)) aliases[String(device.metadata.friendly_name)] = String(id);
  }
  const activity = normalizeActivityState(value.activity);
  if (Array.isArray(value.events) && value.events.length && activity.records.length === 0 && activity.legacyEventsMigrated !== true) {
    activity.records = migrateLegacyActivityEvents(value.events);
    activity.nextSequence = activity.records.length + 1;
    activity.legacyEventsMigrated = true;
  }
  const localHomeId = String(value.identity?.instanceId || value.identity?.serial || "local-home");
  const oldAutomationMap = sourceVersion >= NATIVE_AUTOMATION_STORE_VERSION
    ? (value.legacyAutomations && typeof value.legacyAutomations === "object" ? value.legacyAutomations : {})
    : (value.automations && typeof value.automations === "object" ? value.automations : {});
  const migration = sourceVersion >= NATIVE_AUTOMATION_STORE_VERSION
    ? { automations: value.automations && typeof value.automations === "object" ? value.automations : {}, automationTriggers: value.automationTriggers && typeof value.automationTriggers === "object" ? value.automationTriggers : {}, automationActions: value.automationActions && typeof value.automationActions === "object" ? value.automationActions : {}, legacyAutomations: oldAutomationMap, report: value.nativeAutomationMigration || { fromVersion: sourceVersion, native: 0, legacy: Object.keys(oldAutomationMap).length, rejected: 0, completedAt: null } }
    : migrateLegacyAutomations(oldAutomationMap, localHomeId);
  const persistedPlatform = value.platform && typeof value.platform === "object" ? value.platform : {};
  const persistedCloudConfigurationValid = validateCloudConfiguration(persistedPlatform.cloudConfiguration, persistedPlatform);
  const persistedCloudDevicePolicies = persistedCloudConfigurationValid
    ? projectCloudDevicePolicies(persistedPlatform.cloudConfiguration) : {};
  const pendingPropertyDevicePolicies = normalizePendingPropertyDevicePolicies(persistedPlatform.pendingPropertyDevicePolicies);
  for (const osDeviceId of Object.keys(persistedCloudDevicePolicies)) delete pendingPropertyDevicePolicies[osDeviceId];
  const persistedApiUrl = String(persistedPlatform.apiUrl || "").replace(/\/$/, "");
  const productionPlatformUrl = String(process.env.NODE_ENV || "development") === "production"
    ? (persistedApiUrl === CANONICAL_PLATFORM_ORIGIN ? persistedApiUrl : "")
    : persistedApiUrl;
  return {
    ...base,
    ...value,
    version: NATIVE_AUTOMATION_STORE_VERSION,
    identity: { ...base.identity, ...(value.identity && typeof value.identity === "object" ? value.identity : {}) },
    setup: { ...base.setup, ...(value.setup && typeof value.setup === "object" ? value.setup : {}) },
    auth: { ...base.auth, ...(value.auth && typeof value.auth === "object" ? value.auth : {}) },
    security: {
      ...base.security,
      ...(value.security && typeof value.security === "object" ? value.security : {}),
      offlineAuthorisations: value.security?.offlineAuthorisations && typeof value.security.offlineAuthorisations === "object" ? value.security.offlineAuthorisations : {},
      usedLanNonces: value.security?.usedLanNonces && typeof value.security.usedLanNonces === "object" ? value.security.usedLanNonces : {},
      usedStepUpProofs: value.security?.usedStepUpProofs && typeof value.security.usedStepUpProofs === "object" ? value.security.usedStepUpProofs : {},
      revokedOperatorJtis: value.security?.revokedOperatorJtis && typeof value.security.revokedOperatorJtis === "object" ? value.security.revokedOperatorJtis : {},
    },
    // A valid, checksummed Platform snapshot is a recovery source for missing
    // local Areas. Restore only absent IDs; never overwrite a local edit or
    // delete local-only Areas. This also lets the LAN dashboard recover while
    // the remote tunnel is unavailable.
    areas: restoreMissingCloudAreas(value.areas, persistedCloudConfigurationValid ? persistedPlatform.cloudConfiguration : null, value.updatedAt),
    // Keep the four Dinodia labels available on every hub, including hubs
    // upgraded from an older data file. Any legacy/custom records are kept
    // for compatibility, but the OS UI only presents the fixed catalog.
    labels: { ...(value.labels && typeof value.labels === "object" ? value.labels : {}), ...fixedLabelState() },
    devices,
    aliases,
    states: value.states && typeof value.states === "object" ? value.states : {},
    configEntries: value.configEntries && typeof value.configEntries === "object" ? value.configEntries : {},
    automations: migration.automations || {},
    automationTriggers: migration.automationTriggers || {},
    automationActions: migration.automationActions || {},
    automationOccurrences: sourceVersion >= NATIVE_AUTOMATION_STORE_VERSION && value.automationOccurrences && typeof value.automationOccurrences === "object" ? value.automationOccurrences : {},
    automationExecutions: sourceVersion >= NATIVE_AUTOMATION_STORE_VERSION && Array.isArray(value.automationExecutions) ? value.automationExecutions.slice(0, LIMITS.maxExecutionHistory) : [],
    automationIdempotency: sourceVersion >= NATIVE_AUTOMATION_STORE_VERSION && value.automationIdempotency && typeof value.automationIdempotency === "object" ? value.automationIdempotency : {},
    automationRuntime: { ...base.automationRuntime, ...(value.automationRuntime && typeof value.automationRuntime === "object" ? value.automationRuntime : {}) },
    legacyAutomations: migration.legacyAutomations || {},
    // Use the source snapshot timestamp when available so loading an old file
    // is deterministic and does not appear to migrate again on every restart.
    nativeAutomationMigration: { fromVersion: sourceVersion || NATIVE_AUTOMATION_STORE_VERSION, ...(migration.report || {}), completedAt: value.nativeAutomationMigration?.completedAt || (sourceVersion < NATIVE_AUTOMATION_STORE_VERSION ? (value.updatedAt || null) : null) },
    remoteBindings: value.remoteBindings && typeof value.remoteBindings === "object" ? value.remoteBindings : {},
    // A persisted retired/foreign origin is discarded during state
    // normalisation. The runtime pairing configuration must explicitly supply
    // the canonical V2 origin before any production request can be made.
    platform: {
      ...base.platform,
      ...persistedPlatform,
      areaBindings: Array.isArray(persistedPlatform.areaBindings)
        ? persistedPlatform.areaBindings.filter((binding) => binding && typeof binding.areaId === "string" && binding.areaId.length > 0 && binding.areaId.length <= 160 && typeof binding.hubAreaId === "string" && binding.hubAreaId.length > 0 && binding.hubAreaId.length <= 160)
        : [],
      homeId: typeof persistedPlatform.homeId === "string" && persistedPlatform.homeId.length > 0 && persistedPlatform.homeId.length <= 160 ? persistedPlatform.homeId : null,
      cloudRevision: Math.max(0, Number(persistedPlatform.cloudRevision) || 0),
      policyRevision: Math.max(0, Number(persistedPlatform.policyRevision) || 0),
      cloudConfigurationChecksum: typeof persistedPlatform.cloudConfigurationChecksum === "string" && /^[a-f0-9]{64}$/i.test(persistedPlatform.cloudConfigurationChecksum) ? persistedPlatform.cloudConfigurationChecksum : null,
      cloudConfiguration: persistedCloudConfigurationValid ? persistedPlatform.cloudConfiguration : null,
      pendingPropertyDevicePolicies,
      devicePolicies: {
        ...pendingPropertyDevicePolicies,
        ...persistedCloudDevicePolicies,
      },
      pendingTenantDeviceRemovals: Array.isArray(persistedPlatform.pendingTenantDeviceRemovals)
        ? persistedPlatform.pendingTenantDeviceRemovals.filter((entry) => entry && typeof entry.osDeviceId === "string" && entry.osDeviceId.length > 0 && entry.osDeviceId.length <= 160 && typeof entry.ownerMembershipId === "string" && entry.ownerMembershipId.length > 0 && entry.ownerMembershipId.length <= 160 && Number.isSafeInteger(entry.cloudRevision) && entry.cloudRevision >= 0).slice(-500).map((entry) => ({ osDeviceId: entry.osDeviceId, ownerMembershipId: entry.ownerMembershipId, cloudRevision: entry.cloudRevision }))
        : [],
      updaterStatus: persistedPlatform.updaterStatus && typeof persistedPlatform.updaterStatus === "object" ? clone(persistedPlatform.updaterStatus) : null,
      updaterStatusRevision: Math.max(0, Number(persistedPlatform.updaterStatusRevision) || 0),
      operatorCredentialStates: Array.isArray(persistedPlatform.operatorCredentialStates)
        ? persistedPlatform.operatorCredentialStates.filter((entry) => entry && Number.isInteger(Number(entry.version))).map((entry) => ({ version: Number(entry.version), state: String(entry.state || ''), graceUntil: entry.graceUntil ? String(entry.graceUntil) : null }))
        : [],
      apiUrl: productionPlatformUrl,
    },
    heatingUsage: { ...base.heatingUsage, ...(value.heatingUsage && typeof value.heatingUsage === "object" ? value.heatingUsage : {}) },
    electricUsage: normalizeElectricUsageState(value.electricUsage),
    heatingDemandController: normalizeHeatingDemandControllerState(value.heatingDemandController),
    events: Array.isArray(value.events) ? value.events.slice(0, 500) : [],
    activity,
    incidentOutbox: normalizeIncidentOutbox(value.incidentOutbox),
    syncOutbox: normalizeSyncOutbox(value.syncOutbox),
    syncOutboxRecovery: value.syncOutboxRecovery && typeof value.syncOutboxRecovery === "object" && !Array.isArray(value.syncOutboxRecovery)
      && value.syncOutboxRecovery.version === 1
      && /^[a-f0-9]{64}$/i.test(String(value.syncOutboxRecovery.backupSha256 || ""))
      && /^[a-zA-Z0-9._:-]{16,80}$/.test(String(value.syncOutboxRecovery.previousStreamId || ""))
      && Number.isSafeInteger(Number(value.syncOutboxRecovery.backupAcknowledgedSequence))
      && Number(value.syncOutboxRecovery.backupAcknowledgedSequence) >= 0
      && typeof value.syncOutboxRecovery.homeId === "string" && value.syncOutboxRecovery.homeId.length > 0
      && typeof value.syncOutboxRecovery.hubInstallId === "string" && value.syncOutboxRecovery.hubInstallId.length > 0
      ? {
        version: 1,
        backupSha256: String(value.syncOutboxRecovery.backupSha256).toLowerCase(),
        previousStreamId: String(value.syncOutboxRecovery.previousStreamId),
        backupAcknowledgedSequence: Number(value.syncOutboxRecovery.backupAcknowledgedSequence),
        homeId: String(value.syncOutboxRecovery.homeId),
        hubInstallId: String(value.syncOutboxRecovery.hubInstallId),
        preparedAt: typeof value.syncOutboxRecovery.preparedAt === "string" ? value.syncOutboxRecovery.preparedAt : null,
        snapshotThroughSequence: value.syncOutboxRecovery.snapshotThroughSequence != null
          && Number.isSafeInteger(Number(value.syncOutboxRecovery.snapshotThroughSequence))
          && Number(value.syncOutboxRecovery.snapshotThroughSequence) >= 0
          ? Number(value.syncOutboxRecovery.snapshotThroughSequence) : null,
        reconciledStreamId: /^[a-zA-Z0-9._:-]{16,80}$/.test(String(value.syncOutboxRecovery.reconciledStreamId || ""))
          ? String(value.syncOutboxRecovery.reconciledStreamId) : null,
        reconciledThroughSequence: Number.isSafeInteger(Number(value.syncOutboxRecovery.reconciledThroughSequence))
          && Number(value.syncOutboxRecovery.reconciledThroughSequence) >= 1
          ? Number(value.syncOutboxRecovery.reconciledThroughSequence) : null,
      }
      : null,
    syncUsage: initialUsageState(value.syncUsage),
    observationPolicy: normalizeObservationPolicy(value.observationPolicy),
    cloudflare: value.cloudflare && typeof value.cloudflare === "object" ? { ...base.cloudflare, ...value.cloudflare } : base.cloudflare,
    zigbee: value.zigbee && typeof value.zigbee === "object" ? { ...base.zigbee, ...value.zigbee, removedAdapterPaths: normalizeIds(value.zigbee.removedAdapterPaths) } : base.zigbee,
    thread: value.thread && typeof value.thread === "object" ? { ...base.thread, ...value.thread, configured: Boolean(value.thread.configured), rcpDevice: String(value.thread.rcpDevice || ""), rcpName: String(value.thread.rcpName || ""), baudRate: Number(value.thread.baudRate) || 460800, infraIf: String(value.thread.infraIf || "eth0"), threadIf: String(value.thread.threadIf || "wpan0") } : base.thread,
    integrations: normalizeObjectMap(value.integrations, base.integrations),
    pairingSessions: value.pairingSessions && typeof value.pairingSessions === "object" ? value.pairingSessions : {},
  };
}

function defaultHiveIntegration() {
  return clone(initialState().integrations.hive);
}

function defaultGoogleNestIntegration() {
  return clone(initialState().integrations.googleNest);
}

function normalizeObjectMap(value, fallback) {
  const result = { ...fallback };
  if (!value || typeof value !== "object") return result;
  for (const [key, item] of Object.entries(value)) result[key] = item && typeof item === "object" ? { ...(result[key] || {}), ...item } : item;
  return result;
}

function normalizeHeatingDemandControllerState(value) {
  const input = value && typeof value === "object" ? value : {};
  const config = input.config && typeof input.config === "object" ? input.config : {};
  const runtime = input.runtime && typeof input.runtime === "object" ? input.runtime : {};
  return {
    schemaVersion: 1,
    config: {
      ...DEFAULT_HEATING_DEMAND_CONFIG,
      ...clone(config),
      schemaVersion: 1,
      enabled: config.enabled === true,
      boilerDeviceId: config.boilerDeviceId ? String(config.boilerDeviceId) : null,
      radiatorDeviceIds: normalizeIds(config.radiatorDeviceIds),
    },
    runtime: {
      ...DEFAULT_HEATING_DEMAND_RUNTIME,
      ...clone(runtime),
      schemaVersion: 1,
      callingRadiatorIds: normalizeIds(runtime.callingRadiatorIds),
      unknownRadiatorIds: normalizeIds(runtime.unknownRadiatorIds),
      lastEvaluation: runtime.lastEvaluation && typeof runtime.lastEvaluation === "object" ? clone(runtime.lastEvaluation) : null,
      integrations: runtime.integrations && typeof runtime.integrations === "object" ? clone(runtime.integrations) : {},
      readOnlyVerification: runtime.readOnlyVerification && typeof runtime.readOnlyVerification === "object" ? clone(runtime.readOnlyVerification) : null,
    },
  };
}

function inferProtocolIdentity(device, id) {
  if (device?.protocol === "zigbee") return { ieeeAddress: String(device.metadata?.ieee_address || device.metadata?.ieee || id) };
  if (device?.protocol === "matter") return { nodeId: String(device.metadata?.node_id || device.metadata?.id || String(id).replace(/^matter-/, "")), fabricId: String(device.metadata?.fabric_id || "default") };
  if (device?.protocol === "google_nest") return { resourceName: String(device.metadata?.resource_name || id) };
  return { legacyId: String(id) };
}

function humanize(value) {
  return String(value || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .trim() || "Entity";
}

function normalizeIds(value) {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => String(item || "").trim()).filter(Boolean))]
    : [];
}

function normalizeSetup(value, fallback = {}) {
  const input = value && typeof value === "object" ? value : {};
  const pairing = input.pairing && typeof input.pairing === "object" ? {
    id: String(input.pairing.id || ""),
    attemptId: String(input.pairing.attemptId || ""),
    serial: String(input.pairing.serial || ""),
    publicKeyFingerprint: String(input.pairing.publicKeyFingerprint || ""),
    baseUrl: String(input.pairing.baseUrl || ""),
    codeVaultKey: String(input.pairing.codeVaultKey || ""),
    browserNonceHash: String(input.pairing.browserNonceHash || ""),
    issuedAt: Number(input.pairing.issuedAt) || 0,
    expiresAt: Number(input.pairing.expiresAt) || 0,
    consumedAt: input.pairing.consumedAt ? Number(input.pairing.consumedAt) : null,
    revokedAt: input.pairing.revokedAt ? Number(input.pairing.revokedAt) : null,
    failures: Math.max(0, Math.floor(Number(input.pairing.failures) || 0)),
  } : (fallback.pairing || null);
  return {
    status: String(input.status || fallback.status || "needs_setup"),
    assignmentMode: String(input.assignmentMode || fallback.assignmentMode || "device_inherited_v1"),
    completedAt: input.completedAt || fallback.completedAt || null,
    updatedAt: input.updatedAt || fallback.updatedAt || null,
    reason: Object.prototype.hasOwnProperty.call(input, "reason") ? input.reason : (fallback.reason || "area_and_label_required"),
    pairing,
  };
}

function normalizeLegacyAssignments(device) {
  const assignments = {};
  for (const entity of Object.values(device?.entities || {})) {
    if (!entity || typeof entity !== "object") continue;
    const areaId = entity.areaId ? String(entity.areaId) : null;
    const labelIds = normalizeIds(entity.labelIds || entity.labels);
    if (areaId || labelIds.length) {
      const id = String(entity.id || entity.sourceId || entity.stateKey || `${device.id}:legacy:${Object.keys(assignments).length}`);
      assignments[id] = { areaId, labelIds };
    }
  }
  return assignments;
}

function migrateLegacySetup(device, areas, legacyVersion) {
  const existingSetup = device.setup && typeof device.setup === "object" ? device.setup : {};
  const existingAssignments = device.legacyEntityAssignments && typeof device.legacyEntityAssignments === "object"
    ? device.legacyEntityAssignments
    : legacyVersion < 5 ? normalizeLegacyAssignments(device) : null;
  const validArea = (value) => Boolean(value && areas && areas[String(value)]);
  const deviceArea = device.areaId ? String(device.areaId) : null;
  const deviceLabels = normalizeIds(device.labelIds || device.labels);
  const childAreas = Object.values(existingAssignments || {}).map((item) => item?.areaId).filter(Boolean).map(String);
  const childLabels = Object.values(existingAssignments || {}).flatMap((item) => normalizeIds(item?.labelIds));
  const uniqueAreas = [...new Set(childAreas)];
  const uniqueLabels = [...new Set(childLabels)];
  const promotedArea = deviceArea || (uniqueAreas.length === 1 ? uniqueAreas[0] : null);
  const promotedLabel = deviceLabels.length === 1 ? String(deviceLabels[0]).toLowerCase() : uniqueLabels.length === 1 ? uniqueLabels[0] : null;
  const childConflict = uniqueAreas.length > 1;
  const canBeReady = !childConflict && validArea(promotedArea);
  const status = existingSetup.status && existingSetup.status !== "needs_setup"
    ? existingSetup.status
    : canBeReady ? "ready" : "needs_setup";
  const setup = normalizeSetup(existingSetup, {
    status,
    completedAt: canBeReady ? (existingSetup.completedAt || new Date(0).toISOString()) : null,
    reason: canBeReady ? null : childConflict ? "conflicting_legacy_assignments" : "area_required",
  });
  if (legacyVersion < 5) {
    setup.status = status;
    setup.reason = canBeReady ? null : childConflict ? "conflicting_legacy_assignments" : "area_required";
    if (!canBeReady) setup.completedAt = null;
  }
  return {
    ...device,
    areaId: canBeReady ? promotedArea : deviceArea,
    labelIds: deviceLabels.length === 1 ? [deviceLabels[0]] : canBeReady ? [promotedLabel] : normalizeIds(device.labelIds || device.labels),
    labels: deviceLabels.length === 1 ? [deviceLabels[0]] : canBeReady ? [promotedLabel] : normalizeIds(device.labels || device.labelIds),
    setup,
    ...(existingAssignments && Object.keys(existingAssignments).length ? { legacyEntityAssignments: existingAssignments } : {}),
  };
}

function isInfrastructureDevice(device) {
  if (!device || typeof device !== "object") return false;
  if (device.infrastructure === true) return true;
  const protocol = String(device.protocol || "").toLowerCase();
  if (!["zigbee", "matter"].includes(protocol)) return false;
  const roles = [device.type, device.role, device.metadata?.type, device.metadata?.role, device.metadata?.device_type]
    .map((value) => String(value || "").trim().toLowerCase());
  if (roles.some((value) => ["coordinator", "controller", "border_router", "border-router"].includes(value))) return true;
  return protocol === "zigbee" && String(device.name || "").trim().toLowerCase() === "coordinator" && Object.keys(device.entities || {}).length === 0;
}

function replaceReference(value, from, to) {
  if (typeof value === "string") return value === from ? to : value;
  if (Array.isArray(value)) return value.map((item) => replaceReference(item, from, to));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceReference(child, from, to)]));
}

function containsReference(value, references) {
  if (typeof value === "string") return references.has(value);
  if (Array.isArray(value)) return value.some((item) => containsReference(item, references));
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((child) => containsReference(child, references));
}

function containsReferenceKeyOrValue(value, references) {
  if (typeof value === "string") return references.has(value);
  if (Array.isArray(value)) return value.some((item) => containsReferenceKeyOrValue(item, references));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => references.has(key) || containsReferenceKeyOrValue(child, references));
}

function mergeEntities(existing, incoming, deviceId, state, options = {}) {
  const entities = existing && typeof existing === "object" ? clone(existing) : {};
  // A metadata/availability-only update carries no new definition. Reuse the
  // declared controls: rebuilding them as generic state fallbacks changes their
  // capability fingerprint and then changes it back on the next inventory.
  const definitions = incoming && typeof incoming === "object" ? incoming : entities;
  const stateObject = state && typeof state === "object" ? state : {};
  const reportedStateKeys = Array.isArray(options.reportedStateKeys) ? new Set(options.reportedStateKeys.map(String)) : null;
  const endpointHint = String(options.reportedEndpointId || "").trim();
  // A legacy generated `deviceId:property` row can duplicate a declared row on
  // the same endpoint with the same public controlId. Two candidates make every
  // report ambiguous, so neither row would ever receive the value. The declared
  // row keeps the controlId (and every reference to it); retire the duplicate.
  const isDeclaredTwin = (twinId, twin, entity) => twinId && twin && !twin.autoGeneratedStateEntity
    && String(twin.stateKey || "") === String(entity.stateKey || "")
    && String(twin.endpointId || "0") === String(entity.endpointId || "0")
    && String(twin.capability?.controlId || "") === String(entity.capability?.controlId || "");
  const retiredDuplicateIds = new Set();
  for (const pool of [entities, definitions]) {
    for (const [entityId, entity] of Object.entries(pool)) {
      if (!entity || typeof entity !== "object" || entity.autoGeneratedStateEntity !== true
        || entityId !== `${deviceId}:${String(entity.stateKey || "")}` || !entity.capability?.controlId) continue;
      if (Object.entries({ ...entities, ...definitions }).some(([twinId, twin]) => twinId !== entityId
        && !retiredDuplicateIds.has(twinId) && isDeclaredTwin(twinId, twin, entity))) retiredDuplicateIds.add(entityId);
    }
  }
  for (const entityId of retiredDuplicateIds) delete entities[entityId];
  const definitionRows = Object.entries(definitions).filter(([id]) => !retiredDuplicateIds.has(id))
    .map(([id, raw]) => [id, raw && typeof raw === "object" ? raw : { stateKey: raw }]);
  const entityProperties = (entity) => [...new Set([
    String(entity?.stateKey || ""), String(entity?.binding?.property || ""), String(entity?.logicalKey || ""),
  ].filter(Boolean))];
  const propertyRows = new Map();
  for (const [id, entity] of definitionRows) {
    for (const property of entityProperties(entity)) propertyRows.set(property, [...(propertyRows.get(property) || []), [id, entity]]);
  }
  const reportedKeys = new Set();
  for (const [property, rows] of propertyRows) {
    if (!Object.prototype.hasOwnProperty.call(stateObject, property) || reportedStateKeys && !reportedStateKeys.has(property)) continue;
    const selected = rows.length === 1 ? rows : endpointHint ? rows.filter(([, entity]) => String(entity.endpointId || entity.expose?.endpoint || entity.binding?.endpoint || "") === endpointHint) : [];
    if (selected.length === 1) reportedKeys.add(property);
  }
  // Old Store versions created `deviceId:property` endpoint-0 entities for
  // MQTT state keys even when the current converter declared that property on
  // another endpoint. Retire only that exact generated shape, and only when
  // no durable automation/binding reference requires operator reconciliation.
  for (const [entityId, entity] of Object.entries(entities)) {
    const property = String(entity?.stateKey || "");
    const declared = propertyRows.get(property) || [];
    const declaredEndpoints = declared.map(([, row]) => String(row.endpointId || row.expose?.endpoint || row.binding?.endpoint || "0"));
    const exactGeneratedFallback = entityId === `${deviceId}:${property}`
      && String(entity?.sourceId || "") === entityId
      && String(entity?.endpointId || "0") === "0"
      && String(entity?.logicalKey || property) === property
      && !entity?.binding && !entity?.converter && !entity?.expose
      && entity?.capability?.writable === false
      && entity?.capability?.controlId === nativeControlId(deviceId, "0", property);
    if (exactGeneratedFallback && declared.length > 0 && !declaredEndpoints.includes("0")) {
      const controlId = String(entity?.capability?.controlId || "");
      if (options.protectedControlIds?.has(controlId)) {
        entities[entityId] = {
          ...entity,
          reconciliationAttention: {
            reason: "generated_endpoint_fallback_has_durable_reference",
            canonicalEntityIds: declared.map(([canonicalId]) => canonicalId),
          },
        };
      } else {
        delete entities[entityId];
      }
    }
  }
  for (const [entityId, input] of Object.entries(definitions)) {
    if (retiredDuplicateIds.has(entityId)) continue;
    const matchingKey = Object.keys(entities).find((key) => key === entityId || entities[key]?.sourceId === entityId || entities[key]?.entityId === entityId);
    const previous = (matchingKey && entities[matchingKey]) || {};
    if (matchingKey && matchingKey !== entityId) delete entities[matchingKey];
    const entity = input && typeof input === "object" ? input : { stateKey: input };
    const stateKey = String(entity.stateKey || previous.stateKey || entityId.split(":").pop() || entityId);
    const inputProperties = entityProperties(entity);
    const reportedProperty = inputProperties.find((property) => reportedKeys.has(property));
    const hasReportedState = Boolean(reportedProperty);
    const nextState = hasReportedState ? clone(stateObject[reportedProperty]) : (entity.state !== undefined ? clone(entity.state) : previous.state);
    const stateChanged = JSON.stringify(previous.state) !== JSON.stringify(nextState);
    const endpointId = String(entity.endpointId || previous.endpointId || "0");
    const logicalKey = String(entity.logicalKey || previous.logicalKey || stateKey);
    const capability = normalizeCapability(entity.capability || previous.capability || {}, {
      kind: ["state", "power"].includes(stateKey.toLowerCase()) ? "binary" : (entity.expose?.type === "numeric" ? "sensor" : undefined),
      category: entity.category || previous.category || "control",
      readable: entity.readable,
      writable: entity.writable,
      observable: entity.observable,
      stateKey,
      unit: entity.expose?.unit,
      deviceClass: entity.expose?.device_class,
      constraints: entity.expose,
    });
    capability.controlId = nativeControlId(deviceId, endpointId, logicalKey, capability.controlId || entity.controlId || previous.controlId);
    const previousSourceObservedAt = sourceTimestamp(previous.sourceObservedAt || "");
    const mappedObservationKey = reportedProperty || stateKey;
    const candidateSourceObservedAt = sourceTimestamp(options.sourceObservedAtByStateKey?.[mappedObservationKey]
      || (!options.requireExplicitObservation ? entity.sourceObservedAt : "") || "");
    const candidateSourceReceivedAt = sourceTimestamp(options.sourceReceivedAtByStateKey?.[mappedObservationKey]
      || (!options.requireExplicitObservation ? entity.sourceReceivedAt : "") || "");
    const candidateIsNewer = candidateSourceObservedAt && (!previousSourceObservedAt
      || Date.parse(candidateSourceObservedAt) > Date.parse(previousSourceObservedAt));
    const candidateIsSameOrOlder = candidateSourceObservedAt && previousSourceObservedAt
      && Date.parse(candidateSourceObservedAt) <= Date.parse(previousSourceObservedAt);
    if (candidateSourceObservedAt && previousSourceObservedAt && candidateSourceObservedAt === previousSourceObservedAt && stateChanged) {
      throw new Error("Conflicting device state values share one source observation timestamp");
    }
    const sourceObservedAt = candidateIsNewer ? candidateSourceObservedAt
      : stateChanged && (!candidateSourceObservedAt || candidateIsSameOrOlder) ? null : previousSourceObservedAt || null;
    const sourceReceivedAt = candidateIsNewer ? candidateSourceReceivedAt || null
      : stateChanged ? null : previous.sourceReceivedAt || null;
    entities[entityId] = {
      ...previous,
      ...clone(entity),
      id: entityId,
      sourceId: String(entity.sourceId || previous.sourceId || entityId),
      sourceLifetimeSeconds: candidateIsNewer ? options.sourceLifetimeSecondsByStateKey?.[mappedObservationKey] ?? null : previous.sourceLifetimeSeconds ?? null,
      sourceGeneration: candidateIsNewer ? options.sourceGeneration ?? null : previous.sourceGeneration ?? null,
      stateEvidenceTiming: previous.stateEvidenceTiming || null,
      lastReported: candidateIsNewer ? {
        value: clone(nextState), observedAt: candidateSourceObservedAt, receivedAt: candidateSourceReceivedAt || null,
        sourceGeneration: options.sourceGeneration ?? null,
        revision: Math.max(0, Number(previous.stateRevision) || 0) + 1,
        provenance: 'device_report',
      } : previous.lastReported || null,
      deviceId: String(entity.deviceId || previous.deviceId || deviceId),
      stateKey,
      endpointId,
      logicalKey,
      capability,
      name: String(entity.name || previous.name || humanize(stateKey)),
      original_name: String(entity.original_name || previous.original_name || entity.name || previous.name || humanize(stateKey)),
      labels: normalizeIds(entity.labels || previous.labels),
      labelIds: normalizeIds(entity.labelIds || previous.labelIds || entity.labels || previous.labels),
      state: nextState,
      sourceObservedAt,
      sourceReceivedAt,
      stateRevision: Math.max(0, Number(previous.stateRevision) || 0) + (candidateIsNewer ? 1 : 0),
      lastChanged: stateChanged ? new Date().toISOString() : (previous.lastChanged || previous.updatedAt || new Date().toISOString()),
      // Only an adapter report (updateDeviceState) that actually carried this
      // attribute counts as a report; metadata/definition rewrites never do.
      lastReportedAt: options.adapterReport === true && hasReportedState && (!options.requireExplicitObservation || candidateIsNewer)
        ? candidateSourceObservedAt || new Date().toISOString() : (previous.lastReportedAt || null),
      updatedAt: new Date().toISOString(),
    };
  }
  for (const stateKey of Object.keys(stateObject)) {
    if (propertyRows.has(stateKey)) continue;
    const entityId = `${deviceId}:${stateKey}`;
    const matchingKey = Object.keys(entities).find((key) => key === entityId || entities[key]?.sourceId === entityId);
    const previous = (matchingKey && entities[matchingKey]) || {};
    if (matchingKey && matchingKey !== entityId) delete entities[matchingKey];
    const endpointId = String(previous.endpointId || "0");
    const logicalKey = String(previous.logicalKey || stateKey);
    const capability = normalizeCapability(previous.capability || {}, { kind: ["state", "power"].includes(stateKey.toLowerCase()) ? "binary" : "sensor", stateKey, writable: false });
    capability.controlId = nativeControlId(deviceId, endpointId, logicalKey, capability.controlId || previous.controlId);
    entities[entityId] = {
      ...previous,
      id: entityId,
      sourceId: String(previous.sourceId || entityId),
      deviceId: String(deviceId),
      stateKey,
      endpointId,
      logicalKey,
      capability,
      name: String(previous.name || humanize(stateKey)),
      original_name: String(previous.original_name || previous.name || humanize(stateKey)),
      labels: normalizeIds(previous.labels),
      labelIds: normalizeIds(previous.labelIds || previous.labels),
      state: clone(stateObject[stateKey]),
      sourceObservedAt: previous.sourceObservedAt || null,
      sourceReceivedAt: previous.sourceReceivedAt || null,
      autoGeneratedStateEntity: true,
      lastChanged: JSON.stringify(previous.state) !== JSON.stringify(stateObject[stateKey]) ? new Date().toISOString() : (previous.lastChanged || previous.updatedAt || new Date().toISOString()),
      lastReportedAt: options.adapterReport === true && reportedStateKeys?.has(stateKey) && !options.requireExplicitObservation
        ? new Date().toISOString() : (previous.lastReportedAt || null),
      updatedAt: new Date().toISOString(),
    };
  }
  return entities;
}

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.durabilityUncertain = false;
    this.state = this.load();
    this.deletionLedgerFile = `${filePath}.deletion-ledger.json`;
    this.durableDeletionLedger = null;
    try {
      const stat = fs.lstatSync(this.deletionLedgerFile);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid deletion ledger file type');
      this.durableDeletionLedger = JSON.parse(fs.readFileSync(this.deletionLedgerFile, 'utf8'));
      areaDeletion.reconcile(this.state, this.durableDeletionLedger, { purgeRestored: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw Object.assign(new Error('The deletion security ledger cannot be read safely', { cause: error }), { code: 'area_delete_ledger_unavailable' });
      if (this.state.deletionLedger?.revision > 0) throw Object.assign(new Error('The deletion security ledger is missing'), { code: 'area_delete_ledger_missing' });
    }
    this.syncSourceGeneration = null;
    this.observationSessionId = crypto.randomUUID();
    // Offline history: the last moment this Hub recorded itself running (written every minute and
    // at shutdown). Time after it, until the next trusted reading, is Unknown.
    this.usageAliveFile = `${filePath}.alive.json`;
    this.usageAliveThroughMs = readUsageAlive(this.usageAliveFile);
    if (this.usageAliveThroughMs !== null) {
      this.state.syncUsage = capUsageAtLastAlive(this.state.syncUsage, this.usageAliveThroughMs);
      dailyAnalytics.capDailyAtLastAlive(this.state.syncUsage, this.usageAliveThroughMs);
      stateAnalytics.capAtLastAlive(this.state.syncUsage, this.usageAliveThroughMs);
    }
    this.usageClockTrust = systemClockSynchronized;
    this.usageClockWasUntrusted = false;
    this.usageClockTrustedSinceMs = null;
    this.writeQueue = Promise.resolve();
    this.mutationQueue = Promise.resolve();
    this.urgentMutations = [];
    this.routineMutations = [];
    this.automationPolicyQueue = Promise.resolve();
    for (const methodName of SERIALIZED_STORE_MUTATIONS) {
      const method = this[methodName];
      if (typeof method !== "function") throw new Error(`Store mutation is missing its serialized method: ${methodName}`);
      this[methodName] = (...args) => this.serializeMutation(() => method.apply(this, args));
    }
  }

  serializeMutation(work) {
    if (STORE_MUTATION_CONTEXT.getStore() === this) return work();
    // Every caller adds one turn to the queue; each turn runs the oldest waiting
    // tap first, otherwise the oldest routine change. Changes still run one at a
    // time and each is saved before the next starts.
    return new Promise((resolve, reject) => {
      const lane = STORE_URGENT_CONTEXT.getStore() ? this.urgentMutations : this.routineMutations;
      lane.push({ work, resolve, reject });
      this.mutationQueue = this.mutationQueue.then(() => {
        const job = this.urgentMutations.shift() || this.routineMutations.shift();
        return new Promise((done) => done(STORE_MUTATION_CONTEXT.run(this, job.work))).then(job.resolve, job.reject);
      });
    });
  }

  /// Changes made inside work (a person waiting on a device) go ahead of routine saves.
  urgently(work) { return STORE_URGENT_CONTEXT.run(true, work); }

  getObservationPolicyRecords() {
    return clone(normalizeObservationPolicy(this.state.observationPolicy).records);
  }

  getObservationManagementAt() { return Number(this.state.observationPolicy?.lastCommandAt || 0); }

  /// Writes (or with null removes) one observation-policy record. Called only on state transitions,
  /// so routine reports never add Store writes.
  async putObservationPolicyRecord(key, record) {
    const before = this.snapshot();
    try {
      const policy = this.state.observationPolicy = normalizeObservationPolicy(this.state.observationPolicy);
      if (record === null) delete policy.records[String(key)];
      else {
        if (!policy.records[String(key)] && Object.keys(policy.records).length >= OBSERVATION_POLICY_MAX_RECORDS) {
          throw Object.assign(new Error("Observation policy record limit reached"), { code: "observation_policy_full" });
        }
        policy.records[String(key)] = clone(record);
        policy.lastCommandAt = Math.max(policy.lastCommandAt, Number(record.lastCommandAt || 0));
      }
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  /// Replaces the clock check (tests; platforms without systemd-timesyncd keep the default).
  setUsageClockTrust(check) {
    this.usageClockTrust = typeof check === "function" ? check : systemClockSynchronized;
  }

  /// Whether readings at `nowMs` may enter history. Remembers when trust returned after an
  /// untrusted period, so readings stamped before then are ignored.
  isUsageClockTrusted(nowMs) {
    let synchronized = false;
    try { synchronized = this.usageClockTrust() === true; } catch { synchronized = false; }
    const trusted = usageClockTrusted({ synchronized, nowMs, aliveThroughMs: this.usageAliveThroughMs });
    if (!trusted) {
      if (!this.usageClockWasUntrusted && this.state?.syncUsage) {
        for (const source of Object.values(this.state.syncUsage.sources || {})) {
          const boundary = Math.max(Date.parse(source.accountedThroughAt) || 0, this.usageAliveThroughMs || 0);
          if (source.validUntil && Date.parse(source.validUntil) > boundary) {
            source.observationValidUntil ||= source.validUntil; source.validUntil = new Date(boundary).toISOString();
          }
        }
        for (const source of Object.values(this.state.syncUsage.dailyAnalytics?.temperatures || {}))
          source.validUntil = new Date(Math.min(Date.parse(source.validUntil), Math.max(source.accountedThrough, this.usageAliveThroughMs || 0))).toISOString();
        for (const source of Object.values(this.state.syncUsage.stateAnalytics?.sources || {}))
          source.validUntil = Math.min(source.validUntil, Math.max(source.accountedThrough, this.usageAliveThroughMs || 0));
      }
      this.usageClockWasUntrusted = true; this.usageClockTrustedSinceMs = null;
    }
    else if (this.usageClockWasUntrusted && this.usageClockTrustedSinceMs === null) this.usageClockTrustedSinceMs = nowMs;
    return trusted;
  }

  getUsageHistoryClockStatus(nowMs = Date.now()) {
    return { trusted: this.isUsageClockTrusted(nowMs), aliveThroughAt: this.usageAliveThroughMs === null ? null : new Date(this.usageAliveThroughMs).toISOString() };
  }

  /// Records that the Hub is running at `nowMs` (only under a trusted clock). Small separate file,
  /// so the whole Store is not rewritten every minute.
  async markUsageAlive(nowMs = Date.now()) {
    if (!Number.isSafeInteger(nowMs) || !this.isUsageClockTrusted(nowMs)) return false;
    if (this.usageAliveThroughMs !== null && nowMs <= this.usageAliveThroughMs) return false;
    const temporary = `${this.usageAliveFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporary, JSON.stringify({ version: 1, aliveThroughAt: new Date(nowMs).toISOString() }), { mode: 0o600 });
    await fs.promises.rename(temporary, this.usageAliveFile);
    this.usageAliveThroughMs = nowMs;
    return true;
  }

  setSyncSourceGeneration(value) {
    const generation = Number(value);
    this.syncSourceGeneration = Number.isSafeInteger(generation) && generation > 0 ? generation : null;
    return this.syncSourceGeneration;
  }

  load() {
    assertNoRestorePendingSync(this.filePath);
    try {
      let fileStat;
      try { fileStat = fs.lstatSync(this.filePath); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        if (hasInitializedMarkerSync(this.filePath)) {
          throw Object.assign(new Error("The initialized Native OS store file is missing; refusing to initialize an empty Home"), { code: "store_initialized_file_missing" });
        }
        return initialState();
      }
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw Object.assign(new Error("Native OS store path is not a regular non-symlink file"), { code: "store_file_type_invalid" });
      }
      const persisted = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!persisted || typeof persisted !== "object" || Array.isArray(persisted)) {
        throw new Error("The stored Native OS document is not an object");
      }
      // Existing valid deployments are marked during load so an accidental
      // later deletion cannot be mistaken for a first boot, even before the
      // next application write.
      ensureInitializedMarkerSync(this.filePath);
      return normalizeState(persisted);
    } catch (error) {
      throw Object.assign(new Error("Native OS store could not be read safely", { cause: error }), { code: "store_data_unavailable" });
    }
  }

  restoreSnapshot(before, error = null) {
    if (error?.code === "store_durability_uncertain" && error.committed === true) {
      this.durabilityUncertain = true;
      return;
    }
    this.state = before;
    areaDeletion.reconcile(this.state, this.durableDeletionLedger);
  }

  snapshot() {
    return clone(this.state);
  }

  async commit(mutator) {
    const before = this.snapshot();
    try {
      const result = await mutator(this.state);
      await this.persist();
      return result === undefined ? undefined : clone(result);
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async mutateAtomically(mutator) { return this.commit(mutator); }

  async withAutomationPolicyLock(work) {
    const previous = this.automationPolicyQueue;
    let release;
    this.automationPolicyQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await work(); }
    finally { release(); }
  }

  async applyCloudConfigurationSnapshot(platformPatch, runtimeAutomations = [], options = {}) {
    return this.withAutomationPolicyLock(() => this.mutateAtomically(async (state) => {
      const acceptedConfiguration = platformPatch?.cloudConfiguration
        && validateCloudConfiguration(platformPatch.cloudConfiguration, state.platform || {})
        ? platformPatch.cloudConfiguration : null;
      state.areas = restoreMissingCloudAreas(state.areas, acceptedConfiguration, state.updatedAt);
      const previousPolicies = state.platform?.devicePolicies || {};
      const incomingPolicies = clone(platformPatch.devicePolicies || {});
      if (Object.values(incomingPolicies).some(policy => policy.logicalBinding) || this.state.logicalDevices) {
        state.logicalDeviceReconciliation = logicalDevices.applyLogicalPolicies(state, incomingPolicies);
      }
      // Stop old accounting at receipt of a changed signed policy. Already
      // generated coverage crossing its earlier cloud effective time is kept
      // intact; the Platform preserves it as unallocated (D11).
      const policyTime = Number.isSafeInteger(options.nowMs) ? options.nowMs : Date.now();
      for (const [deviceId, policy] of Object.entries(incomingPolicies)) {
        if (policy.analyticsInterval) policy.analyticsStartAt = previousPolicies[deviceId]?.analyticsInterval?.id === policy.analyticsInterval.id
          ? previousPolicies[deviceId].analyticsStartAt || new Date(policyTime).toISOString() : new Date(policyTime).toISOString();
      }
      for (const [deviceId, previous] of Object.entries(previousPolicies)) {
        const next = incomingPolicies[deviceId];
        const identity = value => JSON.stringify([value?.managementClass, value?.lifecycle, value?.analyticsCategory, value?.analyticsInterval?.id, value?.analyticsInterval?.selectedControlId, value?.analyticsInterval?.writerEnabled]);
        if (identity(previous) === identity(next)) continue;
        dailyAnalytics.endDevice(state.syncUsage || {}, deviceId, this.isUsageClockTrusted(policyTime) ? policyTime : NaN);
        if (!this.isUsageClockTrusted(policyTime)) {
          // No trustworthy receipt time: stop at each source's last durably
          // accounted boundary. Never leave the former authority open across
          // clock recovery, or fabricate coverage using an untrusted clock.
          for (const source of Object.values(state.syncUsage?.sources || {})) {
            if (source.osDeviceId === deviceId && source.assignmentEndedAt == null)
              source.assignmentEndedAt = source.accountedThroughAt;
          }
          continue;
        }
        for (const areaId of new Set(Object.values(state.syncUsage?.sources || {}).filter(source => source.osDeviceId === deviceId && source.assignmentEndedAt == null).map(source => source.osAreaId))) {
          const ended = endUsageAssignment(state.syncUsage, { osDeviceId: deviceId, osAreaId: areaId, endedAtMs: policyTime });
          state.syncUsage = ended.state;
          for (const key of ended.changedBuckets) queueUsageBucket(state, key, policyTime);
        }
      }
      const pendingRemovals = new Map((state.platform?.pendingTenantDeviceRemovals || []).map((entry) => [String(entry.osDeviceId), clone(entry)]));
      for (const [osDeviceId, previous] of Object.entries(previousPolicies)) {
        const next = incomingPolicies[osDeviceId];
        const previousOwner = String(previous?.ownerMembershipId || "");
        if (previous?.managementClass === "TENANT_DEVICE" && previousOwner
          && (!next || next.managementClass !== "TENANT_DEVICE" || String(next.ownerMembershipId || "") !== previousOwner
            || ["REMOVAL_PENDING", "REMOVED", "RETIRED", "RECOMMISSION_REQUIRED"].includes(String(next.lifecycle)))) {
          const logicalChild = logicalDevices.registry(state).children[osDeviceId];
          const local = state.devices?.[logicalChild?.physicalDeviceId || osDeviceId];
          const localOwner = String(local?.tenantOwnerMembershipId || local?.metadata?.tenantOwnerMembershipId || "");
          if (local && localOwner === previousOwner) pendingRemovals.set(osDeviceId, {
            osDeviceId, ownerMembershipId: previousOwner, cloudRevision: Number(platformPatch.cloudRevision || 0),
          });
        }
      }
      for (const [osDeviceId, policy] of Object.entries(incomingPolicies)) {
        if (policy?.managementClass !== "TENANT_DEVICE") continue;
        const local = state.devices?.[osDeviceId];
        if (!local) continue;
        const localOwner = String(local.tenantOwnerMembershipId || local.metadata?.tenantOwnerMembershipId || "");
        if (localOwner && localOwner !== String(policy.ownerMembershipId || "")) {
          pendingRemovals.set(osDeviceId, {
            osDeviceId, ownerMembershipId: localOwner, cloudRevision: Number(platformPatch.cloudRevision || 0),
          });
        }
        if (["INSTALLED", "VIEW_ONLY"].includes(String(policy.lifecycle)) && localOwner === String(policy.ownerMembershipId || "")
          && Array.isArray(policy.osAreaIds) && policy.osAreaIds.length === 1) {
          const nextAreaId = String(policy.osAreaIds[0]);
          if (String(local.areaId || local.metadata?.areaId || "") !== nextAreaId) {
            local.areaId = nextAreaId;
            local.metadata = { ...(local.metadata || {}), areaId: nextAreaId };
          }
        }
        if (["REMOVAL_PENDING", "REMOVED", "RETIRED", "RECOMMISSION_REQUIRED"].includes(String(policy.lifecycle)) && localOwner) {
          pendingRemovals.set(osDeviceId, {
            osDeviceId, ownerMembershipId: localOwner, cloudRevision: Number(platformPatch.cloudRevision || 0),
          });
        }
      }
      const pendingPropertyDevicePolicies = { ...(state.platform?.pendingPropertyDevicePolicies || {}) };
      for (const osDeviceId of Object.keys(incomingPolicies)) delete pendingPropertyDevicePolicies[osDeviceId];
      state.platform = { ...(state.platform || {}), ...clone(platformPatch), pendingPropertyDevicePolicies };
      state.platform.devicePolicies = { ...pendingPropertyDevicePolicies, ...incomingPolicies };
      const currentPropertyDeviceIds = new Set(Object.entries(incomingPolicies)
        .filter(([, policy]) => policy?.managementClass === "PROPERTY_DEVICE"
          && !["REMOVAL_PENDING", "REMOVED", "RETIRED", "RECOMMISSION_REQUIRED"].includes(String(policy.lifecycle)))
        .map(([osDeviceId]) => String(osDeviceId)));
      const syncOutbox = state.syncOutbox = normalizeSyncOutbox(state.syncOutbox);
      compactUnregisteredPropertyDeviceEvents(syncOutbox, currentPropertyDeviceIds);
      state.platform.pendingTenantDeviceRemovals = [...pendingRemovals.values()].slice(-500);
      state.automations = state.automations || {};
      state.automationTriggers = state.automationTriggers || {};
      state.automationActions = state.automationActions || {};
      const incoming = new Map(runtimeAutomations.map((record) => [String(record.automation.id), record]));
      for (const [id, automation] of Object.entries(state.automations)) {
        if (automation?.source !== "platform_sync" || incoming.has(String(id))) continue;
        for (const execution of state.automationExecutions || []) {
          if (execution.automationId === id && !execution.definitionSnapshot) {
            execution.definitionSnapshot = { id, name: automation.name, revision: automation.revision };
          }
        }
        delete state.automations[id];
        for (const [triggerId, trigger] of Object.entries(state.automationTriggers)) if (trigger.automationId === id) delete state.automationTriggers[triggerId];
        for (const [actionId, action] of Object.entries(state.automationActions)) if (action.automationId === id) delete state.automationActions[actionId];
      }
      for (const [id, record] of incoming) {
        const previous = state.automations[id];
        const definition = clone(record.automation);
        if (previous?.createdAt) definition.createdAt = previous.createdAt;
        state.automations[id] = definition;
        for (const [triggerId, trigger] of Object.entries(state.automationTriggers)) if (trigger.automationId === id) delete state.automationTriggers[triggerId];
        for (const [actionId, action] of Object.entries(state.automationActions)) if (action.automationId === id) delete state.automationActions[actionId];
        const trigger = clone(record.trigger);
        trigger.automationId = id;
        state.automationTriggers[trigger.id] = trigger;
        for (const action of record.actions) state.automationActions[action.id] = clone(action);
      }
      const security = acceptedConfiguration?.logicalSecurity;
      if (security) {
        const hubId = String(platformPatch.hubInstallId || state.platform.hubInstallId || '');
        const prefix = `ld:${crypto.createHash('sha256').update(hubId).digest('hex').slice(0, 10)}:`;
        if (!hubId || security.deletedReferences.some(reference => !reference.startsWith(prefix)))
          throw new Error('Deletion security references belong to another Hub');
        const cloud = new Set(security.deletedReferences);
        const next = clone(areaDeletion.ledger(state));
        let changed = false;
        const cloudRef = (kind, id) => `${prefix}${kind[0]}:${crypto.createHash('sha256')
          .update(JSON.stringify([hubId, kind, id])).digest('hex')}`;
        const add = (kind, id) => {
          const ref = areaDeletion.ref(kind, id);
          if (!next[kind][ref]) { next[kind][ref] = next.revision + 1; changed = true; }
        };
        for (const id of Object.keys(state.areas || {})) if (cloud.has(cloudRef('area', id))) add('areas', id);
        const children = logicalDevices.registry(state).children;
        for (const id of new Set([...Object.keys(state.devices || {}), ...Object.keys(children)])) {
          if (!cloud.has(cloudRef('device', id))) continue;
          add('devices', id);
          for (const source of children[id]?.sourceEntityIds || Object.keys(state.devices[id]?.entities || {})) add('sources', source);
        }
        if (changed) {
          next.revision++;
          await writeBytesAtomically(this.deletionLedgerFile, Buffer.from(JSON.stringify(next)), { mode: 0o600 });
          this.durableDeletionLedger = next;
          areaDeletion.reconcile(state, next, { purgeRestored: true });
        }
      }
      return { revision: Number(platformPatch.cloudRevision), activeAutomationCount: incoming.size };
    }));
  }

  /**
   * Full-Home deregistration (Hub side). Erases the previous owner's local history and queued uploads so none of it can
   * reach the next owner: activity log, incident uploads, local usage totals, closed usage/daily/state-analytics days, automation
   * history, and unsent history events (compacted in place so the sync sequence stays contiguous). Keeps the structural
   * stream (devices, areas, catalogs, update status), live usage-source accounting, retention config and every cursor.
   */
  async eraseOwnerHistoryForHomeCleanup() {
    return this.mutateAtomically((state) => {
      const heating = state.heatingUsage && typeof state.heatingUsage === "object" ? state.heatingUsage : {};
      state.heatingUsage = { ...heating, entities: {}, totals: {}, intervals: [] };
      const electric = state.electricUsage && typeof state.electricUsage === "object" ? state.electricUsage : {};
      state.electricUsage = { ...electric, schemaVersion: 1, entities: {}, pending: [] };
      if (state.activity && typeof state.activity === "object") { state.activity.records = []; state.activity.activeIncidents = {}; }
      state.incidentOutbox = normalizeIncidentOutbox();
      state.events = [];
      state.automationExecutions = [];
      state.automationIdempotency = {};
      state.automationOccurrences = {};
      const usage = state.syncUsage = initialUsageState(state.syncUsage);
      usage.buckets = {};
      usage.queuedRevisions = {};
      usage.temperatureQueuedKeys = [];
      if (usage.dailyAnalytics) {
        usage.dailyAnalytics.days = {}; usage.dailyAnalytics.temperatures = {};
        usage.dailyAnalytics.queuedRevisions = {}; usage.dailyAnalytics.queuedSequences = {};
      }
      if (usage.stateAnalytics) { usage.stateAnalytics.days = {}; usage.stateAnalytics.queued = {}; }
      const outbox = state.syncOutbox = normalizeSyncOutbox(state.syncOutbox);
      return compactOwnerHistoryEvents(outbox);
    });
  }

  /**
   * A batch already prepared for upload may carry previous-owner history. The authenticated Platform cursor decides:
   * already accepted (nothing can leak: it was uploaded for the old owner), or provably not accepted (the same proof the
   * installation-bootstrap narrowing uses), in which case the prepared copy is dropped and its history compacted. Any
   * other cursor position cannot be proven, so release stays blocked (resolved:false).
   */
  async resolveInFlightOwnerHistory({ serverAcceptedSequence, serverStreamId } = {}) {
    return this.mutateAtomically((state) => {
      const outbox = state.syncOutbox = normalizeSyncOutbox(state.syncOutbox);
      const flight = outbox.inFlight;
      if (!flight || !ownerHistoryEventCount(flight.events)) return { resolved: true, action: "none" };
      const accepted = Number(serverAcceptedSequence);
      if (!Number.isSafeInteger(accepted) || accepted < 0) return { resolved: false, action: "cursor_unusable" };
      const streamId = serverStreamId == null ? null : String(serverStreamId);
      const streamProven = streamId === null ? accepted === 0 : streamId === outbox.streamId;
      if (!streamProven) return { resolved: false, action: "stream_unproven" };
      if (accepted >= Number(flight.toSequence)) return { resolved: true, action: "already_accepted" };
      if (accepted !== Number(outbox.acknowledgedSequence)) return { resolved: false, action: "cursor_inside_range" };
      outbox.inFlight = null;
      const compacted = compactOwnerHistoryEvents(outbox);
      return { resolved: true, action: "dropped", compacted: compacted.compacted };
    });
  }

  listPendingTenantDeviceRemovals() {
    return clone(this.state.platform?.pendingTenantDeviceRemovals || []);
  }

  async acknowledgeTenantDeviceRemoval(osDeviceId) {
    const id = String(osDeviceId || "");
    if (!id) return false;
    return this.mutateAtomically((state) => {
      const current = state.platform?.pendingTenantDeviceRemovals || [];
      const next = current.filter((entry) => String(entry.osDeviceId) !== id);
      if (next.length === current.length) return false;
      state.platform.pendingTenantDeviceRemovals = next;
      return true;
    });
  }

  /** Coalesces telemetry writes: one whole-Store write per window instead of one per device report. */
  schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist().catch((error) => console.error(`[dinodia] deferred Store write failed: ${error?.code || error?.message || "unknown"}`));
    }, DEFERRED_PERSIST_MS);
    this.persistTimer.unref?.();
  }

  async flushPersist() {
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null; }
    return this.persist();
  }

  async persist() {
    // Every write below commits the whole state, so any deferred write is covered.
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null; }
    const operation = this.writeQueue.then(async () => {
      if (this.durabilityUncertain) {
        throw Object.assign(new Error("Store writes are blocked because the previous commit's directory durability is uncertain"), { code: "store_durability_uncertain" });
      }
      this.state.updatedAt = new Date().toISOString();
      areaDeletion.reconcile(this.state, this.durableDeletionLedger);
      const serialized = JSON.stringify(this.state);
      try {
        await persistStoreJson(this.filePath, serialized);
      } catch (error) {
        if (error?.code === "store_durability_uncertain" && error.committed === true) {
          this.durabilityUncertain = true;
          process.emit("dinodia:store-durability-uncertain", error);
        }
        throw error;
      }
    });
    this.writeQueue = operation.catch(() => {});
    return operation;
  }

  listDevices() {
    return Object.values(this.state.devices).filter((device) => !isInfrastructureDevice(device)).map(clone).sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  }

  logicalDeviceManifest(physicalId) {
    return logicalDevices.channelManifest(this.getDevice(physicalId));
  }

  listManagedDevices() {
    return logicalDevices.managedDevices(this.state).filter(device => !isInfrastructureDevice(device)
      && !areaDeletion.blocked(this.state, 'devices', device.id) && !areaDeletion.blocked(this.state, 'areas', device.areaId));
  }

  getManagedDevice(id) {
    if (areaDeletion.blocked(this.state, 'devices', id)) return null;
    const child = logicalDevices.projectChild(this.state, String(id));
    if (child) return child;
    if (logicalDevices.registry(this.state).parents[String(id)]) return null;
    return this.getDevice(id);
  }

  areaDeletionPlan(areaId) { return areaDeletion.plan(this.state, String(areaId)); }

  deletionBlocksSource(deviceId, entityId = '', logicalId = null) {
    const fenced = areaDeletion.blocked(this.state, 'devices', deviceId)
      || Boolean(entityId && areaDeletion.blocked(this.state, 'sources', entityId));
    return fenced && !(logicalId && entityId
      && areaDeletion.recommissionedSource(this.state, deviceId, entityId, logicalId));
  }

  async fenceAreaDeletion(operationId, input) {
    if (!/^[0-9a-f-]{36}$/i.test(operationId)) throw new Error('Invalid deletion operation ID');
    // Write security state BEFORE household state. A crash/Store restore cannot undo revocation.
    const candidate = this.snapshot();
    const job = areaDeletion.fence(candidate, operationId, input);
    const next = clone(areaDeletion.ledger(candidate));
    await fs.promises.mkdir(path.dirname(this.deletionLedgerFile), { recursive: true });
    await writeBytesAtomically(this.deletionLedgerFile, Buffer.from(JSON.stringify(next)), { mode: 0o600 });
    this.durableDeletionLedger = next;
    this.state = candidate;
    await this.persist();
    return job;
  }

  areaDeletionJob(operationId) { return clone(areaDeletion.ledger(this.state).jobs[operationId] || null); }

  async progressAreaDeletion(operationId, change) {
    const candidate = this.snapshot();
    const job = areaDeletion.ledger(candidate).jobs[operationId];
    if (!job) throw new Error('Deletion operation unavailable');
    if (change.cloudCommitted === true && job.state === 'FENCED') job.state = 'CLOUD_COMMITTED';
    if (change.physicalAcknowledged) {
      if (job.state !== 'CLOUD_COMMITTED' || !Object.hasOwn(job.physical, change.physicalAcknowledged)) throw new Error('Invalid removal acknowledgement');
      job.physical[change.physicalAcknowledged] = 'REMOVAL_ACKNOWLEDGED';
      if (change.removalKind === 'local_provider_detachment') job.providerDetachments = (job.providerDetachments || 0) + 1;
    }
    if (change.purge === true) areaDeletion.purge(candidate, operationId);
    if (change.complete === true) {
      if (job.state !== 'LOCAL_PURGED') throw new Error('Local purge is incomplete');
      candidate.deletionLedger.jobs[operationId] = { version: 1, operationId, state: 'COMPLETE',
        digest: job.digest, cloudDigest: job.cloudDigest, fenceDigest: job.fenceDigest,
        providerDetachments: job.providerDetachments || 0 };
    }
    candidate.deletionLedger.revision += 1;
    const next = clone(candidate.deletionLedger);
    await writeBytesAtomically(this.deletionLedgerFile, Buffer.from(JSON.stringify(next)), { mode: 0o600 });
    this.durableDeletionLedger = next;
    this.state = candidate;
    await this.persist();
    return this.areaDeletionJob(operationId);
  }

  async assignLogicalDevices(physicalId, input) {
    const ids = await this.commit(state => logicalDevices.assignInState(state, String(physicalId), input).map(child => child.id));
    return ids.map(id => this.getManagedDevice(id));
  }

  async suppressLogicalDevice(id) {
    return this.commit(state => logicalDevices.suppressInState(state, String(id)));
  }

  retainedLogicalRemoval(id, ownerMembershipId) {
    const child = logicalDevices.registry(this.state).children[String(id)];
    if (!child) return null;
    const parent = this.state.devices[child.physicalDeviceId];
    if (!parent) {
      if (child.privateErased === true) return null;
      throw new Error('Private logical cleanup is missing its retained parent context');
    }
    const owner = String(parent?.tenantOwnerMembershipId || parent?.metadata?.tenantOwnerMembershipId || '');
    if (!owner || owner !== String(ownerMembershipId)) throw new Error('Private logical owner changed');
    const siblings = Object.values(logicalDevices.registry(this.state).children)
      .filter(row => row.physicalDeviceId === child.physicalDeviceId && row.id !== id && row.privateErased !== true);
    let unproven = false;
    try {
      const manifest = logicalDevices.channelManifest(parent);
      unproven = manifest.unresolvedSourceIds.length > 0 || manifest.channels.some(channel =>
        !Object.values(logicalDevices.registry(this.state).children).some(row =>
          row.physicalDeviceId === parent.id && row.channelKey === channel.channelKey));
    } catch { unproven = true; }
    return { child: clone(child), parent: clone(parent), shared: siblings.length > 0 || unproven };
  }

  async purgePrivateLogicalDevice(id, ownerMembershipId) {
    const removal = this.retainedLogicalRemoval(id, ownerMembershipId);
    if (!removal) return;
    await this.commit(state => {
      const child = logicalDevices.registry(state).children[id];
      logicalDevices.suppressInState(state, id);
      areaDeletion.purgeReferences(state, new Set([id, ...child.sourceEntityIds]));
      delete state.platform.devicePolicies[id];
      delete state.platform.pendingPropertyDevicePolicies?.[id];
      state.logicalDevices.children[id] = { id, physicalDeviceId: child.physicalDeviceId,
        channelKey: child.channelKey, channelGeneration: child.channelGeneration,
        sourceEntityIds: child.sourceEntityIds, suppressed: true, privateErased: true };
    });
  }

  async activateLogicalDevicePolicies(policies) {
    return this.commit(state => {
      const next = { ...(state.platform.devicePolicies || {}), ...clone(policies) };
      const result = logicalDevices.applyLogicalPolicies(state, next);
      if (result.pending.some(id => Object.hasOwn(policies, id))) {
        throw Object.assign(new Error('The physical channel inventory changed before activation'), { code: 'logical_manifest_changed' });
      }
      state.platform.devicePolicies = next;
      for (const [id, policy] of Object.entries(policies)) {
        if (policy.managementClass === 'PROPERTY_DEVICE') {
          state.platform.pendingPropertyDevicePolicies = { ...(state.platform.pendingPropertyDevicePolicies || {}), [id]: clone(policy) };
        }
      }
      return Object.keys(policies);
    });
  }

  getDevice(id) {
    const requested = String(id || "");
    if (requested.startsWith('logical:v1:')) return logicalDevices.projectChild(this.state, requested);
    const resolved = this.state.aliases?.[requested] || requested;
    const device = this.state.devices[resolved] || Object.values(this.state.devices).find((candidate) => String(candidate.metadata?.friendly_name || "") === requested || String(candidate.protocolIdentity?.ieeeAddress || "") === requested);
    if (!device) return null;
    const result = clone(device);
    // Keep pre-capability friendly-name entity lookups working for existing
    // clients without persisting duplicate entity records.
    if (result.entities && Array.isArray(result.legacyIds)) {
      for (const legacyId of result.legacyIds) {
        for (const entity of Object.values(result.entities)) {
          if (!entity || !String(entity.id || "").startsWith(`${result.id}:`)) continue;
          const suffix = String(entity.id).slice(`${result.id}:`.length);
          const legacySuffix = suffix.startsWith("0:") ? suffix.slice(2) : suffix;
          Object.defineProperty(result.entities, `${legacyId}:${legacySuffix}`, { value: entity, enumerable: false, configurable: true });
        }
      }
    }
    return result;
  }

  async upsertDevice(device, options = {}) {
    if (!device || !device.id) throw new Error("device.id is required");
    const id = String(device.id);
    if (Object.hasOwn(options, 'expectedDevicePolicy')) {
      if (!isDeepStrictEqual(this.state.platform?.devicePolicies?.[id] || null, options.expectedDevicePolicy)
        || areaDeletion.blocked(this.state, 'devices', id) || areaDeletion.blocked(this.state, 'areas', device.areaId))
        throw Object.assign(new Error('The canonical device policy changed before registration could finish'),
          { code:'commissioning_revision_conflict', statusCode:409, reason:'registration_policy_changed' });
    }
    const before = this.snapshot();
    try {
    const existing = this.state.devices[id] || {};
    const protectedControlIds = new Set(options.protectedControlIds || []);
    const declaredByProperty = new Map();
    for (const [canonicalId, raw] of Object.entries(device.entities || {})) {
      const entity = raw && typeof raw === "object" ? raw : { stateKey: raw };
      const property = String(entity.stateKey || entity.binding?.property || entity.logicalKey || "");
      if (property) declaredByProperty.set(property, [...(declaredByProperty.get(property) || []), [canonicalId, entity]]);
    }
    const durableReferenceCollections = [
      this.state.automations, this.state.automationTriggers, this.state.automationActions,
      this.state.automationExecutions, this.state.automationIdempotency, this.state.legacyAutomations,
      this.state.remoteBindings,
    ];
    for (const [entityId, entity] of Object.entries(existing.entities || {})) {
      const property = String(entity?.stateKey || "");
      const declared = declaredByProperty.get(property) || [];
      const endpoints = declared.map(([, row]) => String(row.endpointId || row.expose?.endpoint || row.binding?.endpoint || "0"));
      const exactGeneratedFallback = entityId === `${id}:${property}`
        && String(entity?.sourceId || "") === entityId
        && String(entity?.endpointId || "0") === "0"
        && String(entity?.logicalKey || property) === property
        && !entity?.binding && !entity?.converter && !entity?.expose
        && entity?.capability?.writable === false
        && entity?.capability?.controlId === nativeControlId(id, "0", property);
      if (!exactGeneratedFallback || declared.length === 0 || endpoints.includes("0")) continue;
      const controlId = String(entity?.capability?.controlId || "");
      const references = new Set([controlId, entityId].filter(Boolean));
      if (durableReferenceCollections.some((collection) => containsReferenceKeyOrValue(collection, references))) {
        protectedControlIds.add(controlId);
      }
    }
    const next = {
      ...existing,
      ...clone(device),
      id,
      haDeviceId: String(device.haDeviceId || existing.haDeviceId || `device_${crypto.createHash("sha256").update(`${device.protocol || existing.protocol || "device"}:${id}`).digest("hex").slice(0, 20)}`),
      name: String(device.name || existing.name || id),
      protocol: String(device.protocol || existing.protocol || "unknown"),
      capabilitySchemaVersion: 1,
      protocolIdentity: clone(device.protocolIdentity || existing.protocolIdentity || inferProtocolIdentity(device, id)),
      infrastructure: device.infrastructure === undefined ? Boolean(existing.infrastructure) : Boolean(device.infrastructure),
      legacyIds: [...new Set([...(existing.legacyIds || []), ...(device.legacyIds || [])].map(String))],
      definition: { ...(existing.definition || {}), ...(device.definition || {}) },
      state: { ...(existing.state || {}), ...(device.state || {}) },
      metadata: { ...(existing.metadata || {}), ...(device.metadata || {}) },
      labels: normalizeIds(device.labels === undefined ? existing.labels : device.labels),
      labelIds: normalizeIds(device.labelIds === undefined ? (existing.labelIds || existing.labels) : device.labelIds),
      areaId: device.areaId === undefined ? (existing.areaId || null) : (device.areaId ? String(device.areaId) : null),
      entities: mergeEntities(existing.entities, device.entities, id, { ...(existing.state || {}), ...(device.state || {}) }, {
        ...options,
        sourceGeneration: this.syncSourceGeneration,
        protectedControlIds,
        reportedStateKeys: options.reportedStateKeys || Object.keys(device.state || {}),
        adapterReport: Array.isArray(options.reportedStateKeys),
      }),
      available: device.available === undefined ? existing.available !== false : Boolean(device.available),
      updatedAt: new Date().toISOString(),
    };
    // Assigned only by the Store. Re-pairing the same radio identity cannot
    // inherit proof or late callbacks from a removed device lifecycle.
    next.stateEvidenceLifecycleId = existing.stateEvidenceLifecycleId || crypto.randomUUID();
    next.setup = normalizeSetup(device.setup || existing.setup, { status: "needs_setup", reason: "area_and_label_required" });
    const canonicalRestoreRevision = options.canonicalPropertyRestore === true && !existing.id
      && this.state.platform?.devicePolicies?.[id]?.managementClass === "PROPERTY_DEVICE"
      && this.state.platform?.devicePolicies?.[id]?.ownerMembershipId == null
      && ["INSTALLED", "VIEW_ONLY"].includes(String(this.state.platform.devicePolicies[id].lifecycle || ""))
      && Number.isSafeInteger(Number(options.canonicalDescriptorRevision))
      && Number(options.canonicalDescriptorRevision) === Number(this.state.platform.devicePolicies[id].descriptorRevision)
      && /^[a-f0-9]{64}$/i.test(String(this.state.platform.devicePolicies[id].descriptorDigest || ""))
      ? Number(options.canonicalDescriptorRevision) : null;
    const previousPresentation = existing.presentation || (canonicalRestoreRevision ? {
      descriptorRevision: canonicalRestoreRevision,
      sourceFingerprint: sourceFingerprint(next),
    } : null);
    // Value typing is universal, not gated by property analytics enrollment.
    // The synthetic validation scope is internal only and grants no API access.
    const validationArea = String(next.areaId || 'state-validation');
    const validationPolicy = options.devicePolicy || this.state.platform?.devicePolicies?.[id];
    const privateOwner = validationPolicy?.managementClass === 'TENANT_DEVICE'
      ? validationPolicy.ownerMembershipId : next.tenantOwnerMembershipId;
    const validationDevice = { ...next, areaId: validationArea,
      ...(privateOwner ? { managementClass: 'tenant_device', tenantOwnerMembershipId: privateOwner } : {}) };
    const retainedControls = serializeDevice({ device: validationDevice, homeId: String(this.state.platform?.homeId || 'state-validation'),
      homeMembershipId: String(privateOwner || 'state-validation'), role: 'TENANT', areaIds: [validationArea],
      surfaces: Object.values(next.entities || {}).slice(0, 64).map((entity, index) => ({ id: `state-validation-${index}`,
        sourceEntityIds: [entity.id], name: entity.name || 'Reported value' })),
      revision: Number(validationDevice.presentation?.descriptorRevision || 1) })?.controls || [];
    for (const entity of Object.values(next.entities || {})) {
      const prior = Object.values(existing.entities || {}).find(item => item.id === entity.id);
      const retainedControl = retainedControls.find(item => item.controlId === entity.capability?.controlId);
      if (entity.lastReported && entity.sourceObservedAt && entity.sourceObservedAt !== prior?.sourceObservedAt
        && retainedControl && scalarFor(retainedControl, entity.lastReported.value) === null) {
        entity.lastReported = prior?.lastReported || null;
        entity.sourceObservedAt = null; entity.sourceReceivedAt = null; entity.sourceKey = null;
        entity.admittedEvidence = { quality: 'unknown', observedAt: null, validUntil: null, policyRevision: 3 };
      }
      if (['matter', 'hive', 'google_nest'].includes(next.protocol) && !entity.sourceObservedAt) {
        const sourceKey = exactSource(next, entity, {
          controlId: entity.capability?.controlId, semanticRole: entity.capability?.semanticRole,
        }, this.syncSourceGeneration).sourceKey;
        const oldSnapshot = prior?.integrationSnapshot;
        // Retain provider-supplied values without pretending snapshot receipt is
        // a physical report time. A changed binding cannot inherit old values.
        entity.integrationSnapshot = oldSnapshot && oldSnapshot.sourceKey !== sourceKey && isDeepStrictEqual(entity.state, prior?.state)
          ? null : { value: currentEntityValue(entity) === undefined ? null : clone(currentEntityValue(entity)), observedAt: null, receivedAt: null,
            sourceKey, sourceGeneration: this.syncSourceGeneration, provenance: 'integration_snapshot' };
      }
      if (entity.lastReported && entity.sourceObservedAt && entity.sourceObservedAt !== prior?.sourceObservedAt) {
        entity.lastReported.sourceKey = exactSource(next, entity, {
          controlId: entity.capability?.controlId, semanticRole: entity.capability?.semanticRole,
        }, this.syncSourceGeneration).sourceKey;
        entity.sourceKey = entity.lastReported.sourceKey;
      }
    }
    // A newly received sample can establish a wider descriptor ceiling only
    // using the exact checked proof. Existing samples retain their frozen deadline.
    const priorControls = nativeSyncControlCatalogProjection(this.state, next)?.controls || [];
    for (const entity of Object.values(next.entities || {})) {
      const prior = Object.values(existing.entities || {}).find(item => item.id === entity.id);
      if (!entity.sourceObservedAt || entity.sourceObservedAt === prior?.sourceObservedAt) continue;
      const control = priorControls.find(item => item.controlId === entity.capability?.controlId);
      if (!control) continue;
      const timingProof = resolveStateEvidence({ device: next, control: { ...control, maxStateValiditySeconds: 65595 },
        entity: { ...entity, admittedEvidence: undefined, sourceValidUntil: new Date(Date.parse(entity.sourceObservedAt) + 65595000).toISOString(),
          lastReported: entity.lastReported ? { ...entity.lastReported, validUntil: new Date(Date.parse(entity.sourceObservedAt) + 65595000).toISOString() } : null },
        records: this.state.observationPolicy?.records || {}, sourceGeneration: this.syncSourceGeneration,
        authorityValid: true, clockTrusted: this.isUsageClockTrusted(Number.isSafeInteger(options.nowMs) ? options.nowMs : Date.now()),
        runtimeSessionId: this.observationSessionId, now: Number.isSafeInteger(options.nowMs) ? options.nowMs : Date.now() });
      if (timingProof.quality === 'fresh') entity.stateEvidenceTiming = { version: 2,
        maximumReportInterval: Math.round((Date.parse(timingProof.validUntil) - Date.parse(entity.sourceObservedAt)) / 1000) - 60 };
      if (entity.lastReported) entity.lastReported.sourceKey = exactSource(next, entity, control, this.syncSourceGeneration).sourceKey;
    }
    next.presentation = buildPresentation({ ...next, presentation: previousPresentation });
    freezeObservationDeadlines(existing, next);
    const observationNow = Number.isSafeInteger(options.nowMs) ? options.nowMs : Date.now();
    const admissionControls = nativeSyncControlCatalogProjection(this.state, next)?.controls || [];
    // Admit only a newly received genuine observation. Later proof or upload time cannot
    // retrospectively lengthen/promote it; the frozen admission survives original-hour replay.
    for (const entity of Object.values(next.entities || {})) {
      const previous = Object.values(existing.entities || {}).find(item => item.id === entity.id);
      if (next.available === false || next.online === false || next.availability === 'offline') {
        entity.admittedEvidence = { quality: 'unavailable', observedAt: entity.sourceObservedAt || null,
          validUntil: null, policyRevision: 3 };
        continue;
      }
      if (!entity.sourceObservedAt || previous?.sourceObservedAt === entity.sourceObservedAt) continue;
      const control = admissionControls.find(item => item.controlId === entity.capability?.controlId);
      if (!control) { entity.admittedEvidence = null; continue; }
      const admitted = resolveStateEvidence({ device: next, control, entity: { ...entity, admittedEvidence: undefined },
        records: this.state.observationPolicy?.records || {}, sourceGeneration: this.syncSourceGeneration,
        authorityValid: true, clockTrusted: this.isUsageClockTrusted(observationNow), runtimeSessionId: this.observationSessionId, now: observationNow });
      entity.admittedEvidence = { quality: admitted.quality, value: admitted.value,
        observedAt: entity.sourceObservedAt, validUntil: admitted.validUntil, sourceGeneration: this.syncSourceGeneration,
        controlId: entity.capability?.controlId, sourceKey: admitted.lastReported?.sourceKey || null,
        guaranteeId: admitted.evidence.guaranteeId, status: admitted.evidence.status, policyRevision: 3 };
    }
    if (options.devicePolicy && typeof options.devicePolicy === "object" && !Array.isArray(options.devicePolicy)) {
      this.state.platform = this.state.platform || initialState().platform;
      this.state.platform.devicePolicies = { ...(this.state.platform.devicePolicies || {}), [id]: clone(options.devicePolicy) };
      if (options.devicePolicy.managementClass === "PROPERTY_DEVICE") {
        this.state.platform.pendingPropertyDevicePolicies = { ...(this.state.platform.pendingPropertyDevicePolicies || {}), [id]: clone(options.devicePolicy) };
      }
    }
    const areaChanged = Boolean(existing.id) && String(existing.areaId || "") !== String(next.areaId || "");
    if (areaChanged && this.state.syncUsage?.dailyAnalytics?.active)
      this.state.syncUsage.dailyAnalytics.assignmentEpochs[id] = new Date(Math.floor(observationNow / 1000) * 1000).toISOString();
    if (!existing.id && this.state.syncUsage?.dailyAnalytics?.active) {
      this.state.syncUsage.dailyAnalytics.assignmentEpochs[id] = new Date(Math.floor(observationNow / 1000) * 1000).toISOString();
    }
    if (areaChanged && existing.areaId) {
      const usage = this.state.syncUsage = initialUsageState(this.state.syncUsage);
      // Usage is recorded in integer seconds. Floor the assignment boundary
      // to that same precision so the serialized interval can never extend
      // past a millisecond-precision Area move.
      const assignmentEndMs = Math.floor(observationNow / 1000) * 1000;
      dailyAnalytics.endDevice(usage, id, assignmentEndMs);
      if (usage.dailyAnalytics) usage.dailyAnalytics.assignmentEpochs[id] = new Date(assignmentEndMs).toISOString();
      const ended = endUsageAssignment(usage, { osDeviceId: id, osAreaId: String(existing.areaId), endedAtMs: assignmentEndMs });
      this.state.syncUsage = ended.state;
      for (const key of ended.changedBuckets) queueUsageBucket(this.state, key, assignmentEndMs);
    }
    const admissionState = { ...this.state, devices: { ...this.state.devices, [id]: next } };
    const suppressedSources = new Set([...logicalDevices.suppressedSourceIds(this.state, id),
      ...Object.keys(next.entities || {}).filter(sourceId => areaDeletion.blocked(this.state, 'devices', id)
        || areaDeletion.blocked(this.state, 'sources', sourceId))]);
    for (const sourceId of suppressedSources) {
      if (areaDeletion.recommissionedSource(admissionState, id, sourceId)) continue;
      const source = next.entities?.[sourceId];
      if (!source) continue;
      if (source.stateKey) delete next.state[source.stateKey];
      for (const key of ['state', 'lastReported', 'lastReportedAt', 'lastChanged', 'sourceObservedAt',
        'sourceReceivedAt', 'admittedEvidence', 'pendingState', 'pendingValue']) delete source[key];
    }
    this.state.devices[id] = next;
    if (logicalDevices.registry(this.state).parents[id]) {
      next.areaId = null;
      next.metadata.areaId = null;
      next.setup = { ...next.setup, status: 'needs_setup', reason: 'logical_channels_managed_separately' };
    }
    const devicePolicy = this.state.platform?.devicePolicies?.[id];
    const previousProjection = existing.id ? nativeSyncDeviceProjection(existing, devicePolicy) : null;
    const syncProjection = nativeSyncDeviceProjection(next, devicePolicy);
    let syncEnqueued = false;
    if (!logicalDevices.registry(this.state).parents[id] && this.state.platform?.devicePolicies?.[id] && (!previousProjection || JSON.stringify(previousProjection) !== JSON.stringify(syncProjection)
      || JSON.stringify(nativeSyncControlCatalogProjection(this.state, existing)?.controls || []) !== JSON.stringify(nativeSyncControlCatalogProjection(this.state, next)?.controls || []))) {
      enqueueNativeDeviceSync(this.state, existing.id ? existing : null, next, { critical: !previousProjection, now: observationNow });
      syncEnqueued = true;
    }
    // Readings under an untrusted clock never enter history; once trusted again, readings stamped
    // before that moment are ignored (their times were guessed).
    const historyClockTrusted = this.isUsageClockTrusted(observationNow);
    const ignoreThroughMs = Math.max(areaChanged ? observationNow : -1,
      this.usageClockTrustedSinceMs === null ? -1 : this.usageClockTrustedSinceMs - 1);
    let durableSyncMutation = recordDeviceSyncObservations(this.state, next, observationNow, {
      ...(ignoreThroughMs >= 0 ? { ignoreThroughMs } : {}),
      sourceGeneration: historyClockTrusted ? this.syncSourceGeneration : null,
    });
    for (const child of Object.values(logicalDevices.registry(this.state).children)
      .filter(row => row.physicalDeviceId === id).map(row => logicalDevices.projectChild(this.state, row.id)).filter(Boolean)) {
      const prior = logicalDevices.projectChild(before, child.id);
      const policy = this.state.platform?.devicePolicies?.[child.id];
      const descriptorChanged = !prior || prior.presentation?.sourceFingerprint !== child.presentation?.sourceFingerprint;
      const batteryChanged = prior?.batteryReading?.observedAt !== child.batteryReading?.observedAt;
      if (policy?.managementClass === 'PROPERTY_DEVICE' && (descriptorChanged || batteryChanged)) {
        enqueueNativeDeviceSync(this.state, prior, child, { now: observationNow, critical: descriptorChanged });
        syncEnqueued = true;
      }
      durableSyncMutation = recordDeviceSyncObservations(this.state, child, observationNow, {
        ...(ignoreThroughMs >= 0 ? { ignoreThroughMs } : {}),
        sourceGeneration: historyClockTrusted ? this.syncSourceGeneration : null,
      }) || durableSyncMutation;
    }
    for (const legacyId of this.state.devices[id].legacyIds) this.state.aliases[String(legacyId)] = id;
    if (device.metadata?.friendly_name && String(device.metadata.friendly_name) !== id) this.state.aliases[String(device.metadata.friendly_name)] = id;
    // Routine bridge state and local diagnostics may share a deferred write.
    // Durable sync/analytics mutations, Area changes, and policy changes must
    // be on disk before this update resolves.
    if (options.deferPersist === true && !syncEnqueued && !areaChanged && !options.devicePolicy && !durableSyncMutation) {
      this.schedulePersist();
      return this.getDevice(id);
    }
    await this.persist();
    return this.getDevice(id);
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  async migrateDeviceIdentity(fromId, toId, patch = {}) {
    const sourceId = this.state.aliases?.[String(fromId)] || String(fromId);
    const targetId = String(toId || "").trim();
    if (!targetId) throw new Error("target device ID is required");
    if (sourceId === targetId) return this.upsertDevice({ ...patch, id: targetId });
    const source = this.state.devices[sourceId];
    if (!source) return this.upsertDevice({ ...patch, id: targetId });
    const before = this.snapshot();
    if (this.state.platform?.devicePolicies?.[sourceId]) enqueueSyncEventInState(this.state, "device.tombstone", sourceId, { osDeviceId: sourceId.slice(0, 160), removedAt: new Date().toISOString(), replacementOsDeviceId: targetId.slice(0, 160) }, { critical: true });
    const target = this.state.devices[targetId] || {};
    const aliases = { ...(this.state.aliases || {}), [sourceId]: targetId };
    const migratedEntities = {};
    for (const [oldKey, oldEntity] of Object.entries(source.entities || {})) {
      const endpointId = String(oldEntity?.endpointId || "0");
      const logicalKey = String(oldEntity?.logicalKey || oldEntity?.stateKey || oldKey.split(":").pop());
      const nextKey = `${targetId}:${endpointId}:${logicalKey}`;
      migratedEntities[nextKey] = { ...clone(oldEntity), id: nextKey, sourceId: nextKey, deviceId: targetId, endpointId, logicalKey };
      aliases[oldKey] = nextKey;
      if (oldEntity?.id) aliases[String(oldEntity.id)] = nextKey;
    }
    const incomingEntities = { ...migratedEntities, ...(patch.entities || {}) };
    delete this.state.devices[sourceId];
    this.state.devices[targetId] = {
      ...source,
      ...target,
      ...clone(patch),
      id: targetId,
      legacyIds: [...new Set([...(source.legacyIds || []), ...(target.legacyIds || []), sourceId, ...(patch.legacyIds || [])].map(String))],
      protocolIdentity: clone(patch.protocolIdentity || target.protocolIdentity || source.protocolIdentity || inferProtocolIdentity(patch, targetId)),
      entities: mergeEntities(target.entities, incomingEntities, targetId, { ...(source.state || {}), ...(target.state || {}), ...(patch.state || {}) }),
      state: { ...(source.state || {}), ...(target.state || {}), ...(patch.state || {}) },
      metadata: { ...(source.metadata || {}), ...(target.metadata || {}), ...(patch.metadata || {}) },
      updatedAt: new Date().toISOString(),
    };
    this.state.devices[targetId].setup = normalizeSetup(this.state.devices[targetId].setup, { status: "needs_setup", reason: "area_and_label_required" });
    this.state.devices[targetId].presentation = buildPresentation(this.state.devices[targetId]);
    if (this.state.platform?.devicePolicies?.[targetId]) enqueueNativeDeviceSync(this.state, target, this.state.devices[targetId], { critical: true });
    this.state.aliases = aliases;
    this.updateHeatingDemandControllerDeviceReferences(sourceId, targetId);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getDevice(targetId);
  }

  async updateDeviceState(id, state, extra = {}) {
    const { sourceObservedAtByStateKey, sourceReceivedAtByStateKey, sourceLifetimeSecondsByStateKey, reportedEndpointId, reportedStateKeys, nowMs, deferPersist, ...deviceExtra } = extra;
    const existing = this.state.devices[id] || {
      id,
      name: id,
      protocol: deviceExtra.protocol || "unknown",
      state: {},
      metadata: {},
      available: true,
    };
    return this.upsertDevice({
      ...existing,
      ...deviceExtra,
      id,
      state: { ...(existing.state || {}), ...(state || {}) },
      updatedAt: new Date().toISOString(),
    }, {
      sourceObservedAtByStateKey,
      sourceReceivedAtByStateKey,
      sourceLifetimeSecondsByStateKey,
      reportedEndpointId,
      reportedStateKeys: reportedStateKeys || Object.keys(state || {}),
      requireExplicitObservation: true,
      deferPersist: deferPersist === true,
      ...(Number.isSafeInteger(nowMs) ? { nowMs } : {}),
    });
  }

  async deleteDevice(id) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const device = this.state.devices[resolvedId];
    const existed = Boolean(device);
    if (!existed) return false;
    const before = this.snapshot();
    this.removeDeviceFromState(id);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return existed;
  }

  /**
   * While a Zigbee device joins, Zigbee2MQTT's first messages can create a bare record named only by the radio address, before the
   * interviewed device exists under its canonical id. Once the interviewed record exists, the bare one is a duplicate of the same
   * physical device: drop it, keep an alias to the real one. Only an untouched placeholder is ever dropped: no cloud policy, no
   * interview, no area, no controls, and never the canonical record itself. Returns whether anything was removed.
   */
  async discardPlaceholderDuplicates(canonicalId) {
    const canonical = this.state.devices[String(canonicalId)];
    const ieee = String(canonical?.protocolIdentity?.ieeeAddress || canonical?.metadata?.ieee_address || "");
    if (!canonical || !ieee || canonical.interviewStatus !== "successful") return false;
    const stale = Object.entries(this.state.devices).filter(([key, device]) => key !== canonical.id
      && String(device?.protocolIdentity?.ieeeAddress || "") === ieee
      && String(device?.protocol || "").toLowerCase() === "zigbee"
      && !device.interviewStatus && !device.metadata?.model && !device.areaId
      && Object.keys(device.entities || {}).length === 0
      && device.setup?.status === "needs_setup"
      && !this.state.platform?.devicePolicies?.[key]).map(([key]) => key);
    if (!stale.length) return false;
    const before = this.snapshot();
    for (const key of stale) {
      delete this.state.devices[key];
      this.state.aliases = { ...(this.state.aliases || {}), [key]: canonical.id };
      for (const [name, session] of Object.entries(this.state.pairingSessions || {})) {
        if (Array.isArray(session?.found)) this.state.pairingSessions[name] = { ...session, found: session.found.filter((id) => id !== key) };
      }
    }
    try { await this.persist(); } catch (error) { this.restoreSnapshot(before, error); throw error; }
    return true;
  }

  removeDeviceFromState(id) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const device = this.state.devices[resolvedId];
    if (!device) return false;
    if (this.state.platform?.devicePolicies?.[resolvedId]) enqueueSyncEventInState(this.state, "device.tombstone", resolvedId, { osDeviceId: String(resolvedId).slice(0, 160), removedAt: new Date().toISOString() }, { critical: true });
    const references = new Set([String(id), resolvedId, device.haDeviceId, device.metadata?.friendly_name, device.metadata?.friendlyName, device.metadata?.ieee_address, device.metadata?.ieee, device.metadata?.resource_name, device.protocolIdentity?.ieeeAddress, device.protocolIdentity?.nodeId, device.protocolIdentity?.resourceName, ...(device.legacyIds || [])].filter(Boolean).map(String));
    for (const [entityId, entity] of Object.entries(device.entities || {})) {
      references.add(String(entityId));
      if (entity?.id) references.add(String(entity.id));
      if (entity?.entityId) references.add(String(entity.entityId));
      if (entity?.haEntityId) references.add(String(entity.haEntityId));
    }
    const before = this.snapshot();
    delete this.state.devices[resolvedId];
    for (const [key, record] of Object.entries(this.state.observationPolicy?.records || {})) {
      if (record.deviceId === resolvedId) delete this.state.observationPolicy.records[key];
    }
    for (const [alias, target] of Object.entries(this.state.aliases || {})) {
      if (references.has(String(alias)) || references.has(String(target))) delete this.state.aliases[alias];
    }
    this.state.states = Object.fromEntries(Object.entries(this.state.states || {}).filter(([key, value]) => !references.has(String(key)) && !containsReference(value, references)));
    this.state.events = (this.state.events || []).filter((event) => !containsReference(event, references));
    this.state.remoteBindings = Object.fromEntries(Object.entries(this.state.remoteBindings || {}).filter(([, binding]) => !containsReference(binding, references)));
    this.state.legacyAutomations = Object.fromEntries(Object.entries(this.state.legacyAutomations || {}).filter(([, automation]) => !containsReference(automation, references)));
    this.updateHeatingDemandControllerDeviceReferences(resolvedId, null);
    if (this.state.heatingUsage && typeof this.state.heatingUsage === "object") {
      this.state.heatingUsage.entities = Object.fromEntries(Object.entries(this.state.heatingUsage.entities || {}).filter(([, entry]) => !containsReference(entry, references)));
      if (this.state.heatingUsage.config?.boilerBandsByEntityId) this.state.heatingUsage.config.boilerBandsByEntityId = Object.fromEntries(Object.entries(this.state.heatingUsage.config.boilerBandsByEntityId).filter(([key, value]) => !references.has(String(key)) && !containsReference(value, references)));
      this.state.heatingUsage.intervals = (this.state.heatingUsage.intervals || []).filter((entry) => !containsReference(entry, references));
      this.state.heatingUsage.totals = Object.fromEntries(Object.entries(this.state.heatingUsage.totals || {}).filter(([key, value]) => !references.has(String(key)) && !containsReference(value, references)));
    }
    // Keep electric tombstones until the platform acknowledges the final
    // segment. Removing them here would lose the last interval whenever a
    // device is unpaired before the next signed heartbeat.
    this.state.pairingSessions = Object.fromEntries(Object.entries(this.state.pairingSessions || {}).filter(([, session]) => !containsReference(session, references)));
    return true;
  }

  async deleteDevicesByProtocol(protocol) {
    const requested = String(protocol || "").trim().toLowerCase();
    if (!requested) return [];
    const ids = Object.values(this.state.devices || {})
      .filter((device) => String(device.protocol || "").toLowerCase() === requested)
      .map((device) => String(device.id));
    if (!ids.length) return [];
    const before = this.snapshot();
    try {
      ids.forEach((id) => this.removeDeviceFromState(id));
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return ids;
  }

  listAreas() {
    return Object.values(this.state.areas).filter(area => !areaDeletion.blocked(this.state, 'areas', area.id)).map(clone).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  getArea(id) {
    if (areaDeletion.blocked(this.state, 'areas', id)) return null;
    const area = this.state.areas[id];
    return area ? clone(area) : null;
  }

  async saveArea(input, id = crypto.randomUUID()) {
    if (!input || !String(input.name || "").trim()) throw new Error("area name is required");
    const before = this.snapshot();
    const existing = this.state.areas[id] || {};
    const area = {
      ...existing,
      id,
      name: String(input.name).trim(),
      icon: String(input.icon || existing.icon || "room").trim(),
      updatedAt: new Date().toISOString(),
    };
    this.state.areas[id] = area;
    if (!existing.id || String(existing.name || "") !== area.name || String(existing.icon || "") !== area.icon) {
      enqueueSyncEventInState(this.state, "area.upsert", String(id), { osAreaId: String(id).slice(0, 160), name: area.name.slice(0, 160), icon: area.icon.slice(0, 40) }, { critical: !existing.id });
    }
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(area);
  }

  findAreaByName(name) {
    const needle = String(name || "").trim().toLocaleLowerCase();
    if (!needle) return null;
    return this.listAreas().find((area) => String(area.name || "").trim().toLocaleLowerCase() === needle) || null;
  }

  async ensureAreaByName(name, options = {}) {
    const requestedName = String(name || "").trim();
    if (!requestedName) throw new Error("area name is required");
    const existing = this.findAreaByName(requestedName);
    if (existing) return { area: existing, created: false };
    const area = await this.saveArea({ name: requestedName, icon: options.icon }, options.id || crypto.randomUUID());
    return { area, created: true };
  }

  async removeArea(id) {
    const areaId = String(id || "");
    const area = this.state.areas[areaId];
    if (!area) return { removed: false, areaId, deviceAssignmentsCleared: 0, entityAssignmentsCleared: 0 };
    const before = this.snapshot();
    enqueueSyncEventInState(this.state, "area.tombstone", areaId, { osAreaId: areaId.slice(0, 160), removedAt: new Date().toISOString() }, { critical: true });
    let deviceAssignmentsCleared = 0;
    let entityAssignmentsCleared = 0;
    delete this.state.areas[areaId];
    for (const device of Object.values(this.state.devices)) {
      const previousDevice = clone(device);
      const inheritedAreaAssignment = device.areaId === areaId;
      if (device.areaId === areaId) {
        device.areaId = null;
        deviceAssignmentsCleared += 1;
      }
      for (const entity of Object.values(device.entities || {})) {
        if (entity && (entity.areaId === areaId || (inheritedAreaAssignment && entity.areaId === undefined))) {
          entity.areaId = null;
          entityAssignmentsCleared += 1;
        }
      }
      if (device.setup?.status === "ready" && device.areaId === null) {
        device.setup = normalizeSetup(device.setup, { status: "needs_setup", reason: "area_and_label_required" });
        device.setup.status = "needs_setup";
        device.setup.completedAt = null;
        device.setup.updatedAt = new Date().toISOString();
        device.setup.reason = "area_and_label_required";
        device.presentation = buildPresentation(device);
      }
      if (inheritedAreaAssignment) enqueueNativeDeviceSync(this.state, previousDevice, device);
    }
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return { removed: true, areaId, areaName: area.name, deviceAssignmentsCleared, entityAssignmentsCleared };
  }

  async deleteArea(id) {
    return (await this.removeArea(id)).removed;
  }

  listLabels() {
    return Object.values(this.state.labels).map(clone).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  getLabel(id) {
    const label = this.state.labels[id];
    return label ? clone(label) : null;
  }

  async saveLabel(input, id = crypto.randomUUID()) {
    if (!input || !String(input.name || "").trim()) throw new Error("label name is required");
    if (!input.id && !Object.prototype.hasOwnProperty.call(this.state.labels, id)) {
      const normalized = String(input.name).trim().replace(/\s+/g, " ").toLowerCase();
      const duplicate = Object.values(this.state.labels).find((label) => String(label.name || "").trim().replace(/\s+/g, " ").toLowerCase() === normalized);
      if (duplicate) return clone(duplicate);
    }
    const before = this.snapshot();
    const existing = this.state.labels[id] || {};
    const label = {
      ...existing,
      id,
      name: String(input.name).trim(),
      color: String(input.color || existing.color || "teal").trim(),
      updatedAt: new Date().toISOString(),
    };
    this.state.labels[id] = label;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(label);
  }

  async deleteLabel(id) {
    const existed = Boolean(this.state.labels[id]);
    if (!existed) return false;
    const before = this.snapshot();
    delete this.state.labels[id];
    for (const device of Object.values(this.state.devices)) {
      device.labels = normalizeIds(device.labels).filter((labelId) => labelId !== id);
      device.labelIds = normalizeIds(device.labelIds || device.labels).filter((labelId) => labelId !== id);
      for (const entity of Object.values(device.entities || {})) {
        entity.labels = normalizeIds(entity.labels).filter((labelId) => labelId !== id);
        entity.labelIds = normalizeIds(entity.labelIds).filter((labelId) => labelId !== id);
      }
      device.presentation = buildPresentation(device);
    }
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return true;
  }

  getZigbee() {
    return clone(this.state.zigbee || { adapterPath: "", adapterName: "", adapterType: "", recommended: false });
  }

  async saveZigbee(input = {}) {
    const existing = this.state.zigbee || {};
    const before = this.snapshot();
    const adapterPath = String(input.adapterPath === undefined ? (existing.adapterPath || "") : input.adapterPath).trim();
    this.state.zigbee = {
      ...existing,
      adapterPath,
      adapterName: String(input.adapterName === undefined ? (existing.adapterName || "") : input.adapterName).trim(),
      adapterType: String(input.adapterType === undefined ? (existing.adapterType || "") : input.adapterType).trim(),
      recommended: input.recommended === undefined ? Boolean(existing.recommended) : Boolean(input.recommended),
      discoveryPrefix: String(input.discoveryPrefix === undefined ? (existing.discoveryPrefix || "dinodia-ha") : input.discoveryPrefix).trim() || "dinodia-ha",
      removedAdapterPaths: normalizeIds(input.removedAdapterPaths === undefined ? existing.removedAdapterPaths : input.removedAdapterPaths).filter((removedPath) => removedPath !== adapterPath),
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getZigbee();
  }

  async clearZigbee(adapterPath = "") {
    const before = this.snapshot();
    const existing = this.state.zigbee || {};
    const removedPath = String(adapterPath || existing.adapterPath || "").trim();
    const removedAdapterPaths = normalizeIds(existing.removedAdapterPaths);
    if (removedPath && !removedAdapterPaths.includes(removedPath)) removedAdapterPaths.push(removedPath);
    this.state.zigbee = {
      ...existing,
      adapterPath: "",
      adapterName: "",
      adapterType: "",
      recommended: false,
      removedAdapterPaths,
      updatedAt: new Date().toISOString(),
    };
    if (this.state.configEntries?.ce_zigbee) delete this.state.configEntries.ce_zigbee;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getZigbee();
  }

  async markZigbeeAdapterRemoved(adapterPath) {
    const pathValue = String(adapterPath || "").trim();
    if (!pathValue) throw new Error("adapterPath is required");
    const before = this.snapshot();
    const existing = this.state.zigbee || {};
    const removedAdapterPaths = normalizeIds(existing.removedAdapterPaths);
    if (!removedAdapterPaths.includes(pathValue)) removedAdapterPaths.push(pathValue);
    this.state.zigbee = { ...existing, removedAdapterPaths, updatedAt: new Date().toISOString() };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getZigbee();
  }

  getThread() {
    return clone(this.state.thread || { configured: false, rcpDevice: "", rcpName: "", baudRate: 460800, infraIf: "eth0", threadIf: "wpan0" });
  }

  async saveThread(input = {}) {
    const before = this.snapshot();
    const existing = this.state.thread || {};
    this.state.thread = {
      ...existing,
      configured: input.configured === undefined ? Boolean(existing.configured) : Boolean(input.configured),
      rcpDevice: String(input.rcpDevice === undefined ? (existing.rcpDevice || "") : input.rcpDevice).trim(),
      rcpName: String(input.rcpName === undefined ? (existing.rcpName || "") : input.rcpName).trim(),
      baudRate: Number(input.baudRate === undefined ? (existing.baudRate || 460800) : input.baudRate) || 460800,
      infraIf: String(input.infraIf === undefined ? (existing.infraIf || "eth0") : input.infraIf).trim() || "eth0",
      threadIf: String(input.threadIf === undefined ? (existing.threadIf || "wpan0") : input.threadIf).trim() || "wpan0",
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getThread();
  }

  async clearThread() {
    return this.saveThread({ configured: false, rcpDevice: "", rcpName: "" });
  }

  async updateDevice(id, patch = {}) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const existing = this.state.devices[resolvedId];
    if (!existing) return null;
    return this.upsertDevice({
      ...existing,
      ...patch,
      id: resolvedId,
      name: patch.name === undefined ? existing.name : String(patch.name).trim(),
      areaId: patch.areaId === undefined ? existing.areaId : (patch.areaId ? String(patch.areaId) : null),
    });
  }

  previewDeviceSetup(id, input = {}) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const existing = this.state.devices[resolvedId];
    if (!existing) return null;
    const label = String(input.labelId || input.label_id || "").trim().toLowerCase();
    const areaId = String(input.areaId || input.area_id || "").trim();
    const preview = {
      ...existing,
      name: input.name === undefined ? existing.name : String(input.name || existing.name).trim(),
      areaId: areaId || null,
      labelIds: label ? [label] : [],
      labels: label ? [label] : [],
      setup: { ...(existing.setup || {}), status: "preview" },
    };
    return buildPresentation(preview);
  }

  async completeDeviceSetup(id, input = {}) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const existing = this.state.devices[resolvedId];
    if (!existing) return null;
    if (["zigbee", "matter"].includes(existing.protocol) && (existing.interviewStatus === "pending" || !Object.keys(existing.entities || {}).length)) throw Object.assign(new Error("The device has not finished discovery yet"), { statusCode: 409, code: "interview_incomplete" });
    const areaId = String(input.areaId || input.area_id || "").trim();
    if (!areaId || !this.state.areas[areaId]) throw Object.assign(new Error("Choose a provisioned area"), { statusCode: 400, code: "invalid_area" });
    const selectedLabel = String(input.labelId || input.label_id || "").trim();
    const name = input.name === undefined ? existing.name : String(input.name || "").trim();
    if (name.length > 128) throw Object.assign(new Error("Device name is too long"), { statusCode: 400, code: "invalid_name" });
    const setup = {
      ...(existing.setup || {}),
      status: "ready",
      assignmentMode: "device_inherited_v1",
      completedAt: existing.setup?.completedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reason: null,
    };
    const updated = await this.upsertDevice({
      ...existing,
      id: resolvedId,
      name: name || existing.name || resolvedId,
      areaId,
      labelIds: selectedLabel ? [selectedLabel] : normalizeIds(existing.labelIds || existing.labels),
      labels: selectedLabel ? [selectedLabel] : normalizeIds(existing.labels || existing.labelIds),
      setup,
      presentation: null,
    });
    return updated;
  }

  async clearDeviceSetup(id) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const existing = this.state.devices[resolvedId];
    if (!existing) return null;
    return this.upsertDevice({
      ...existing,
      id: resolvedId,
      areaId: null,
      labelIds: [],
      labels: [],
      setup: { ...(existing.setup || {}), status: "needs_setup", completedAt: null, updatedAt: new Date().toISOString(), reason: "area_required" },
      presentation: null,
    });
  }

  async rebuildPresentation(id) {
    const resolvedId = this.state.aliases?.[String(id)] || String(id);
    const existing = this.state.devices[resolvedId];
    if (!existing) return null;
    const before = this.snapshot();
    existing.presentation = buildPresentation(existing);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getDevice(resolvedId);
  }

  async updateMatterCoverCommandList(deviceId, endpointId, value) {
    const resolvedDeviceId = this.state.aliases?.[String(deviceId)] || String(deviceId);
    const device = this.state.devices[resolvedDeviceId];
    if (!device || device.protocol !== 'matter') return null;
    const entities = Object.values(device.entities || {});
    const target = entities.find(entity => String(entity.binding?.endpointId) === String(endpointId)
      && String(entity.binding?.clusterId) === '258' && String(entity.binding?.attributeId) === '65529');
    if (!target) return null;
    const before = this.snapshot();
    const previousDevice = clone(device);
    const valid = Array.isArray(value) && value.length <= 128 && value.every(id => Number.isSafeInteger(id) && id >= 0 && id <= 0xffffffff);
    const allowed = { 'cover.open_cover': 0, 'cover.close_cover': 1, 'cover.stop_cover': 2, 'cover.set_cover_position': 5 };
    target.state = clone(value);
    target.available = true;
    target.updatedAt = new Date().toISOString();
    for (const cover of entities.filter(entity => String(entity.binding?.endpointId) === String(endpointId)
      && String(entity.binding?.clusterId) === '258' && String(entity.binding?.attributeId) === '8')) {
      const bindings = (cover.capability?.bindings || []).filter(binding => valid && Object.hasOwn(allowed, binding.serviceId) && value.includes(allowed[binding.serviceId]));
      cover.capability = { ...cover.capability, bindings, services: bindings.map(binding => binding.serviceId), writable: bindings.length > 0 };
    }
    device.presentation = buildPresentation(device);
    if (this.state.platform?.devicePolicies?.[resolvedDeviceId]) enqueueNativeDeviceSync(this.state, previousDevice, device);
    try { await this.persist(); }
    catch (error) { this.restoreSnapshot(before, error); throw error; }
    return clone(device);
  }

  async updateEntity(deviceId, entityId, patch = {}) {
    const resolvedDeviceId = this.state.aliases?.[String(deviceId)] || String(deviceId);
    const device = this.state.devices[resolvedDeviceId];
    if (!device) return null;
    const existing = device.entities && device.entities[entityId];
    if (!existing) return null;
    const before = this.snapshot();
    const previousDevice = clone(device);
    const labels = normalizeIds(patch.labelIds === undefined ? (patch.labels === undefined ? existing.labelIds : patch.labels) : patch.labelIds);
    device.entities[entityId] = {
      ...existing,
      ...clone(patch),
      id: entityId,
      deviceId: resolvedDeviceId,
      name: patch.name === undefined ? existing.name : String(patch.name).trim() || existing.name,
      labels,
      labelIds: labels,
      updatedAt: new Date().toISOString(),
    };
    device.presentation = buildPresentation(device);
    if (this.state.platform?.devicePolicies?.[resolvedDeviceId]) enqueueNativeDeviceSync(this.state, previousDevice, device);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(device.entities[entityId]);
  }

  async removeEntity(deviceId, entityId) {
    const resolvedDeviceId = this.state.aliases?.[String(deviceId)] || String(deviceId);
    const device = this.state.devices[resolvedDeviceId];
    if (!device || !device.entities || !device.entities[entityId]) return false;
    const before = this.snapshot();
    const previousDevice = clone(device);
    const removed = device.entities[entityId];
    delete device.entities[entityId];
    // Refresh the presentation immediately. Keeping a cached surface after
    // its source entity disappears can leave stale routes visible to readers
    // and command consumers until the next full device snapshot.
    device.presentation = buildPresentation(device);
    if (this.state.platform?.devicePolicies?.[resolvedDeviceId]) enqueueNativeDeviceSync(this.state, previousDevice, device, { critical: true });
    try {
      await this.persist();
      return true;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async renameEntity(deviceId, entityId, newEntityId, patch = {}) {
    const resolvedDeviceId = this.state.aliases?.[String(deviceId)] || String(deviceId);
    const device = this.state.devices[resolvedDeviceId];
    if (!device || !device.entities || !device.entities[entityId]) return null;
    const nextId = String(newEntityId || "").trim();
    if (!nextId) throw new Error("new entity ID is required");
    if (nextId !== entityId && device.entities[nextId]) throw new Error("entity ID already exists");
    const before = this.snapshot();
    const existing = device.entities[entityId];
    const previousHaEntityId = String(patch.previousHaEntityId || existing.haEntityId || existing.entityId || entityId);
    const entityPatch = { ...patch };
    delete entityPatch.previousHaEntityId;
    const next = {
      ...existing,
      ...clone(entityPatch),
      id: nextId,
      entityId: nextId,
      sourceId: existing.sourceId || existing.id || entityId,
      deviceId: String(resolvedDeviceId),
      updatedAt: new Date().toISOString(),
    };
    delete device.entities[entityId];
    device.entities[nextId] = next;
    this.state.aliases = { ...(this.state.aliases || {}), [entityId]: nextId, [previousHaEntityId]: nextId };
    for (const [id, automation] of Object.entries(this.state.automations || {})) this.state.automations[id] = replaceReference(automation, previousHaEntityId, nextId);
    for (const [id, binding] of Object.entries(this.state.remoteBindings || {})) this.state.remoteBindings[id] = replaceReference(binding, previousHaEntityId, nextId);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(next);
  }

  getIdentity() {
    return clone(this.state.identity || initialState().identity);
  }

  async saveIdentity(patch = {}) {
    this.state.identity = { ...(this.state.identity || {}), ...clone(patch) };
    await this.persist();
    return this.getIdentity();
  }

  getSetup() {
    return clone(this.state.setup || initialState().setup);
  }

  async saveSetup(patch = {}) {
    this.state.setup = { ...(this.state.setup || {}), ...clone(patch), updatedAt: new Date().toISOString() };
    await this.persist();
    return this.getSetup();
  }

  getAuth() {
    return clone(this.state.auth || initialState().auth);
  }

  async saveAuth(patch = {}) {
    this.state.auth = { ...(this.state.auth || {}), ...clone(patch) };
    await this.persist();
    return this.getAuth();
  }

  getSecurity() {
    return clone(this.state.security || initialState().security);
  }

  async saveSecurity(patch = {}) {
    this.state.security = {
      ...(this.state.security || initialState().security),
      ...clone(patch),
    };
    await this.persist();
    return this.getSecurity();
  }

  getPlatform() {
    return clone(this.state.platform || initialState().platform);
  }

  getSyncOutbox() {
    return clone(this.state.syncOutbox || initialSyncOutbox());
  }

  getSyncOutboxRecovery() {
    return this.state.syncOutboxRecovery ? clone(this.state.syncOutboxRecovery) : null;
  }

  async setSyncBackupRecoverySnapshotBoundary({ streamId, throughSequence } = {}) {
    const recovery = this.state.syncOutboxRecovery;
    const outbox = normalizeSyncOutbox(this.state.syncOutbox);
    const boundary = Number(throughSequence);
    if (!recovery || String(streamId || "") !== outbox.streamId
      || !Number.isSafeInteger(boundary) || boundary < 0 || boundary >= outbox.nextSequence) {
      throw Object.assign(new Error("The recovery snapshot boundary does not match the durable replacement stream"), { code: "hub_sync_backup_recovery_boundary_invalid" });
    }
    if (recovery.snapshotThroughSequence != null) {
      if (Number(recovery.snapshotThroughSequence) !== boundary) {
        throw Object.assign(new Error("The durable recovery snapshot boundary changed after it was recorded"), { code: "hub_sync_backup_recovery_boundary_changed" });
      }
      return clone(recovery);
    }
    const before = this.snapshot();
    try {
      this.state.syncOutboxRecovery = { ...recovery, snapshotThroughSequence: boundary };
      await this.persist();
      return clone(this.state.syncOutboxRecovery);
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  async completeSyncBackupRecovery({ streamId } = {}) {
    const recovery = this.state.syncOutboxRecovery;
    const outbox = normalizeSyncOutbox(this.state.syncOutbox);
    if (!recovery || String(streamId || "") !== outbox.streamId
      || recovery.reconciledStreamId !== outbox.streamId
      || recovery.snapshotThroughSequence == null
      || !Number.isSafeInteger(Number(recovery.snapshotThroughSequence))
      || outbox.acknowledgedSequence < Number(recovery.snapshotThroughSequence)
      || outbox.inFlight || outbox.gapDetected || outbox.criticalBacklog || outbox.telemetryPaused
      || outbox.droppedTelemetryCount !== 0
      || outbox.configurationAppliedRevision !== outbox.cloudRevision) {
      throw Object.assign(new Error("The complete current-policy recovery snapshot has not been durably acknowledged"), { code: "hub_sync_backup_recovery_incomplete" });
    }
    const before = this.snapshot();
    try {
      this.state.syncOutboxRecovery = null;
      await this.persist();
      return true;
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  async prepareSyncBackupRecovery({ backupSha256 } = {}) {
    const recovery = this.state.syncOutboxRecovery;
    const expectedHash = String(backupSha256 || "").toLowerCase();
    if (!recovery || recovery.version !== 1 || !/^[a-f0-9]{64}$/.test(expectedHash)
      || recovery.backupSha256 !== expectedHash) {
      throw Object.assign(new Error("No matching, verified Store-backup recovery authorization is present"), { code: "hub_sync_backup_recovery_not_authorized" });
    }
    const platform = this.state.platform || {};
    if (platform.paired !== true || String(platform.homeId || "") !== recovery.homeId
      || String(platform.hubInstallId || "") !== recovery.hubInstallId) {
      throw Object.assign(new Error("Recovered Store identity no longer matches its enrolled Home and hub installation"), { code: "hub_sync_backup_recovery_identity_changed" });
    }
    const current = normalizeSyncOutbox(this.state.syncOutbox);
    if (current.streamId !== recovery.previousStreamId
      || current.acknowledgedSequence !== recovery.backupAcknowledgedSequence
      || current.inFlight || current.gapDetected || current.criticalBacklog || current.telemetryPaused
      || current.droppedTelemetryCount !== 0) {
      throw Object.assign(new Error("Recovered outbox has changed or contains an unresolved gap/in-flight request; preserving it for review"), { code: "hub_sync_backup_recovery_outbox_changed" });
    }
    const pending = current.events.filter((event) => Number(event.sequence) > current.acknowledgedSequence);
    if (pending.length !== current.nextSequence - current.acknowledgedSequence - 1
      || pending.some((event, index) => Number(event.sequence) !== current.acknowledgedSequence + index + 1)) {
      throw Object.assign(new Error("Recovered outbox is not a complete contiguous queue; preserving it for review"), { code: "hub_sync_backup_recovery_outbox_gap" });
    }

    const before = this.snapshot();
    try {
      const archivePath = `${this.filePath}.sync-recovery-${expectedHash.slice(0, 16)}.json`;
      const archive = {
        schemaVersion: 1,
        backupSha256: expectedHash,
        archivedAt: new Date().toISOString(),
        previousStreamId: current.streamId,
        previousAcknowledgedSequence: current.acknowledgedSequence,
        previousNextSequence: current.nextSequence,
        outbox: current,
      };
      const archiveBytes = `${JSON.stringify(archive, null, 2)}\n`;
      try {
        const handle = await fs.promises.open(archivePath, "wx", 0o600);
        try {
          await handle.writeFile(archiveBytes, "utf8");
          await handle.sync();
        } finally { await handle.close(); }
        const directory = await fs.promises.open(path.dirname(archivePath), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        let existing;
        try { existing = JSON.parse(await fs.promises.readFile(archivePath, "utf8")); }
        catch (readError) { throw Object.assign(new Error("Existing sync-recovery archive is unreadable; preserving the current outbox"), { code: "hub_sync_backup_recovery_archive_invalid", cause: readError }); }
        if (existing?.schemaVersion !== 1 || existing.backupSha256 !== expectedHash
          || existing.previousStreamId !== current.streamId
          || Number(existing.previousAcknowledgedSequence) !== current.acknowledgedSequence
          || Number(existing.previousNextSequence) !== current.nextSequence
          || !isDeepStrictEqual(existing.outbox, current)) {
          throw Object.assign(new Error("A conflicting sync-recovery archive already exists; the current outbox was not changed"), { code: "hub_sync_backup_recovery_archive_conflict" });
        }
      }

      const next = initialSyncOutbox();
      next.cloudRevision = current.cloudRevision;
      next.configurationAppliedRevision = current.configurationAppliedRevision;
      this.state.syncOutbox = next;
      await this.persist();
      return { prepared: true, streamId: next.streamId, archivedOutboxPath: archivePath };
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  async prepareSyncRequestLossRecovery({ previousStreamId, previousAcknowledgedSequence,
    previousNextSequence, serverAcceptedSequence, acceptedRequestBodyHash, now = Date.now() } = {}) {
    const current = normalizeSyncOutbox(this.state.syncOutbox);
    const platform = this.state.platform || {};
    const pending = current.events.filter(event => event.sequence > current.acknowledgedSequence);
    // This is an explicit operator recovery, not an automatic acknowledgement
    // of an unknown request. The old stream/ACK and ALL pending events are
    // archived; a replacement stream must earn its own signed cloud receipts.
    if (platform.paired !== true || !platform.homeId || !platform.hubInstallId
      || this.state.syncOutboxRecovery || current.requestLossRecovery
      || current.streamId !== previousStreamId || current.acknowledgedSequence !== previousAcknowledgedSequence
      || current.nextSequence !== previousNextSequence || current.inFlight
      || current.lastErrorCode !== "hub_sync_stream_reconciliation_required"
      || current.gapDetected || current.criticalBacklog || current.telemetryPaused || current.droppedTelemetryCount !== 0
      || !Number.isSafeInteger(serverAcceptedSequence) || serverAcceptedSequence !== current.acknowledgedSequence + 1
      || !/^[a-f0-9]{64}$/.test(String(acceptedRequestBodyHash || ""))
      || current.configurationAppliedRevision !== current.cloudRevision
      || pending.length !== current.nextSequence - current.acknowledgedSequence - 1
      || pending.some((event,index) => event.sequence !== current.acknowledgedSequence + index + 1)
      || pending[0]?.type !== "sync.compacted" || pending[0]?.critical !== false
      || !pending.some(event => event.sequence === pending[0]?.payload?.supersededBy)) {
      throw Object.assign(new Error("Request-loss recovery requires the reviewed one-marker cursor discrepancy and a complete retained queue"), {code:"hub_sync_request_loss_recovery_not_eligible"});
    }
    const before = this.snapshot();
    const archiveHash = canonicalHash(current);
    const archivePath = `${this.filePath}.request-loss-${archiveHash.slice(0,16)}.json`;
    const archive = {schemaVersion:1, reason:"missing_exact_request", outboxSha256:archiveHash,
      acceptedRequestBodyHash, serverAcceptedSequence, homeId:platform.homeId,
      hubInstallId:platform.hubInstallId, outbox:current};
    try {
      try {
        const handle = await fs.promises.open(archivePath,"wx",0o600);
        try { await handle.writeFile(`${JSON.stringify(archive,null,2)}\n`); await handle.sync(); }
        finally { await handle.close(); }
        const directory = await fs.promises.open(path.dirname(archivePath),"r");
        try { await directory.sync(); } finally { await directory.close(); }
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const info = await fs.promises.lstat(archivePath);
        if (!info.isFile() || info.isSymbolicLink()
          || !isDeepStrictEqual(JSON.parse(await fs.promises.readFile(archivePath,"utf8")),archive)) {
          throw Object.assign(new Error("The retained request-loss archive does not match the current queue"), {code:"hub_sync_request_loss_archive_conflict"});
        }
      }
      const next = initialSyncOutbox();
      next.cloudRevision = current.cloudRevision;
      next.configurationAppliedRevision = current.configurationAppliedRevision;
      next.acknowledgedAutomationOccurrences = clone(current.acknowledgedAutomationOccurrences);
      this.state.syncOutbox = next;
      // Establish CURRENT inventory/catalogue before replaying delayed source
      // observations. No observation timestamp/value is inferred or renewed.
      for (const area of Object.values(this.state.areas || {})) {
        enqueueSyncEventInState(this.state,"area.upsert",String(area.id),{
          osAreaId:String(area.id).slice(0,160),name:String(area.name||area.id).slice(0,160),icon:String(area.icon||"room").slice(0,40),
        },{now,critical:true});
      }
      this.state.syncOutbox.snapshotCreatedAt = new Date(now).toISOString();
      for (const device of Object.values(this.state.devices || {})) {
        if (platform.devicePolicies?.[device.id]?.managementClass !== "PROPERTY_DEVICE") continue;
        enqueueNativeDeviceSync(this.state,null,device,{now,critical:true});
        this.state.syncOutbox.snapshotDeviceIds.push(String(device.id));
      }
      const replacement = this.state.syncOutbox;
      const snapshotThroughSequence = replacement.nextSequence - 1;
      const replacementSequences = new Map(pending.map((event,index) => [event.sequence,replacement.nextSequence+index]));
      const replacementNext = replacement.nextSequence + pending.length;
      for (const event of pending) {
        const retained = {...clone(event),sequence:replacement.nextSequence++};
        // Only stream-relative no-op references change with resequencing.
        // The original marker is retained in the immutable archive; physical
        // observations, event IDs and authority tombstones remain unchanged.
        if (retained.type === "sync.compacted") {
          retained.payload.supersededBy = replacementSequences.get(event.payload.supersededBy) || replacementNext;
        }
        replacement.events.push(retained);
      }
      replacement.requestLossRecovery = {version:1,reason:"missing_exact_request",
        previousStreamId:current.streamId,previousAcknowledgedSequence:current.acknowledgedSequence,
        previousNextSequence:current.nextSequence,serverAcceptedSequence,acceptedRequestBodyHash,
        archivedOutboxSha256:archiveHash,retainedEventCount:pending.length,snapshotThroughSequence,
        retainedThroughSequence:replacement.nextSequence-1,preparedAt:new Date(now).toISOString(),completedAt:null};
      await this.persist();
      return {prepared:true,streamId:replacement.streamId,archivedOutboxPath:archivePath,
        retainedEventCount:pending.length,snapshotThroughSequence,retainedThroughSequence:replacement.nextSequence-1};
    } catch (error) { this.restoreSnapshot(before,error); throw error; }
  }

  async reconcileRejectedSyncBatchSize({ hubInstallationId, streamId, acceptedSequence, errorCode } = {}) {
    const before = this.snapshot();
    const noChange = () => {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      return { reconciled: false, previousEventCount: 0, nextEventCount: 0 };
    };
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const accepted = Number(acceptedSequence);
      const batch = outbox.inFlight;
      if (errorCode !== "hub_sync_batch_too_large" || outbox.lastErrorCode !== errorCode
        || String(streamId || "") !== outbox.streamId || !Number.isSafeInteger(accepted)
        || accepted !== outbox.acknowledgedSequence || !batch
        || String(hubInstallationId || "") !== String(batch.hubInstallationId || "")
        || batch.streamId !== outbox.streamId
        || Number(batch.fromSequence) !== accepted + 1 || !Number.isSafeInteger(Number(batch.toSequence))
        || Number(batch.toSequence) < Number(batch.fromSequence) || !Array.isArray(batch.events)
        || batch.events.length <= SYNC_BATCH_MAX_EVENTS) {
        return noChange();
      }

      const batchFrom = Number(batch.fromSequence);
      const batchTo = Number(batch.toSequence);
      const range = outbox.events.filter((event) => event.sequence >= batchFrom && event.sequence <= batchTo);
      if (range.length !== batchTo - batchFrom + 1 || batch.events.length !== range.length
        || range.some((event, index) => event.sequence !== batchFrom + index
          || !isDeepStrictEqual(batch.events[index], event))) {
        return noChange();
      }

      // The authenticated token-state cursor still equals the local ACK and
      // Platform explicitly rejected this exact request before opening a
      // transaction. Release only the envelope boundary; the durable events,
      // sequence numbers, payloads, gap flags and authority tombstones remain.
      const previousEventCount = batch.events.length;
      outbox.inFlight = null;
      outbox.lastErrorCode = null;
      await this.persist();
      return { reconciled: true, previousEventCount, nextEventCount: Math.min(previousEventCount, SYNC_BATCH_MAX_EVENTS) };
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async reconcileRejectedDescriptorSync({ streamId, acceptedSequence, errorCode } = {}) {
    const before = this.snapshot();
    const noChange = () => {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      return { reconciled: false, compactedEvents: 0, refreshedDevices: 0 };
    };
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const accepted = Number(acceptedSequence);
      const batch = outbox.inFlight;
      if (errorCode !== "hub_sync_descriptor_stale" || outbox.lastErrorCode !== errorCode
        || String(streamId || "") !== outbox.streamId || !Number.isSafeInteger(accepted)
        || accepted !== outbox.acknowledgedSequence || !batch || batch.streamId !== outbox.streamId
        || outbox.gapDetected || outbox.criticalBacklog || outbox.telemetryPaused || outbox.droppedTelemetryCount !== 0
        || Number(batch.fromSequence) !== accepted + 1 || !Number.isSafeInteger(Number(batch.toSequence))
        || Number(batch.toSequence) < Number(batch.fromSequence) || !Array.isArray(batch.events)) {
        return noChange();
      }

      const batchFrom = Number(batch.fromSequence);
      const batchTo = Number(batch.toSequence);
      const range = outbox.events.filter((event) => event.sequence >= batchFrom && event.sequence <= batchTo);
      if (range.length !== batchTo - batchFrom + 1 || batch.events.length !== range.length
        || range.some((event, index) => event.sequence !== batchFrom + index
          || Number(batch.events[index]?.sequence) !== event.sequence
          || String(batch.events[index]?.id) !== event.id)) {
        return noChange();
      }

      const pending = outbox.events.filter((event) => event.sequence > accepted);
      const staleDeviceIds = new Set();
      // Only latest-state upserts are coalescible here. A catalogue tombstone
      // is a distinct revocation event and must never be hidden behind a later
      // snapshot by this recovery path.
      const snapshotEventTypes = new Set(["device.upsert", "control.catalog.upsert"]);
      for (const event of range) {
        if (!snapshotEventTypes.has(event.type)) continue;
        const id = String(event.payload?.osDeviceId || "");
        const policy = this.state.platform?.devicePolicies?.[id];
        const device = this.state.devices?.[id];
        if (!id || event.aggregateId !== id || policy?.managementClass !== "PROPERTY_DEVICE"
          || !device || ["REMOVAL_PENDING", "REMOVED", "RETIRED", "RECOMMISSION_REQUIRED"].includes(String(policy.lifecycle))) continue;
        const current = nativeSyncDeviceProjection(device, policy);
        const expectedRevision = event.type === "device.upsert" ? current.descriptorRevision : Number(device.presentation?.descriptorRevision || 1);
        const eventRevision = Number(event.type === "device.upsert" ? event.payload?.descriptorRevision : event.payload?.catalogRevision);
        const expectedDigest = current.descriptorDigest;
        const eventDigest = String(event.payload?.descriptorDigest || "");
        if (!Number.isSafeInteger(expectedRevision) || !Number.isSafeInteger(eventRevision) || eventRevision < 1
          || !/^[a-f0-9]{64}$/i.test(expectedDigest) || !/^[a-f0-9]{64}$/i.test(eventDigest)) continue;
        if (eventRevision > expectedRevision) {
          return noChange();
        }
        if (eventRevision < expectedRevision || eventDigest !== expectedDigest) staleDeviceIds.add(id);
      }
      if (!staleDeviceIds.size) return noChange();

      const targetEvents = new Map();
      for (const id of staleDeviceIds) {
        const device = this.state.devices?.[id];
        const policy = this.state.platform?.devicePolicies?.[id];
        const current = device && policy ? nativeSyncDeviceProjection(device, policy) : null;
        if (!current || Number(device.presentation?.descriptorRevision || 1) !== current.descriptorRevision) {
          return noChange();
        }
        const hasPendingCatalog = pending.some((event) => ["control.catalog.upsert", "control.catalog.tombstone"].includes(event.type)
          && String(event.payload?.osDeviceId || "") === id);
        if (hasPendingCatalog && !nativeSyncControlCatalogProjection(this.state, device)) {
          return noChange();
        }
        for (const event of pending) {
          if (event.type === "control.catalog.tombstone" && String(event.payload?.osDeviceId || "") === id) {
            return noChange();
          }
          if (!snapshotEventTypes.has(event.type)
            || String(event.payload?.osDeviceId || "") !== id) continue;
          if (event.aggregateId !== id) return noChange();
          const eventRevision = Number(event.type === "device.upsert" ? event.payload?.descriptorRevision : event.payload?.catalogRevision);
          if (!Number.isSafeInteger(eventRevision) || eventRevision < 1 || eventRevision > current.descriptorRevision) {
            return noChange();
          }
          targetEvents.set(event.sequence, event);
        }
      }
      if (![...targetEvents.values()].some((event) => event.sequence >= batchFrom && event.sequence <= batchTo)) {
        return noChange();
      }

      const replacementSequence = outbox.nextSequence;
      for (const event of targetEvents.values()) {
        event.type = "sync.compacted";
        event.aggregateId = "";
        event.payload = { supersededBy: replacementSequence };
      }
      for (const id of staleDeviceIds) {
        enqueueNativeDeviceSync(this.state, null, this.state.devices[id], { critical: true });
      }

      const reconciledOutbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const refreshedRange = reconciledOutbox.events.filter((event) => event.sequence >= batchFrom && event.sequence <= batchTo);
      const queueDepth = reconciledOutbox.events.filter((event) => event.sequence > accepted).length;
      reconciledOutbox.inFlight = {
        ...batch,
        events: refreshedRange.map(clone),
        queueDepth,
        runtime: batch.runtime && typeof batch.runtime === "object"
          ? { ...batch.runtime, capabilities: { ...(batch.runtime.capabilities || {}), nativeSyncOutbox: {
            ...(batch.runtime.capabilities?.nativeSyncOutbox || {}), queueDepth,
          } } }
          : batch.runtime,
      };
      await this.persist();
      return { reconciled: true, compactedEvents: targetEvents.size, refreshedDevices: staleDeviceIds.size };
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async reconcileRejectedCatalogOrder({ streamId, acceptedSequence, errorCode } = {}) {
    const before = this.snapshot();
    const noChange = () => ({ reconciled: false, compactedCatalogs: 0, refreshedDevices: 0 });
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const accepted = Number(acceptedSequence);
      const batch = outbox.inFlight;
      if (errorCode !== "hub_sync_catalog_revision_mismatch" || outbox.lastErrorCode !== errorCode
        || String(streamId || "") !== outbox.streamId || !Number.isSafeInteger(accepted)
        || accepted !== outbox.acknowledgedSequence || !batch || batch.streamId !== outbox.streamId
        || outbox.gapDetected || outbox.criticalBacklog || outbox.telemetryPaused || outbox.droppedTelemetryCount !== 0
        || Number(batch.fromSequence) !== accepted + 1 || !Number.isSafeInteger(Number(batch.toSequence))
        || Number(batch.toSequence) < Number(batch.fromSequence) || !Array.isArray(batch.events)) {
        return noChange();
      }

      const batchFrom = Number(batch.fromSequence);
      const batchTo = Number(batch.toSequence);
      const range = outbox.events.filter((event) => event.sequence >= batchFrom && event.sequence <= batchTo);
      if (range.length !== batchTo - batchFrom + 1 || batch.events.length !== range.length
        || range.some((event, index) => event.sequence !== batchFrom + index
          || Number(batch.events[index]?.sequence) !== event.sequence
          || String(batch.events[index]?.id) !== event.id)) {
        return noChange();
      }
      if (range.some((event) => event.type === "control.catalog.tombstone")) return noChange();

      // Platform applies a batch strictly in order inside one transaction. A
      // control catalogue that arrives before the device revision it describes
      // is rejected, and the identical batch is then retried. When the matching
      // device upsert appears only later in this same batch, the early catalogue
      // is superseded and the current catalogue is queued again after the batch.
      // Sequence numbers, event ids and the device upsert are kept unchanged.
      const deviceIdOf = (event) => String(event.payload?.osDeviceId || "");
      const targets = [];
      const deviceIds = new Set();
      const supersededOnly = new Set();
      for (const event of range) {
        if (event.type !== "control.catalog.upsert") continue;
        const id = deviceIdOf(event);
        const revision = Number(event.payload?.catalogRevision);
        const digest = String(event.payload?.descriptorDigest || "");
        if (!id || event.aggregateId !== id || !Number.isSafeInteger(revision) || revision < 1
          || !/^[a-f0-9]{64}$/i.test(digest)) return noChange();
        const matchesDevice = (entry) => entry.type === "device.upsert" && deviceIdOf(entry) === id
          && Number(entry.payload?.descriptorRevision) === revision && String(entry.payload?.descriptorDigest || "") === digest;
        if (range.some((entry) => entry.sequence < event.sequence && matchesDevice(entry))) continue;
        // Either the device update comes later in this batch, or it is missing altogether (a
        // start-up rebuild advanced the revision without an inventory update). Both are repaired
        // the same way below, provided the Hub's current descriptor is the one being described.
        const laterDeviceUpdate = range.some((entry) => entry.sequence > event.sequence && matchesDevice(entry));
        const anyDeviceUpdate = range.some((entry) => entry.type === "device.upsert" && deviceIdOf(entry) === id);
        if (!laterDeviceUpdate && anyDeviceUpdate) return noChange();
        const device = this.state.devices?.[id];
        const policy = this.state.platform?.devicePolicies?.[id];
        if (!device || policy?.managementClass !== "PROPERTY_DEVICE"
          || ["REMOVAL_PENDING", "REMOVED", "RETIRED", "RECOMMISSION_REQUIRED"].includes(String(policy.lifecycle))) return noChange();
        // Repair only while the hub's current descriptor content is the one the
        // rejected catalogue describes. The revision counter is not compared: it
        // moves on restart even when the content digest is unchanged.
        const current = nativeSyncDeviceProjection(device, policy);
        // Superseded: the Hub's descriptor has since moved on, and the device update and catalogue
        // for the current revision are already queued after this batch. The stale catalogue can
        // never be accepted; replacing it is safe and needs nothing new queued.
        const supersededByQueued = !laterDeviceUpdate && Number(current.descriptorRevision) > revision
          && outbox.events.some((entry) => entry.sequence > batchTo && entry.type === "device.upsert" && deviceIdOf(entry) === id
            && Number(entry.payload?.descriptorRevision) === Number(current.descriptorRevision))
          && outbox.events.some((entry) => entry.sequence > batchTo && entry.type === "control.catalog.upsert" && deviceIdOf(entry) === id
            && Number(entry.payload?.catalogRevision) === Number(current.descriptorRevision));
        if (supersededByQueued) { targets.push(event); supersededOnly.add(id); continue; }
        if (current.descriptorDigest !== digest) return noChange();
        if (!laterDeviceUpdate && Number(current.descriptorRevision) !== revision) return noChange();
        targets.push(event);
        deviceIds.add(id);
      }
      if (!targets.length) return noChange();

      const replacementSequence = outbox.nextSequence;
      for (const event of targets) {
        event.type = "sync.compacted";
        event.aggregateId = "";
        event.payload = { supersededBy: replacementSequence };
      }
      for (const id of deviceIds) {
        if (supersededOnly.has(id)) continue;
        enqueueNativeDeviceSync(this.state, null, this.state.devices[id], { critical: true });
      }

      const reconciledOutbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const refreshedRange = reconciledOutbox.events.filter((event) => event.sequence >= batchFrom && event.sequence <= batchTo);
      const queueDepth = reconciledOutbox.events.filter((event) => event.sequence > accepted).length;
      reconciledOutbox.inFlight = {
        ...batch,
        events: refreshedRange.map(clone),
        queueDepth,
        runtime: batch.runtime && typeof batch.runtime === "object"
          ? { ...batch.runtime, capabilities: { ...(batch.runtime.capabilities || {}), nativeSyncOutbox: {
            ...(batch.runtime.capabilities?.nativeSyncOutbox || {}), queueDepth,
          } } }
          : batch.runtime,
      };
      await this.persist();
      return { reconciled: true, compactedCatalogs: targets.length, refreshedDevices: deviceIds.size };
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  getSyncRuntime(base = {}) {
    const outbox = normalizeSyncOutbox(this.state.syncOutbox);
    const remaining = outbox.events.filter((event) => event.sequence > outbox.acknowledgedSequence);
    const capabilities = base.capabilities && typeof base.capabilities === "object" && !Array.isArray(base.capabilities) ? clone(base.capabilities) : {};
    return {
      kind: "dinodia_os",
      version: String(base.version || "0.0.0"),
      capabilities: {
        ...capabilities,
        ...(this.state.syncUsage?.dailyAnalytics ? { nativeDailyHistory: {
          writerFrom: this.state.syncUsage.dailyAnalytics.config.writerFrom,
          preparedAt: this.state.syncUsage.dailyAnalytics.preparedAt || null,
          active: this.state.syncUsage.dailyAnalytics.active === true,
          barrierQueued: this.state.syncUsage.dailyAnalytics.barrierQueued === true,
          notReadyReason: this.state.syncUsage.dailyAnalytics.notReadyReason || null,
        } } : {}),
        nativeSyncOutbox: {
          queueDepth: remaining.length,
          gapDetected: outbox.gapDetected,
          criticalBacklog: outbox.criticalBacklog,
          telemetryPaused: outbox.telemetryPaused,
          droppedTelemetryCount: outbox.droppedTelemetryCount,
          lastErrorCode: outbox.lastErrorCode,
        },
      },
    };
  }

  async queueSyncEvent(type, aggregateId, payload, options = {}) {
    const before = this.snapshot();
    try {
      const event = enqueueSyncEventInState(this.state, type, String(aggregateId || ""), payload, options);
      await this.persist();
      return event;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async prepareUsageClosureRecovery({ authorization, streamId, acceptedSequence, now = Date.now() } = {}) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const witness = outbox.usageClosureRejection;
      const batch = outbox.inFlight;
      const grantId = String(authorization?.authorizationId || "");
      const targetSequence = Number(witness?.targetSequence);
      const targetIndex = Array.isArray(batch?.events) ? batch.events.findIndex((event) => Number(event.sequence) === targetSequence) : -1;
      const rejected = targetIndex >= 0 ? batch.events[targetIndex] : null;
      const bucketStartMs = Date.parse(String(rejected?.payload?.bucketStart || ""));
      const bucketEndMs = bucketStartMs + 3_600_000;
      const totalSeconds = Number(rejected?.payload?.onSeconds) + Number(rejected?.payload?.offSeconds) + Number(rejected?.payload?.unknownSeconds);
      const grantExpiry = Date.parse(String(authorization?.expiresAt || ""));
      if (!witness || !batch || outbox.usageClosureRecovery || outbox.lastErrorCode !== witness.code
        || witness.status !== 409 || witness.code !== "hub_sync_usage_bucket_closure_invalid"
        || witness.streamId !== outbox.streamId || witness.streamId !== String(streamId || "")
        || Number(acceptedSequence) !== outbox.acknowledgedSequence
        || Number(batch.fromSequence) !== outbox.acknowledgedSequence + 1
        || Number(batch.fromSequence) !== witness.fromSequence || Number(batch.toSequence) !== witness.toSequence
        || String(batch.streamId) !== witness.streamId
        || crypto.createHash("sha256").update(JSON.stringify(batch), "utf8").digest("hex") !== witness.envelopeHash
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(grantId)
        || authorization?.rejectedBodyHash !== witness.requestBodyHash
        || authorization?.targetEventId !== witness.targetEventId || Number(authorization?.targetSequence) !== targetSequence
        || authorization?.closedAt !== new Date(bucketEndMs).toISOString()
        || !Number.isFinite(grantExpiry) || grantExpiry <= Number(now) || grantExpiry > Number(now) + 16 * 60_000
        || !rejected || rejected.type !== "usage.bucket" || rejected.id !== witness.targetEventId
        || canonicalHash(rejected.payload) !== witness.targetPayloadHash
        || rejected.payload.closedAt !== null || !Number.isFinite(bucketStartMs)
        || new Date(bucketStartMs).toISOString() !== rejected.payload.bucketStart
        || bucketStartMs % 3_600_000 !== 0 || bucketEndMs > Number(now)
        || ![rejected.payload.onSeconds, rejected.payload.offSeconds, rejected.payload.unknownSeconds]
          .every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 3600)
        || totalSeconds !== 3600 || Date.parse(String(rejected.payload.coverageStartAt)) !== bucketStartMs
        || Date.parse(String(rejected.payload.coverageEndAt)) !== bucketEndMs) {
        throw Object.assign(new Error("The exact rejected usage event is no longer eligible for closure-only recovery"), { code: "hub_sync_usage_recovery_evidence_mismatch" });
      }
      const queued = outbox.events.find((event) => Number(event.sequence) === targetSequence);
      if (!queued || !isDeepStrictEqual(queued, rejected)
        || !Array.isArray(batch.events) || batch.events.some((event, index) => index !== targetIndex
          && !isDeepStrictEqual(event, outbox.events.find((candidate) => Number(candidate.sequence) === Number(event.sequence))))) {
        throw Object.assign(new Error("The queued and in-flight copies of the rejected range no longer match"), { code: "hub_sync_usage_recovery_queue_mismatch" });
      }

      const originalEvent = clone(rejected);
      const repairedEvent = clone(rejected);
      repairedEvent.payload.closedAt = new Date(bucketEndMs).toISOString();
      const originalPayloadHash = canonicalHash(originalEvent.payload);
      const correctedPayloadHash = canonicalHash(repairedEvent.payload);
      if (Object.keys(originalEvent.payload).some((key) => !Object.hasOwn(repairedEvent.payload, key))
        || Object.keys(repairedEvent.payload).some((key) => !Object.hasOwn(originalEvent.payload, key))
        || Object.keys(repairedEvent.payload).some((key) => key !== "closedAt" && !isDeepStrictEqual(repairedEvent.payload[key], originalEvent.payload[key]))) {
        throw Object.assign(new Error("The proposed recovery changes fields other than the hour closure marker"), { code: "hub_sync_usage_recovery_field_diff_invalid" });
      }
      const marker = {
        version: 1, authorizationId: grantId, rejectedBodyHash: witness.requestBodyHash,
        targetEventId: rejected.id, targetSequence,
      };
      const nextBatch = clone(batch);
      nextBatch.events[targetIndex] = repairedEvent;
      nextBatch.usageClosureRecovery = marker;
      const outboxEventIndex = outbox.events.findIndex((event) => Number(event.sequence) === targetSequence);
      outbox.events[outboxEventIndex] = repairedEvent;
      outbox.inFlight = nextBatch;
      outbox.usageClosureRecovery = {
        version: 1, authorizationId: grantId, rejectedBodyHash: witness.requestBodyHash,
        streamId: witness.streamId, fromSequence: witness.fromSequence, toSequence: witness.toSequence,
        targetEventId: rejected.id, targetSequence, originalEvent,
        originalPayloadHash, correctedPayloadHash, closedAt: repairedEvent.payload.closedAt,
        preparedAt: new Date(Number(now)).toISOString(),
      };
      await this.persist();
      return clone(nextBatch);
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async prepareSyncBatch(hubInstallationId, runtime, now = Date.now(), options = {}) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const allowedTypesPrefix = Array.isArray(options.allowedTypesPrefix) ? options.allowedTypesPrefix.map(String) : null;
      if (outbox.inFlight && allowedTypesPrefix) {
        const serverAcceptedSequence = Number(options.serverAcceptedSequence);
        const serverStreamId = options.serverStreamId == null ? null : String(options.serverStreamId);
        const inFlight = outbox.inFlight;
        if (serverStreamId && serverStreamId !== outbox.streamId) throw new Error("Platform sync stream identity changed while an event batch was in flight");
        if (serverAcceptedSequence >= Number(inFlight.toSequence)) return clone(inFlight);
        if (serverAcceptedSequence !== Number(outbox.acknowledgedSequence)) {
          throw new Error("Platform sync cursor changed inside an unacknowledged range; refusing to rewrite the durable request");
        }
        // The authenticated Platform cursor proves that no event in this
        // range committed. It is now safe to narrow the request to the
        // contiguous Area-only prefix required by installation bootstrap.
        outbox.inFlight = null;
      }
      if (!outbox.inFlight) {
        outbox.inFlight = nextSyncBatch(outbox, {
          hubInstallationId, runtime: this.getSyncRuntime(runtime), now,
          ...(allowedTypesPrefix ? { allowedTypesPrefix } : {}),
          ...(typeof options.allowedEventPrefix === "function" ? { allowedEventPrefix: options.allowedEventPrefix } : {}),
        });
        outbox.lastAttemptAt = new Date(now).toISOString();
        await this.persist();
      }
      return clone(outbox.inFlight);
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async prepareSyncStreamReconciliation({ previousStreamId, previousAcceptedSequence } = {}) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const previousId = String(previousStreamId || "");
      const previousSequence = Number(previousAcceptedSequence);
      if (!/^[a-zA-Z0-9._:-]{16,80}$/.test(previousId) || !Number.isSafeInteger(previousSequence) || previousSequence < 1
        || previousId === outbox.streamId) throw new Error("A current authoritative remote stream and cursor are required for reconciliation");
      if (outbox.acknowledgedSequence !== 0 || outbox.gapDetected || outbox.criticalBacklog
        || outbox.telemetryPaused || outbox.droppedTelemetryCount !== 0) {
        throw Object.assign(new Error("A local cursor or known retention gap requires explicit recovery before stream reconciliation"), { code: "hub_sync_stream_reconciliation_required" });
      }
      const batch = outbox.inFlight;
      if (!batch || batch.streamId !== outbox.streamId || Number(batch.fromSequence) !== 1
        || !Array.isArray(batch.events) || batch.events.length < 1 || Number(batch.events[0]?.sequence) !== 1
        || Number(batch.toSequence) !== Number(batch.events.at(-1)?.sequence)) {
        throw Object.assign(new Error("The complete durable first batch is not available for stream reconciliation"), { code: "hub_sync_stream_reconciliation_required" });
      }
      const appliedRevision = Number(outbox.configurationAppliedRevision);
      const batchRevision = Number(batch.acknowledgedCloudRevision ?? 0);
      if (!Number.isSafeInteger(appliedRevision) || appliedRevision < 0 || appliedRevision !== Number(outbox.cloudRevision)
        || !Number.isSafeInteger(batchRevision) || batchRevision < 0 || batchRevision > appliedRevision) {
        throw Object.assign(new Error("The durable batch configuration revision cannot be reconciled with the applied snapshot"), { code: "hub_sync_configuration_ack_invalid" });
      }
      const existing = batch.streamReconciliation;
      if (existing) {
        if (existing.version !== 1 || String(existing.previousStreamId) !== previousId
          || Number(existing.previousAcceptedSequence) !== previousSequence) {
          throw Object.assign(new Error("The exact in-flight reconciliation is bound to a different authoritative server cursor"), { code: "hub_sync_stream_reconciliation_required" });
        }
        if (batchRevision < appliedRevision) {
          // Only rewrite the acknowledgement metadata after the Platform
          // explicitly rejected the prior envelope for its stale revision.
          // A timeout/lost response must retry byte-for-byte because the
          // remote transition may already have committed.
          if (outbox.lastErrorCode !== "hub_sync_configuration_ack_invalid") {
            throw Object.assign(new Error("The marked in-flight batch has an uncertain prior result; preserving its exact request"), { code: "hub_sync_stream_reconciliation_required" });
          }
          batch.acknowledgedCloudRevision = appliedRevision;
          await this.persist();
        }
        return clone(batch);
      }
      batch.streamReconciliation = {
        version: 1,
        previousStreamId: previousId,
        previousAcceptedSequence: previousSequence,
      };
      // This is the first request carrying the stream-transition marker. The
      // authenticated, durably applied configuration snapshot is the revision
      // that this new envelope must acknowledge, even if its event batch was
      // prepared before that snapshot arrived.
      batch.acknowledgedCloudRevision = appliedRevision;
      await this.persist();
      return clone(batch);
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async ensureSyncSnapshot(now = Date.now()) {
    this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
    const before = this.snapshot();
    try {
      let changed = false;
      if (!this.state.syncOutbox.snapshotCreatedAt) {
        for (const area of Object.values(this.state.areas || {})) {
          enqueueSyncEventInState(this.state, "area.upsert", String(area.id), { osAreaId: String(area.id).slice(0, 160), name: String(area.name || area.id).slice(0, 160), icon: String(area.icon || "room").slice(0, 40) }, { now, critical: true });
        }
        // enqueueSyncEventInState normalizes and replaces state.syncOutbox;
        // always mutate the current persisted object after enqueueing.
        this.state.syncOutbox.snapshotCreatedAt = new Date(now).toISOString();
        changed = true;
      }
      for (const device of this.listManagedDevices()) {
        const deviceId = String(device.id);
        if (this.state.platform?.devicePolicies?.[deviceId]?.managementClass === "PROPERTY_DEVICE"
          && !this.state.syncOutbox.snapshotDeviceIds.includes(deviceId)) {
          enqueueNativeDeviceSync(this.state, null, device, { now, critical: true });
          // enqueueNativeDeviceSync also replaces state.syncOutbox while
          // appending the device/catalogue events, so persist the completion
          // marker on that new object rather than the stale local reference.
          this.state.syncOutbox.snapshotDeviceIds.push(deviceId);
          changed = true;
        }
      }
      if (changed) await this.persist();
      return changed;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async advanceSyncUsage(now = Date.now()) {
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    if (!Number.isSafeInteger(nowMs)) throw new Error("Invalid native usage advance time");
    // Never account time under an untrusted clock; it is accounted (as Unknown) once trusted.
    if (!this.isUsageClockTrusted(nowMs)) return { changedBuckets: 0, queued: 0 };
    const before = this.snapshot();
    try {
      let usage = this.state.syncUsage = initialUsageState(this.state.syncUsage);
      const daily = dailyAnalytics.initialize(usage, this.state.platform?.cloudConfiguration?.analyticsHistory, nowMs);
      if (daily) {
        for (const device of this.listManagedDevices()) recordDeviceSyncObservations(this.state, device, nowMs,
          { sourceGeneration: this.syncSourceGeneration,
            ...(this.usageClockTrustedSinceMs !== null ? { ignoreThroughMs: this.usageClockTrustedSinceMs - 1 } : {}) });
        usage = this.state.syncUsage;
      }
      const advanced = advanceUsage(usage, nowMs);
      this.state.syncUsage = advanced.state;
      let queued = 0;
      for (const key of advanced.changedBuckets) if (queueUsageBucket(this.state, key, nowMs)) queued += 1;
      // A prior telemetry-pressure condition is retried from the locally
      // durable absolute bucket revision, never by incrementing cloud totals.
      for (const [key, bucket] of Object.entries(this.state.syncUsage.buckets)) {
        if (Number(this.state.syncUsage.queuedRevisions[key] || 0) < Number(bucket.revision)) {
          if (queueUsageBucket(this.state, key, nowMs)) queued += 1;
        }
      }
      if (daily) {
        for (const source of Object.values(daily.temperatures)) {
          const policy = this.state.platform?.devicePolicies?.[source.osDeviceId];
          const device = this.getManagedDevice(source.osDeviceId);
          if (!device || device.available === false || policy?.managementClass !== 'PROPERTY_DEVICE'
            || policy.analyticsCategory !== 'RADIATOR' || ['REMOVED', 'RETIRED', 'REMOVAL_PENDING'].includes(policy.lifecycle))
            dailyAnalytics.endDevice(this.state.syncUsage, source.osDeviceId, nowMs);
        }
        dailyAnalytics.advanceDaily(this.state.syncUsage, nowMs);
        const outbox = this.state.syncOutbox;
        const legacyPublished = Object.entries(this.state.syncUsage.buckets).every(([key, bucket]) =>
          Date.parse(bucket.bucketStart) >= Date.parse(daily.config.writerFrom)
          || Number(this.state.syncUsage.queuedRevisions[key] || 0) >= bucket.revision);
        if (!daily.barrierQueued && legacyPublished && !outbox.gapDetected && !outbox.telemetryPaused && !outbox.criticalBacklog
          && !outbox.droppedTelemetryCount && nowMs >= Date.parse(daily.config.writerFrom)) {
          const event = enqueueSyncEventInState(this.state, 'analytics.daily.barrier', daily.config.writerFrom,
            { version: 1, writerFrom: daily.config.writerFrom, timezone: daily.config.timezone }, { now: nowMs, critical: true });
          if (event) { daily.barrierQueued = true; daily.barrierSequence = event.sequence; queued++; }
        }
        if (daily.barrierQueued) for (const event of dailyAnalytics.dailyEvents(this.state.syncUsage)) {
          const queuedEvent = enqueueSyncEventInState(this.state, 'analytics.day', event.aggregateId, event.payload, { now: nowMs });
          if (queuedEvent) { daily.queuedRevisions[event.key] = event.payload.revision; daily.queuedSequences[event.key] = queuedEvent.sequence; queued++; }
        }
        if (daily.barrierQueued) for (const event of stateAnalytics.events(this.state.syncUsage, nowMs)) {
          const queuedEvent = enqueueSyncEventInState(this.state, 'analytics.state.day', event.aggregateId, event.payload, {now:nowMs});
          if (queuedEvent) {this.state.syncUsage.stateAnalytics.queued[event.aggregateId]=event.payload.revision;queued++;}
        }
      }
      const cutoff = nowMs - 366 * 24 * 60 * 60 * 1000;
      for (const [key, bucket] of Object.entries(this.state.syncUsage.buckets)) {
        const compacted = Date.parse(bucket.bucketStart) + 3600000 <= dailyAnalytics.detailPruneBoundary(daily, nowMs);
        if (!compacted && Date.parse(bucket.purgeAt) > nowMs) continue;
        const queuedRevision = Number(this.state.syncUsage.queuedRevisions[key] || 0);
        const pending = this.state.syncOutbox.events.some((event) => event.type === "usage.bucket" && event.aggregateId === crypto.createHash("sha256").update(key, "utf8").digest("hex"));
        if (!pending && queuedRevision >= bucket.revision) {
          delete this.state.syncUsage.buckets[key];
          delete this.state.syncUsage.queuedRevisions[key];
        } else if (Date.parse(bucket.bucketStart) < cutoff) {
          this.state.syncOutbox.gapDetected = true;
        }
      }
      if (advanced.changedBuckets.length || queued || JSON.stringify(before.syncUsage) !== JSON.stringify(this.state.syncUsage)) await this.persist();
      return { changedBuckets: advanced.changedBuckets.length, queued };
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async ensureSyncIncidentEvents(now = Date.now()) {
    const before = this.snapshot();
    try {
      const pending = this.listPendingIncidentEnvelopes(100);
      let queued = 0;
      for (const entry of pending) {
        const incident = entry.envelope || {};
        const projection = nativeIncidentSyncProjection(incident, this.state);
        if (!projection) continue;
        const revision = projection.revision;
        const sequenceBefore = Number(this.state.syncOutbox?.nextSequence || 1);
        enqueueSyncEventInState(this.state, "incident.transition", projection.incidentKey, projection, { now, critical: true, dedupeRevision: revision });
        if (Number(this.state.syncOutbox?.nextSequence || 1) > sequenceBefore) queued += 1;
      }
      if (queued) await this.persist();
      return queued;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async ensureUpdaterStatusEvent(status, now = Date.now()) {
    if (!status || typeof status !== "object" || Array.isArray(status)) return false;
    const platform = this.state.platform || initialState().platform;
    const normalized = {
      trustState: ["ready", "unprovisioned"].includes(status.trustState) ? status.trustState : "unavailable",
      phase: ["idle", "downloading", "verifying", "staged", "maintenance", "activating", "health_check", "active", "failed", "rolled_back"].includes(status.phase) ? status.phase : "unavailable",
      activeReleaseVersion: typeof status.activeReleaseVersion === "string" ? status.activeReleaseVersion.slice(0, 96) : null,
      attemptId: typeof status.lastAttempt?.attemptId === "string" ? status.lastAttempt.attemptId.slice(0, 96) : null,
      releaseId: typeof status.lastAttempt?.releaseId === "string" ? status.lastAttempt.releaseId.slice(0, 96) : null,
      attemptPhase: ["downloading", "verifying", "staged", "maintenance", "activating", "health_check", "active", "failed", "rolled_back"].includes(status.lastAttempt?.phase) ? status.lastAttempt.phase : null,
      resultCode: typeof status.lastAttempt?.result === "string" ? status.lastAttempt.result.toUpperCase().replace(/[^A-Z0-9_-]/g, "_").slice(0, 96) || null : null,
      updatedAt: typeof status.lastAttempt?.updatedAt === "string" && Number.isFinite(Date.parse(status.lastAttempt.updatedAt)) ? new Date(status.lastAttempt.updatedAt).toISOString() : null,
      busy: status.busy === true,
    };
    if (JSON.stringify(platform.updaterStatus || null) === JSON.stringify(normalized)) return false;
    const before = this.snapshot();
    try {
      const revision = Number(platform.updaterStatusRevision || 0) + 1;
      enqueueSyncEventInState(this.state, "update.status", "hub-updater", { ...normalized, revision }, { now, critical: true, dedupeRevision: revision });
      this.state.platform = { ...platform, updaterStatus: normalized, updaterStatusRevision: revision };
      await this.persist();
      return true;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  // Publish each property device's public control catalogue once per distinct content, so a
  // same-revision change such as `automatable` reaches the Platform after an update. The marker
  // is the catalogue digest; the Platform accepts only the approved eligibility upgrade at the
  // same revision (see the Platform catalogue-eligibility rule). Idempotent across restarts.
  async ensureControlCatalogPublications(now = Date.now()) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const published = this.state.platform.controlCatalogPublications = { ...(this.state.platform.controlCatalogPublications || {}) };
      let queued = 0;
      for (const device of this.listManagedDevices()) {
        const catalog = nativeSyncControlCatalogProjection(this.state, device);
        if (!catalog) continue;
        const digest = crypto.createHash("sha256").update(JSON.stringify({ r: catalog.catalogRevision, d: catalog.descriptorDigest, c: catalog.controls }), "utf8").digest("hex");
        const id = String(device.id);
        if (published[id] === digest) continue;
        if (outbox.events.some((event) => event.type === "control.catalog.upsert" && event.aggregateId === id && event.payload?.catalogRevision === catalog.catalogRevision
          && JSON.stringify(event.payload?.controls) === JSON.stringify(catalog.controls))) { published[id] = digest; continue; }
        // The Platform accepts a catalogue only for the descriptor revision it already holds, so
        // the device update for this revision always goes first. A start-up rebuild can advance the
        // revision without any inventory update; without this the catalogue was rejected forever.
        // A same-revision device update is harmless (no descriptor change on the Platform).
        const policy = this.state.platform?.devicePolicies?.[id];
        if (policy?.managementClass === "PROPERTY_DEVICE") {
          enqueueSyncEventInState(this.state, "device.upsert", id, nativeSyncDeviceProjection(device, policy), { now, critical: true });
        }
        enqueueSyncEventInState(this.state, "control.catalog.upsert", id, catalog, { now, critical: true });
        published[id] = digest;
        queued += 1;
      }
      if (queued) await this.persist();
      return queued;
    } catch (error) {
      this.restoreSnapshot(before, error);
      throw error;
    }
  }

  async ensureAutomationOutcomeEvents(now = Date.now()) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const acknowledged = new Set(outbox.acknowledgedAutomationOccurrences);
      const existing = new Set([...outbox.events, ...(outbox.inFlight?.events || [])]
        .filter((event) => event.type === "automation.outcome").map((event) => String(event.payload?.occurrenceId || event.aggregateId)));
      let queued = 0;
      for (const execution of this.state.automationExecutions || []) {
        const occurrenceId = String(execution.occurrenceId || "");
        const automation = this.state.automations?.[String(execution.automationId || "")];
        if (!occurrenceId || (execution.source !== "platform_sync" && automation?.source !== "platform_sync")
          || acknowledged.has(occurrenceId) || existing.has(occurrenceId)) continue;
        const outcomes = Array.isArray(execution.actionOutcomes) ? execution.actionOutcomes.slice(0, 32) : [];
        if (!outcomes.length || !execution.startedAt || !execution.completedAt) continue;
        const actionStatuses = { applied: 0, failed: 0, uncertain: 0, skipped: 0 };
        for (const outcome of outcomes) {
          if (["applied", "succeeded"].includes(String(outcome.status))) actionStatuses.applied += 1;
          else if (String(outcome.status) === "failed") actionStatuses.failed += 1;
          else if (["uncertain", "running"].includes(String(outcome.status))) actionStatuses.uncertain += 1;
          else actionStatuses.skipped += 1;
        }
        const status = ["succeeded", "partial", "failed", "interrupted", "skipped"].includes(String(execution.status))
          ? String(execution.status) : actionStatuses.failed || actionStatuses.uncertain ? "partial" : "succeeded";
        const sequenceBefore = Number(this.state.syncOutbox.nextSequence);
        enqueueSyncEventInState(this.state, "automation.outcome", occurrenceId, {
          occurrenceId: occurrenceId.slice(0, 160), automationId: String(execution.automationId),
          automationRevision: Number(execution.revision || automation.revision || 1), status,
          startedAt: String(execution.startedAt), completedAt: String(execution.completedAt),
          actionCount: outcomes.length, actionStatuses,
        }, { now, critical: true });
        if (Number(this.state.syncOutbox.nextSequence) > sequenceBefore) {
          queued += 1;
          existing.add(occurrenceId);
        }
      }
      if (queued) await this.persist();
      return queued;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async acknowledgeSyncBatch(receipt, now = Date.now()) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const batch = outbox.inFlight;
      if (!batch || !receipt || receipt.streamId !== outbox.streamId || Number(receipt.acceptedThroughSequence) !== batch.toSequence) {
        throw new Error("Platform sync acknowledgement does not match the durable in-flight range");
      }
      if (batch.usageClosureRecovery && outbox.usageClosureRecovery
        && batch.usageClosureRecovery.authorizationId === outbox.usageClosureRecovery.authorizationId) {
        outbox.usageClosureRecoveryHistory = [...(outbox.usageClosureRecoveryHistory || []), {
          version: 1,
          authorizationId: outbox.usageClosureRecovery.authorizationId,
          rejectedBodyHash: outbox.usageClosureRecovery.rejectedBodyHash,
          acceptedBodyHash: receipt.bodyHash || null,
          streamId: batch.streamId,
          fromSequence: batch.fromSequence,
          toSequence: batch.toSequence,
          targetEventId: outbox.usageClosureRecovery.targetEventId,
          targetSequence: outbox.usageClosureRecovery.targetSequence,
          originalPayloadHash: outbox.usageClosureRecovery.originalPayloadHash,
          correctedPayloadHash: outbox.usageClosureRecovery.correctedPayloadHash,
          changedFields: ["closedAt"],
          closedAt: outbox.usageClosureRecovery.closedAt,
          preparedAt: outbox.usageClosureRecovery.preparedAt,
          acceptedAt: new Date(Number(now)).toISOString(),
        }].slice(-50);
        outbox.usageClosureRecovery = null;
      }
      outbox.usageClosureRejection = null;
      outbox.acknowledgedSequence = Math.max(outbox.acknowledgedSequence, batch.toSequence);
      if (outbox.requestLossRecovery?.version === 1 && !outbox.requestLossRecovery.completedAt
        && outbox.acknowledgedSequence >= outbox.requestLossRecovery.retainedThroughSequence) {
        outbox.requestLossRecovery.completedAt = new Date(Number(now)).toISOString();
      }
      const acceptedIncidentEvents = new Map((batch.events || []).filter((event) => event.type === "incident.transition")
        .map((event) => [`${event.payload.incidentKey}|${Number(event.payload.revision)}`, event]));
      if (acceptedIncidentEvents.size) {
        const remaining = [];
        for (const entry of this.state.incidentOutbox?.pending || []) {
          const incidentId = String(entry.envelope?.incidentId || "");
          const key = crypto.createHash("sha256").update(incidentId, "utf8").digest("hex");
          const eventKey = `${key}|${Number(entry.envelope?.revision || 1)}`;
          if (acceptedIncidentEvents.has(eventKey)) {
            this.state.incidentOutbox.acknowledged[String(entry.id)] = { acknowledgedAt: new Date(now).toISOString(), incidentKey: key, revision: Number(entry.envelope?.revision || 1) };
          } else remaining.push(entry);
        }
        this.state.incidentOutbox.pending = remaining;
        this.state.incidentOutbox.lastUploadAt = new Date(now).toISOString();
      }
      const acceptedAutomationOccurrences = (batch.events || [])
        .filter((event) => event.type === "automation.outcome")
        .map((event) => String(event.payload?.occurrenceId || event.aggregateId));
      if (acceptedAutomationOccurrences.length) {
        outbox.acknowledgedAutomationOccurrences = [...new Set([
          ...outbox.acknowledgedAutomationOccurrences, ...acceptedAutomationOccurrences,
        ])].slice(-500);
      }
      outbox.events = outbox.events.filter((event) => event.sequence > outbox.acknowledgedSequence);
      outbox.inFlight = null;
      const propertyDeviceIds = new Set(Object.entries(this.state.platform?.devicePolicies || {})
        .filter(([, policy]) => policy?.managementClass === "PROPERTY_DEVICE"
          && !["REMOVAL_PENDING", "REMOVED", "RETIRED", "RECOMMISSION_REQUIRED"].includes(String(policy.lifecycle)))
        .map(([osDeviceId]) => String(osDeviceId)));
      compactUnregisteredPropertyDeviceEvents(outbox, propertyDeviceIds);
      outbox.cloudRevision = Math.max(outbox.cloudRevision, Number(receipt.cloudRevision) || 0);
      // The caller has already validated and durably applied the returned
      // configuration before acknowledging this batch.
      outbox.configurationAppliedRevision = Math.max(outbox.configurationAppliedRevision, Number(receipt.cloudRevision) || 0);
      outbox.lastSuccessfulSyncAt = new Date(now).toISOString();
      outbox.lastErrorCode = null;
      // A successful contiguous batch does not repair events which were
      // previously compacted/dropped or a known retention gap. Only an
      // explicit future full-reconciliation receipt may clear this flag.
      outbox.gapDetected = outbox.gapDetected || receipt.resnapshotRequired === true;
      outbox.criticalBacklog = false;
      outbox.telemetryPaused = false;
      const reconciliation = batch.streamReconciliation;
      const recovery = this.state.syncOutboxRecovery;
      if (recovery && reconciliation?.version === 1
        && reconciliation.previousStreamId === recovery.previousStreamId
        && Number(reconciliation.previousAcceptedSequence) >= Number(recovery.backupAcknowledgedSequence)) {
        this.state.syncOutboxRecovery = {
          ...recovery,
          reconciledStreamId: outbox.streamId,
          reconciledThroughSequence: batch.toSequence,
        };
      }
      await this.persist();
      return this.getSyncOutbox();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async acknowledgeSyncConfiguration(revision, now = Date.now()) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const next = Number(revision);
      if (!Number.isSafeInteger(next) || next < outbox.cloudRevision) throw new Error("Cloud configuration revision moved backwards");
      outbox.cloudRevision = next;
      outbox.configurationAppliedRevision = next;
      outbox.lastSuccessfulSyncAt = new Date(now).toISOString();
      outbox.lastErrorCode = null;
      await this.persist();
      return this.getSyncOutbox();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  async applySyncConfigurationSnapshot(revision) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      const next = Number(revision);
      if (!Number.isSafeInteger(next) || next < outbox.cloudRevision) throw new Error("Cloud configuration snapshot revision is invalid or moved backwards");
      // This records only that the signed configuration snapshot was durably
      // applied. It deliberately preserves the event cursor, in-flight batch,
      // last successful event-sync timestamp, and error until a separate
      // ordinary sync receives its own valid acknowledgement.
      outbox.cloudRevision = next;
      outbox.configurationAppliedRevision = Math.max(outbox.configurationAppliedRevision, next);
      await this.persist();
      return this.getSyncOutbox();
    } catch (error) { this.restoreSnapshot(before, typeof error === "undefined" ? null : error); throw error; }
  }

  async markSyncFailure(code, evidence = {}) {
    const before = this.snapshot();
    try {
      const outbox = this.state.syncOutbox = normalizeSyncOutbox(this.state.syncOutbox);
      outbox.lastErrorCode = String(code || "sync_failed").slice(0, 80);
      const batch = outbox.inFlight;
      const target = evidence.rejectedEvent && typeof evidence.rejectedEvent === "object" ? evidence.rejectedEvent : null;
      const targetEvent = target && Array.isArray(batch?.events)
        ? batch.events.find((event) => Number(event.sequence) === Number(target.sequence) && event.id === String(target.id)) : null;
      const isProvedClosureRejection = evidence.statusCode === 409 && code === "hub_sync_usage_bucket_closure_invalid"
        && /^[a-f0-9]{64}$/i.test(String(evidence.requestBodyHash || ""))
        && /^[a-f0-9]{64}$/i.test(String(evidence.envelopeHash || ""))
        && batch && crypto.createHash("sha256").update(JSON.stringify(batch), "utf8").digest("hex") === String(evidence.envelopeHash).toLowerCase()
        && targetEvent?.type === "usage.bucket"
        && crypto.createHash("sha256").update(canonicalJson(targetEvent.payload), "utf8").digest("hex") === String(target.payloadHash || "").toLowerCase()
        && targetEvent.payload.closedAt === null
        && Number(targetEvent.payload.onSeconds) + Number(targetEvent.payload.offSeconds) + Number(targetEvent.payload.unknownSeconds) === 3600;
      if (isProvedClosureRejection) {
        const queued = outbox.events.find((event) => Number(event.sequence) === Number(target.sequence));
        if (queued && isDeepStrictEqual(queued, targetEvent)) {
          outbox.usageClosureRejection = {
            version: 1, status: 409, code: String(code),
            requestBodyHash: String(evidence.requestBodyHash).toLowerCase(),
            envelopeHash: String(evidence.envelopeHash).toLowerCase(),
            streamId: String(batch.streamId), fromSequence: Number(batch.fromSequence), toSequence: Number(batch.toSequence),
            targetSequence: Number(target.sequence), targetEventId: String(target.id),
            targetPayloadHash: String(target.payloadHash).toLowerCase(), rejectedAt: new Date().toISOString(),
          };
        }
      } else if (evidence.syncRequestAttempted === true) {
        // A later ambiguous delivery attempt makes the earlier explicit
        // rejection insufficient evidence for rewriting that request.
        // Retain any already-prepared authorized recovery byte-for-byte.
        if (!outbox.usageClosureRecovery) outbox.usageClosureRejection = null;
      }
      await this.persist();
    } catch (error) { this.restoreSnapshot(before, typeof error === "undefined" ? null : error); throw error; }
  }

  async savePlatform(patch = {}) {
    this.state.platform = { ...(this.state.platform || {}), ...clone(patch), lastError: patch.lastError === undefined ? (this.state.platform || {}).lastError || null : patch.lastError };
    await this.persist();
    return this.getPlatform();
  }

  getHive() {
    return clone(this.state.integrations?.hive || defaultHiveIntegration());
  }

  async saveHive(patch = {}) {
    const before = this.snapshot();
    const existing = this.state.integrations?.hive || defaultHiveIntegration();
    const ignoredDeviceIds = patch.ignoredDeviceIds === undefined ? existing.ignoredDeviceIds : normalizeIds(patch.ignoredDeviceIds);
    const allowed = new Set(["enabled", "configured", "status", "accountFingerprint", "maskedUsername", "adapterVersion", "connectedAt", "lastAttemptAt", "lastSuccessfulPollAt", "lastErrorCode", "lastErrorAt", "reauthRequired", "consecutiveFailures", "ignoredDeviceIds", "ignoredDeviceSummaries", "heatingDeviceCount", "hotWaterDeviceCount", "unsupportedProductCount"]);
    const safePatch = Object.fromEntries(Object.entries(clone(patch)).filter(([key]) => allowed.has(key)));
    if (safePatch.ignoredDeviceSummaries !== undefined) {
      safePatch.ignoredDeviceSummaries = Array.isArray(safePatch.ignoredDeviceSummaries)
        ? safePatch.ignoredDeviceSummaries.slice(0, 100).map((item) => ({ cloudId: String(item?.cloudId || "").slice(0, 256), name: String(item?.name || "Hive device").slice(0, 128), model: String(item?.model || "").slice(0, 128) })).filter((item) => item.cloudId)
        : [];
    }
    this.state.integrations = this.state.integrations || {};
    this.state.integrations.hive = {
      ...defaultHiveIntegration(),
      ...existing,
      ...safePatch,
      ignoredDeviceIds,
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getHive();
  }

  async clearHive() {
    const before = this.snapshot();
    try {
      this.removeDeviceFromStateForProtocol("hive");
      if (this.state.configEntries?.ce_hive) delete this.state.configEntries.ce_hive;
      return await this.saveHive({
        configured: false,
        status: "disconnected",
        accountFingerprint: "",
        maskedUsername: "",
        connectedAt: null,
        lastAttemptAt: null,
        lastSuccessfulPollAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
        reauthRequired: false,
        consecutiveFailures: 0,
        ignoredDeviceIds: [],
        ignoredDeviceSummaries: [],
        heatingDeviceCount: 0,
        hotWaterDeviceCount: 0,
        unsupportedProductCount: 0,
      });
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  getGoogleNest() {
    return clone(this.state.integrations?.googleNest || defaultGoogleNestIntegration());
  }

  getAlexa() {
    const value = this.state.integrations?.alexa || {};
    return clone({ enabled: true, linked: false, status: "disconnected", endpointCount: 0, catalogRevision: null, lastSuccessfulSyncAt: null, lastStatusCheckAt: null, errorCode: null, lastErrorAt: null, directiveReceipts: [], ...value });
  }

  async saveAlexa(patch = {}) {
    const before = this.snapshot();
    const existing = this.state.integrations?.alexa || this.getAlexa();
    const allowed = new Set(["enabled", "linked", "status", "endpointCount", "catalogRevision", "lastSuccessfulSyncAt", "lastStatusCheckAt", "errorCode", "lastErrorAt", "directiveReceipts"]);
    const safePatch = Object.fromEntries(Object.entries(clone(patch)).filter(([key]) => allowed.has(key)));
    if (safePatch.directiveReceipts !== undefined) {
      safePatch.directiveReceipts = Array.isArray(safePatch.directiveReceipts)
        ? safePatch.directiveReceipts.slice(0, 100).map((receipt) => ({
          messageId: String(receipt?.messageId || "").slice(0, 180),
          status: String(receipt?.status || "completed").slice(0, 32),
          response: receipt?.response && typeof receipt.response === "object" ? clone(receipt.response) : null,
          completedAt: receipt?.completedAt || null,
          expiresAt: receipt?.expiresAt || null,
        })).filter((receipt) => receipt.messageId)
        : [];
    }
    this.state.integrations = this.state.integrations || {};
    const currentReceipts = Array.isArray(existing.directiveReceipts) ? existing.directiveReceipts : [];
    const nextReceipts = safePatch.directiveReceipts === undefined ? currentReceipts : safePatch.directiveReceipts;
    this.state.integrations.alexa = { enabled: true, linked: false, status: "disconnected", endpointCount: 0, catalogRevision: null, lastSuccessfulSyncAt: null, lastStatusCheckAt: null, errorCode: null, lastErrorAt: null, directiveReceipts: [], ...existing, ...safePatch, directiveReceipts: nextReceipts, updatedAt: new Date().toISOString() };
    try { await this.persist(); } catch (error) { this.restoreSnapshot(before, typeof error === "undefined" ? null : error); throw error; }
    return this.getAlexa();
  }

  async saveGoogleNest(patch = {}) {
    const before = this.snapshot();
    const existing = this.state.integrations?.googleNest || defaultGoogleNestIntegration();
    const allowed = new Set(["enabled", "configured", "status", "releaseChannel", "accountFingerprint", "connectedAt", "lastAuthorizationAttemptAt", "lastSuccessfulPollAt", "nextPollAt", "lastErrorCode", "lastErrorAt", "reauthRequired", "consecutiveFailures", "thermostatDeviceCount", "unsupportedDeviceCount", "ignoredDeviceIds", "ignoredDeviceSummaries"]);
    const safePatch = Object.fromEntries(Object.entries(clone(patch)).filter(([key]) => allowed.has(key)));
    if (safePatch.ignoredDeviceIds !== undefined) safePatch.ignoredDeviceIds = normalizeIds(safePatch.ignoredDeviceIds);
    if (safePatch.ignoredDeviceSummaries !== undefined) {
      safePatch.ignoredDeviceSummaries = Array.isArray(safePatch.ignoredDeviceSummaries)
        ? safePatch.ignoredDeviceSummaries.slice(0, 100).map((item) => ({ identityHash: String(item?.identityHash || "").slice(0, 64), name: String(item?.name || "Google Nest thermostat").slice(0, 128), model: String(item?.model || "").slice(0, 128) })).filter((item) => item.identityHash)
        : [];
    }
    this.state.integrations = this.state.integrations || {};
    this.state.integrations.googleNest = { ...defaultGoogleNestIntegration(), ...existing, ...safePatch, ignoredDeviceIds: safePatch.ignoredDeviceIds === undefined ? normalizeIds(existing.ignoredDeviceIds) : safePatch.ignoredDeviceIds, updatedAt: new Date().toISOString() };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getGoogleNest();
  }

  async clearGoogleNest() {
    const before = this.snapshot();
    try {
      this.removeDeviceFromStateForProtocol("google_nest");
      if (this.state.configEntries?.ce_google_nest) delete this.state.configEntries.ce_google_nest;
      return await this.saveGoogleNest({ configured: false, status: "disconnected", releaseChannel: "sandbox_beta", accountFingerprint: "", connectedAt: null, lastAuthorizationAttemptAt: null, lastSuccessfulPollAt: null, nextPollAt: null, lastErrorCode: null, lastErrorAt: null, reauthRequired: false, consecutiveFailures: 0, thermostatDeviceCount: 0, unsupportedDeviceCount: 0, ignoredDeviceIds: [], ignoredDeviceSummaries: [] });
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  getHeatingDemandController() {
    return clone(normalizeHeatingDemandControllerState(this.state.heatingDemandController));
  }

  async saveHeatingDemandControllerConfig(config = {}) {
    const before = this.snapshot();
    const current = normalizeHeatingDemandControllerState(this.state.heatingDemandController);
    const next = normalizeHeatingDemandControllerState({ ...current, config: { ...current.config, ...clone(config) } });
    this.state.heatingDemandController = next;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getHeatingDemandController();
  }

  async saveHeatingDemandControllerRuntime(runtime = {}) {
    const before = this.snapshot();
    const current = normalizeHeatingDemandControllerState(this.state.heatingDemandController);
    this.state.heatingDemandController = normalizeHeatingDemandControllerState({
      ...current,
      runtime: { ...current.runtime, ...clone(runtime) },
    });
    // When only the evaluation timing moved there is no decision or command to protect,
    // so it can share the next write instead of rewriting the whole Store by itself.
    // lastEvaluationAt also contributes to incident identity and stays durable.
    const decision = ({ lastEvaluationDurationMs, ...rest } = {}) => JSON.stringify(rest);
    if (decision(current.runtime) === decision(this.state.heatingDemandController.runtime)) {
      this.schedulePersist();
      return clone(this.state.heatingDemandController);
    }
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getHeatingDemandController();
  }

  async resetHeatingDemandControllerRuntime() {
    return this.saveHeatingDemandControllerRuntime({
      ...DEFAULT_HEATING_DEMAND_RUNTIME,
      status: "waiting_for_devices",
      lastEvaluationError: null,
      lastCommand: null,
      commandPending: null,
      lastPhysicalActuationVerifiedAt: null,
    });
  }

  updateHeatingDemandControllerDeviceReferences(fromId, toId = null) {
    const controller = normalizeHeatingDemandControllerState(this.state.heatingDemandController);
    const source = String(fromId || "");
    const target = toId ? String(toId) : null;
    if (!source) return false;
    let changed = false;
    if (controller.config.boilerDeviceId === source) {
      controller.config.boilerDeviceId = target;
      changed = true;
    }
    const nextRadiators = controller.config.radiatorDeviceIds
      .map((id) => id === source ? target : id)
      .filter(Boolean);
    if (JSON.stringify(nextRadiators) !== JSON.stringify(controller.config.radiatorDeviceIds)) {
      controller.config.radiatorDeviceIds = [...new Set(nextRadiators)];
      changed = true;
    }
    if (changed) {
      controller.runtime = {
        ...controller.runtime,
        status: "degraded",
        lastEvaluationError: target ? null : "mapped_device_removed",
        commandPending: null,
      };
      this.state.heatingDemandController = controller;
    }
    return changed;
  }

  removeDeviceFromStateForProtocol(protocol) {
    const requested = String(protocol || "").trim().toLowerCase();
    const ids = Object.values(this.state.devices || {})
      .filter((device) => String(device.protocol || "").toLowerCase() === requested)
      .map((device) => String(device.id));
    ids.forEach((id) => this.removeDeviceFromState(id));
    return ids;
  }

  getConfigEntries() {
    return clone(this.state.configEntries || {});
  }

  async saveConfigEntry(entry) {
    if (!entry || !entry.entry_id || !entry.domain) throw new Error("config entry requires entry_id and domain");
    const key = String(entry.entry_id);
    const next = clone(entry);
    if (JSON.stringify(this.state.configEntries[key]) === JSON.stringify(next)) return clone(this.state.configEntries[key]);
    this.state.configEntries[key] = next;
    await this.persist();
    return clone(this.state.configEntries[key]);
  }

  async deleteConfigEntry(entryId) {
    const key = String(entryId || "").trim();
    if (!key || !this.state.configEntries?.[key]) return false;
    const before = this.snapshot();
    delete this.state.configEntries[key];
    try {
      await this.persist();
      return true;
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }

  listRemoteBindings() {
    return Object.values(this.state.remoteBindings || {}).map(clone);
  }

  async saveRemoteBinding(binding) {
    if (!binding || !binding.id) throw new Error("binding.id is required");
    this.state.remoteBindings[String(binding.id)] = clone(binding);
    await this.persist();
    return clone(this.state.remoteBindings[String(binding.id)]);
  }

  async deleteRemoteBinding(id) {
    const existed = Boolean((this.state.remoteBindings || {})[id]);
    if (existed) {
      delete this.state.remoteBindings[id];
      await this.persist();
    }
    return existed;
  }

  async factoryReset() {
    this.state = initialState();
    await this.persist();
    return this.snapshot();
  }

  getCloudflare() {
    return clone(this.state.cloudflare || { mode: "disabled", hostname: "", token: "" });
  }

  async saveCloudflare(input = {}) {
    const existing = this.state.cloudflare || {};
    this.state.cloudflare = {
      ...existing,
      ...clone(input),
      mode: String(input.mode || existing.mode || "disabled"),
      hostname: String(input.hostname === undefined ? (existing.hostname || "") : input.hostname).trim(),
      token: String(input.token === undefined ? (existing.token || "") : input.token).trim(),
      updatedAt: new Date().toISOString(),
    };
    await this.persist();
    return this.getCloudflare();
  }

  listAutomations() {
    return Object.values(this.state.legacyAutomations || {}).map(clone).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  getAutomation(id) {
    const automation = (this.state.legacyAutomations || {})[id];
    return automation ? clone(automation) : null;
  }

  async saveAutomation(input, id = crypto.randomUUID()) {
    if (!input || !input.name || !input.trigger || !Array.isArray(input.actions)) {
      throw new Error("automation requires name, trigger and actions");
    }
    const automation = {
      id,
      name: String(input.name).trim(),
      enabled: input.enabled !== false,
      trigger: clone(input.trigger),
      triggers: clone(input.triggers || (Array.isArray(input.trigger) ? input.trigger : [input.trigger])),
      conditions: clone(input.conditions || []),
      actions: clone(input.actions),
      mode: String(input.mode || "single"),
      cooldownMs: Number.isFinite(Number(input.cooldownMs)) ? Math.max(0, Number(input.cooldownMs)) : 2000,
      updatedAt: new Date().toISOString(),
    };
    this.state.legacyAutomations[id] = automation;
    await this.persist();
    return clone(automation);
  }

  async deleteAutomation(id) {
    const existed = Boolean((this.state.legacyAutomations || {})[id]);
    delete this.state.legacyAutomations[id];
    if (existed) await this.persist();
    return existed;
  }

  nativeAutomationState() {
    return {
      automations: clone(this.state.automations || {}),
      automationTriggers: clone(this.state.automationTriggers || {}),
      automationActions: clone(this.state.automationActions || {}),
      automationOccurrences: clone(this.state.automationOccurrences || {}),
      automationExecutions: clone(this.state.automationExecutions || []),
      automationIdempotency: clone(this.state.automationIdempotency || {}),
      automationRuntime: clone(this.state.automationRuntime || {}),
    };
  }

  async mutateNativeAutomation(mutator) {
    return this.mutateAtomically((state) => mutator(state));
  }

  listNativeAutomations() {
    return Object.values(this.state.automations || {}).filter((item) => item && typeof item === "object" && item.id).map(clone).sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)));
  }

  getNativeAutomation(id) {
    const value = (this.state.automations || {})[String(id || "")];
    if (!value) return null;
    const trigger = Object.values(this.state.automationTriggers || {}).find((candidate) => candidate.automationId === value.id) || null;
    const actions = Object.values(this.state.automationActions || {}).filter((candidate) => candidate.automationId === value.id).sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder));
    return { automation: clone(value), trigger: clone(trigger), actions: clone(actions) };
  }

  listNativeTriggers(automationId = null) {
    return Object.values(this.state.automationTriggers || {}).filter((item) => automationId === null || item.automationId === String(automationId)).map(clone);
  }

  listNativeActions(automationId = null) {
    return Object.values(this.state.automationActions || {}).filter((item) => automationId === null || item.automationId === String(automationId)).sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder)).map(clone);
  }

  listNativeActionsForDevice(deviceId) {
    return this.listNativeActions().filter((item) => item.deviceId === String(deviceId));
  }

  automationIdsForDevice(deviceId) {
    return [...new Set(this.listNativeActionsForDevice(deviceId).map((item) => String(item.automationId || "")).filter(Boolean))];
  }

  getAutomationOccurrence(id) {
    const value = this.state.automationOccurrences?.[String(id || "")];
    return value ? clone(value) : null;
  }

  listAutomationOccurrences(automationId = null) {
    return Object.values(this.state.automationOccurrences || {}).filter((item) => automationId === null || item.automationId === String(automationId)).map(clone);
  }

  async addEvent(event, { deferPersist = false } = {}) {
    this.state.events.unshift({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...clone(event),
    });
    this.state.events = this.state.events.slice(0, 500);
    if (deferPersist) {
      this.schedulePersist();
      return;
    }
    await this.persist();
  }

  listEvents(limit = 100) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return clone(this.state.events.slice(0, safeLimit));
  }

  getActivityState() {
    return clone(this.state.activity || initialActivityState());
  }

  async setActivityRuntime(patch = {}) {
    const before = this.snapshot();
    this.state.activity = { ...initialActivityState(), ...(this.state.activity || {}), ...clone(patch) };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getActivityState();
  }

  async appendActivity(record = {}, incidentEnvelope = null) {
    const before = this.snapshot();
    const activity = this.state.activity || initialActivityState();
    const occurredAt = String(record.occurredAt || new Date().toISOString());
    const next = {
      ...clone(record),
      schemaVersion: 1,
      id: String(record.id || crypto.randomUUID()),
      sequence: Number(activity.nextSequence || 1),
      occurredAt,
      updatedAt: String(record.updatedAt || occurredAt),
    };
    activity.nextSequence = next.sequence + 1;
    activity.records = [next, ...(activity.records || [])]
      .filter((entry) => isRetainedActivityRecord(entry))
      .slice(0, Number(activity.maxRecords || ACTIVITY_MAX_RECORDS));
    this.state.activity = activity;
    if (incidentEnvelope) this.queueIncidentEnvelopeInState(incidentEnvelope);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(next);
  }

  async updateActivity(id, patch = {}) {
    await this.pruneActivity();
    const before = this.snapshot();
    const index = (this.state.activity?.records || []).findIndex((record) => String(record.id) === String(id));
    if (index < 0) return null;
    const existing = this.state.activity.records[index];
    this.state.activity.records[index] = {
      ...existing,
      ...clone(patch),
      id: existing.id,
      sequence: existing.sequence,
      schemaVersion: 1,
      updatedAt: String(patch.updatedAt || new Date().toISOString()),
    };
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(this.state.activity.records[index]);
  }

  listActivity({ limit = 50, before = "", cursor = "", deviceId = "", severity = "", category = "" } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const beforeSequence = before || cursor ? Number(before || cursor) : Number.POSITIVE_INFINITY;
    const normalizedDeviceId = String(deviceId || "");
    const normalizedSeverity = String(severity || "").toLowerCase();
    const normalizedCategory = String(category || "").toLowerCase();
    const records = (this.state.activity?.records || [])
      .filter((record) => isRetainedActivityRecord(record))
      .filter((record) => Number(record.sequence || 0) < beforeSequence)
      .filter((record) => {
        if (!normalizedDeviceId) return true;
        const recordDeviceId = String(record.device?.id || record.deviceId || "");
        return normalizedDeviceId === "hub" ? !recordDeviceId : recordDeviceId === normalizedDeviceId;
      })
      .filter((record) => !normalizedSeverity || String(record.severity || "").toLowerCase() === normalizedSeverity)
      .filter((record) => !normalizedCategory || String(record.category || "").toLowerCase() === normalizedCategory)
      .sort((a, b) => Number(b.sequence || 0) - Number(a.sequence || 0));
    const page = records.slice(0, safeLimit);
    return {
      records: clone(page),
      nextCursor: page.length === safeLimit ? String(page[page.length - 1].sequence) : null,
      hasMore: records.length > page.length,
    };
  }

  listActivityDevices() {
    const devices = new Map();
    let hubSeen = false;
    for (const record of this.state.activity?.records || []) {
      const device = record.device && typeof record.device === "object" ? record.device : null;
      const id = String(device?.id || record.deviceId || "");
      if (!id) {
        hubSeen = true;
        continue;
      }
      if (!devices.has(id)) devices.set(id, { id, name: String(device?.name || id) });
    }
    const result = [...devices.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (hubSeen) result.unshift({ id: "hub", name: "Hub" });
    return result;
  }

  activityDeviceFilters() {
    return this.listActivityDevices();
  }

  async pruneActivity(now = new Date()) {
    const before = this.snapshot();
    const activity = this.state.activity || initialActivityState();
    const retained = (activity.records || []).filter((entry) => isRetainedActivityRecord(entry, now)).slice(0, Number(activity.maxRecords || ACTIVITY_MAX_RECORDS));
    const changed = retained.length !== (activity.records || []).length || retained.some((entry, index) => entry.id !== activity.records[index]?.id);
    if (!changed) return this.getActivityState();
    activity.records = retained;
    this.state.activity = activity;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getActivityState();
  }

  getActiveIncident(incidentId) {
    const value = this.state.activity?.activeIncidents?.[String(incidentId || "")];
    return value ? clone(value) : null;
  }

  async saveActiveIncident(incidentId, value) {
    const key = String(incidentId || "").trim();
    if (!key) throw new Error("incidentId is required");
    const before = this.snapshot();
    if (!this.state.activity) this.state.activity = initialActivityState();
    if (!this.state.activity.activeIncidents) this.state.activity.activeIncidents = {};
    if (value === null || value === undefined) delete this.state.activity.activeIncidents[key];
    else this.state.activity.activeIncidents[key] = clone(value);
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return this.getActiveIncident(key);
  }

  async resolveActiveIncident(incidentId, resolvedAt = new Date().toISOString()) {
    const existing = this.getActiveIncident(incidentId);
    if (!existing) return null;
    return this.saveActiveIncident(incidentId, { ...existing, state: "resolved", resolvedAt: String(resolvedAt) });
  }

  listPendingIncidentEnvelopes(limit = 50) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    return clone((this.state.incidentOutbox?.pending || []).slice(0, safeLimit));
  }

  pendingIncidentEnvelopes(limit = 50) {
    return this.listPendingIncidentEnvelopes(limit);
  }

  async queueIncidentEnvelope(envelope) {
    if (!envelope || !envelope.incidentId) throw new Error("incident envelope requires incidentId");
    const before = this.snapshot();
    const entry = this.queueIncidentEnvelopeInState(envelope);
    if (!entry) return null;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return clone(entry);
  }

  queueIncidentEnvelopeInState(envelope) {
    if (!envelope || !envelope.incidentId) throw new Error("incident envelope requires incidentId");
    if (!this.state.incidentOutbox) this.state.incidentOutbox = normalizeIncidentOutbox();
    const incidentId = String(envelope.incidentId);
    const revision = Number(envelope.revision || 1);
    const pending = this.state.incidentOutbox.pending || [];
    const existing = pending.find((entry) => String(entry.envelope?.id || entry.id || "") === String(envelope.id || "") || (String(entry.envelope?.incidentId || "") === incidentId && Number(entry.envelope?.revision || 0) === revision));
    if (existing) return clone(existing);
    const entry = {
      id: String(envelope.id || crypto.randomUUID()),
      envelope: clone(envelope),
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    if (pending.length >= 10_000) throw Object.assign(new Error("The durable incident backlog has reached its safety bound"), { code: "sync_critical_backlog_full" });
    const projection = nativeIncidentSyncProjection(envelope, this.state);
    if (projection) enqueueSyncEventInState(this.state, "incident.transition", projection.incidentKey, projection, { critical: true, dedupeRevision: projection.revision });
    this.state.incidentOutbox.pending = [...pending, entry];
    this.state.incidentOutbox.lastError = null;
    return entry;
  }

  async acknowledgeIncidentEnvelopes(ids = []) {
    const requested = new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || "")).filter(Boolean));
    if (!requested.size) return { acknowledged: 0, pending: this.listPendingIncidentEnvelopes() };
    const before = this.snapshot();
    if (!this.state.incidentOutbox) this.state.incidentOutbox = normalizeIncidentOutbox();
    const now = new Date().toISOString();
    const remaining = [];
    let acknowledged = 0;
    for (const entry of this.state.incidentOutbox.pending || []) {
      if (requested.has(String(entry.id)) || requested.has(String(entry.envelope?.id || "")) || requested.has(String(entry.envelope?.incidentId || ""))) {
        this.state.incidentOutbox.acknowledged[String(entry.id)] = { acknowledgedAt: now, incidentId: entry.envelope?.incidentId || null, revision: entry.envelope?.revision || 0 };
        acknowledged += 1;
      } else remaining.push(entry);
    }
    this.state.incidentOutbox.pending = remaining;
    this.state.incidentOutbox.lastUploadAt = now;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
    return { acknowledged, pending: this.listPendingIncidentEnvelopes() };
  }

  async markIncidentUploadError(message) {
    const before = this.snapshot();
    if (!this.state.incidentOutbox) this.state.incidentOutbox = normalizeIncidentOutbox();
    this.state.incidentOutbox.lastError = String(message || "Incident upload failed");
    for (const entry of this.state.incidentOutbox.pending || []) entry.attempts = Number(entry.attempts || 0) + 1;
    try {
      await this.persist();
    } catch (error) {
      this.restoreSnapshot(before, typeof error === "undefined" ? null : error);
      throw error;
    }
  }
}

module.exports = { Store, initialState, initialActivityState, isInfrastructureDevice, nativeControlId, normalizeHeatingDemandControllerState };
