const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  DEFAULT_HEATING_DEMAND_CONFIG,
  HeatingDemandController,
  evaluateHeatingDemand,
  evaluateRadiatorDemand,
  buildReadOnlyVerification,
} = require("../src/heatingDemandController");

const NOW = Date.parse("2026-09-05T12:00:00.000Z");

function snapshot(overrides = {}) {
  return {
    deviceId: "device",
    name: "Device",
    protocol: "virtual",
    mode: "off",
    action: "idle",
    targetTemperature: 20,
    currentTemperature: 20,
    heatDemand: undefined,
    available: true,
    fresh: true,
    observedAt: new Date(NOW - 30_000).toISOString(),
    temperatureWritable: true,
    modeWritable: true,
    ...overrides,
  };
}

function device(id, label, attributes = {}) {
  const surface = {
    id: `${id}:surface`,
    sourceId: `${id}:surface`,
    deviceId: id,
    haEntityId: `climate.${id}`,
    name: id,
    domain: "climate",
    state: attributes.hvac_mode || "off",
    available: true,
    visibility: "household",
    sourceEntityIds: [],
    serviceRoutes: {
      "climate.set_hvac_mode": { entityId: `${id}:surface`, serviceId: "climate.set_hvac_mode" },
      "climate.set_temperature": { entityId: `${id}:surface`, serviceId: "climate.set_temperature" },
    },
    attributes: {
      hvac_mode: "off",
      hvac_modes: ["off", "heat"],
      temperature: 20,
      current_temperature: 20,
      min_temp: 5,
      max_temp: 35,
      ...attributes,
    },
    capability: {
      readable: true,
      writable: true,
      bindings: [
        { serviceId: "climate.set_hvac_mode" },
        { serviceId: "climate.set_temperature" },
      ],
    },
  };
  return {
    id,
    name: id,
    protocol: "virtual",
    labels: [label],
    labelIds: [label],
    areaId: "room-1",
    available: true,
    updatedAt: new Date(NOW - 30_000).toISOString(),
    setup: { status: "ready" },
    state: {},
    presentation: { status: "ready", surfaces: { [surface.id]: surface } },
  };
}

test("multiple Boiler candidates are never guessed when enabling", () => {
  const boilers = [device("boiler-1", "boiler"), device("boiler-2", "boiler")];
  assert.throws(() => require("../src/heatingDemandController").normalizeHeatingDemandConfig({ enabled: true, radiatorDeviceIds: ["radiator"] }, [...boilers, device("radiator", "radiator")]), (error) => error.code === "multiple_boilers_require_selection");
});

function fakeStore(config, initialRuntime = {}) {
  let storedConfig = { ...config };
  let storedRuntime = { ...initialRuntime };
  return {
    getHeatingDemandController: () => ({ config: { ...storedConfig }, runtime: { ...storedRuntime } }),
    saveHeatingDemandControllerConfig: async (next) => { storedConfig = { ...storedConfig, ...next }; return { config: storedConfig, runtime: storedRuntime }; },
    saveHeatingDemandControllerRuntime: async (next) => { storedRuntime = { ...storedRuntime, ...next }; return { config: storedConfig, runtime: storedRuntime }; },
  };
}

test("radiator demand uses off, deadband, explicit demand and stale-state safety", () => {
  const config = { ...DEFAULT_HEATING_DEMAND_CONFIG, deadbandCelsius: 0.3 };
  assert.equal(evaluateRadiatorDemand(snapshot({ mode: "off" }), config).demand, "off");
  assert.equal(evaluateRadiatorDemand(snapshot({ mode: "heat", targetTemperature: 20.2, currentTemperature: 20 }), config).demand, "satisfied");
  assert.equal(evaluateRadiatorDemand(snapshot({ mode: "heat", targetTemperature: 20.4, currentTemperature: 20 }), config).demand, "calling");
  assert.equal(evaluateRadiatorDemand(snapshot({ mode: "heat", heatDemand: true }), config).demand, "calling");
  assert.equal(evaluateRadiatorDemand(snapshot({ fresh: false }), config).demand, "unknown");
  assert.equal(evaluateRadiatorDemand(snapshot({ available: false }), config).demand, "unavailable");
});

test("heating demand requests heat, releases it, and holds unknown state during grace", () => {
  const config = { ...DEFAULT_HEATING_DEMAND_CONFIG, unknownGraceSeconds: 300 };
  const boiler = snapshot({ deviceId: "boiler", mode: "off" });
  const calling = snapshot({ deviceId: "radiator", mode: "heat", targetTemperature: 21, currentTemperature: 19 });
  const satisfied = snapshot({ deviceId: "radiator", mode: "heat", targetTemperature: 19, currentTemperature: 19 });
  assert.equal(evaluateHeatingDemand({ boiler, radiators: [calling], config }).desiredBoilerMode, "heat");
  assert.equal(evaluateHeatingDemand({ boiler, radiators: [satisfied], config }).desiredBoilerMode, "off");
  assert.equal(evaluateHeatingDemand({ boiler, radiators: [snapshot({ deviceId: "radiator", fresh: false })], config, runtime: { unknownSince: new Date(NOW).toISOString() }, now: NOW + 60_000 }).desiredBoilerMode, null);
  assert.equal(evaluateHeatingDemand({ boiler, radiators: [snapshot({ deviceId: "radiator", fresh: false })], config, runtime: { unknownSince: new Date(NOW - 301_000).toISOString() }, now: NOW }).desiredBoilerMode, "off");
});

test("read-only verification never invokes the command executor and reports zero writes", () => {
  const boiler = device("boiler", "boiler", { hvac_mode: "off" });
  const radiator = device("radiator", "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 });
  const verification = buildReadOnlyVerification({
    controllerConfig: { ...DEFAULT_HEATING_DEMAND_CONFIG, boilerDeviceId: "boiler", radiatorDeviceIds: ["radiator"] },
    devices: [boiler, radiator],
    integrations: {},
    now: NOW,
  });
  assert.equal(verification.writesAttempted, 0);
  assert.equal(verification.physicalActuationVerified, false);
  assert.match(verification.note, /Read-only/);
  assert.ok(verification.checks.some((check) => check.name === "command_adapter_validation"));
});

test("read-only provider checks stay protocol-neutral for Zigbee, Matter, Hive and Google Nest", () => {
  const integrationFor = {
    zigbee: { configured: true, connected: true, reachable: true, status: "connected", service: { running: true } },
    matter: { configured: true, connected: true, reachable: true, status: "connected", service: { running: true } },
    hive: { configured: true, connected: true, reachable: true, status: "connected", service: { running: true } },
    googleNest: { configured: true, connected: true, reachable: true, status: "connected", service: { running: true } },
  };
  for (const [protocol, integrationKey] of [["zigbee", "zigbee"], ["matter", "matter"], ["hive", "hive"], ["google_nest", "googleNest"]]) {
    const boiler = { ...device(`${protocol}-boiler`, "boiler"), protocol };
    const radiator = { ...device(`${protocol}-radiator`, "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 }), protocol };
    const result = buildReadOnlyVerification({ controllerConfig: { boilerDeviceId: boiler.id, radiatorDeviceIds: [radiator.id] }, devices: [boiler, radiator], integrations: { [integrationKey]: integrationFor[integrationKey] }, now: NOW });
    assert.equal(result.writesAttempted, 0);
    assert.equal(result.physicalActuationVerified, false);
    assert.equal(result.checks.find((check) => check.name === "provider_connectivity").result, "pass");
  }
});

test("controller is disabled by default and controls a mapped boiler only after explicit enablement", async () => {
  const boiler = device("boiler", "boiler", { hvac_mode: "off", temperature: 30 });
  const radiator = device("radiator", "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 });
  const devices = [boiler, radiator];
  const writes = [];
  const store = fakeStore({ ...DEFAULT_HEATING_DEMAND_CONFIG, boilerDeviceId: "boiler", radiatorDeviceIds: ["radiator"] });
  const controller = new HeatingDemandController({
    store,
    eventBus: new EventEmitter(),
    getDevices: () => devices,
    getIntegrations: () => ({}),
    executeAction: async (action) => { writes.push(action); },
    now: () => NOW,
    activity: { record: async () => {} },
  });
  await controller.evaluate({ execute: true });
  assert.equal(writes.length, 0);
  await controller.configure({ ...DEFAULT_HEATING_DEMAND_CONFIG, enabled: true, boilerDeviceId: "boiler", radiatorDeviceIds: ["radiator"], requestTemperatureEnabled: false });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].serviceId, "climate.set_hvac_mode");
  assert.deepEqual(writes[0].data, { hvac_mode: "heat" });
  boiler.presentation.surfaces["boiler:surface"].attributes.hvac_mode = "heat";
  await controller.evaluate({ execute: true });
  assert.equal(writes.length, 1);
  radiator.presentation.surfaces["radiator:surface"].attributes.temperature = 19;
  radiator.presentation.surfaces["radiator:surface"].attributes.current_temperature = 19;
  await controller.evaluate({ execute: true });
  assert.equal(writes.length, 2);
  assert.equal(writes[1].serviceId, "climate.set_hvac_mode");
  assert.deepEqual(writes[1].data, { hvac_mode: "off" });
  await controller.stop();
});

test("restart clears only the transient pending marker and does not send a command", async () => {
  const boiler = device("boiler", "boiler", { hvac_mode: "heat" });
  const radiator = device("radiator", "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 });
  const store = fakeStore({ ...DEFAULT_HEATING_DEMAND_CONFIG, enabled: true, boilerDeviceId: "boiler", radiatorDeviceIds: ["radiator"] }, { commandPending: { desiredMode: "heat" }, lastPhysicalActuationVerifiedAt: "2026-09-05T11:00:00.000Z" });
  let writes = 0;
  const controller = new HeatingDemandController({ store, getDevices: () => [boiler, radiator], getIntegrations: () => ({}), executeAction: async () => { writes += 1; }, now: () => NOW });
  assert.equal(controller.status().runtime.commandPending, null);
  await controller.start();
  assert.equal(store.getHeatingDemandController().runtime.commandPending, null);
  assert.equal(writes, 0);
  await controller.stop();
});

test("stop drains an in-flight evaluation and rejects late device reconciliation writes", async () => {
  const config = { ...DEFAULT_HEATING_DEMAND_CONFIG, boilerDeviceId: null, radiatorDeviceIds: [] };
  const store = fakeStore(config);
  let runtimeSaves = 0;
  const saveRuntime = store.saveHeatingDemandControllerRuntime;
  store.saveHeatingDemandControllerRuntime = async (runtime) => {
    runtimeSaves += 1;
    return saveRuntime(runtime);
  };
  let releaseIntegrations;
  const integrationsReady = new Promise((resolve) => { releaseIntegrations = resolve; });
  const controller = new HeatingDemandController({
    store,
    getDevices: () => [],
    getIntegrations: () => integrationsReady,
    activity: { record: async () => {} },
    now: () => NOW,
  });

  const evaluation = controller.evaluate({ execute: false });
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = controller.stop();
  releaseIntegrations({});
  await Promise.all([evaluation, stopping]);
  const savesAfterStop = runtimeSaves;

  await controller.evaluate({ reason: "late_test", execute: false });
  await controller.reconcileDeviceChange(device("late-radiator", "radiator"), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtimeSaves, savesAfterStop, "stopped controller ignores late evaluations and device reconciliation");
});

test("command failures use a bounded exponential retry window", async () => {
  const boiler = device("boiler", "boiler", { hvac_mode: "off" });
  const radiator = device("radiator", "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 });
  const store = fakeStore({ ...DEFAULT_HEATING_DEMAND_CONFIG, enabled: true, boilerDeviceId: "boiler", radiatorDeviceIds: ["radiator"], requestTemperatureEnabled: false });
  let now = NOW;
  let writes = 0;
  const controller = new HeatingDemandController({
    store,
    getDevices: () => [boiler, radiator],
    getIntegrations: () => ({}),
    executeAction: async () => { writes += 1; throw Object.assign(new Error("provider unavailable"), { code: "provider_unavailable" }); },
    now: () => now,
    activity: { record: async () => {} },
  });
  await controller.evaluate({ execute: true });
  const firstFailure = store.getHeatingDemandController().runtime;
  assert.equal(writes, 1);
  assert.equal(firstFailure.consecutiveFailures, 1);
  assert.equal(firstFailure.retryDelaySeconds, 15);
  assert.ok(firstFailure.nextRetryAt);
  await controller.evaluate({ execute: true });
  assert.equal(writes, 1);
  now += 15_000;
  await controller.evaluate({ execute: true });
  const secondFailure = store.getHeatingDemandController().runtime;
  assert.equal(writes, 2);
  assert.equal(secondFailure.consecutiveFailures, 2);
  assert.equal(secondFailure.retryDelaySeconds, 30);
  assert.ok(secondFailure.nextRetryAt);
});

test("store-side mapping cleanup disables safely when a mapped device disappears", async () => {
  const store = fakeStore({ ...DEFAULT_HEATING_DEMAND_CONFIG, enabled: true, boilerDeviceId: "boiler", radiatorDeviceIds: ["radiator"] });
  const controller = new HeatingDemandController({ store, getDevices: () => [], activity: { record: async () => {} }, now: () => NOW });
  await controller.syncMappings();
  const saved = store.getHeatingDemandController();
  assert.equal(saved.config.enabled, false);
  assert.equal(saved.config.boilerDeviceId, null);
  assert.deepEqual(saved.config.radiatorDeviceIds, []);
});

function temperatureOnlyBoiler(id, attributes = {}) {
  const boiler = device(id, "boiler", { hvac_mode: undefined, hvac_modes: undefined, min_temp: 5, max_temp: 30, temperature: 28.5, current_temperature: 24.7, ...attributes });
  const surface = boiler.presentation.surfaces[`${id}:surface`];
  surface.state = "28.5";
  delete surface.attributes.hvac_mode;
  delete surface.attributes.hvac_modes;
  delete surface.serviceRoutes["climate.set_hvac_mode"];
  surface.capability.bindings = [{ serviceId: "climate.set_temperature" }];
  return boiler;
}

test("a boiler without a writable mode is switched by 30°C request and 10°C standby temperatures", async () => {
  const boiler = temperatureOnlyBoiler("tado");
  const radiator = device("radiator", "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 });
  const devices = [boiler, radiator];
  const writes = [];
  let clock = NOW;
  const store = fakeStore({ ...DEFAULT_HEATING_DEMAND_CONFIG, boilerDeviceId: "tado", radiatorDeviceIds: ["radiator"] });
  const controller = new HeatingDemandController({ store, eventBus: new EventEmitter(), getDevices: () => devices, getIntegrations: () => ({}),
    executeAction: async (action) => { writes.push(action); }, now: () => clock, activity: { record: async () => {} } });
  const boilerSurface = boiler.presentation.surfaces["tado:surface"];
  const radiatorSurface = radiator.presentation.surfaces["radiator:surface"];

  await controller.configure({ ...DEFAULT_HEATING_DEMAND_CONFIG, enabled: true, boilerDeviceId: "tado", radiatorDeviceIds: ["radiator"] });
  assert.deepEqual(writes.map((row) => [row.serviceId, row.data]), [["climate.set_temperature", { temperature: 30 }]],
    "a calling radiator must request heat by temperature only, never by an unsupported mode");
  boilerSurface.attributes.temperature = 30;
  await controller.evaluate({ execute: true });
  assert.equal(writes.length, 1, "the observed 30°C target confirms the request without a repeat");
  assert.equal(controller.status().runtime?.lastCommand?.result ?? store.getHeatingDemandController().runtime.lastCommand.result, "observed");

  radiatorSurface.attributes.temperature = 19;
  await controller.evaluate({ execute: true });
  assert.deepEqual(writes[1], { deviceId: "tado", serviceId: "climate.set_temperature", data: { temperature: 10 } },
    "satisfied demand must release heat by dropping to the 10°C standby");
  boilerSurface.attributes.temperature = 10;
  await controller.evaluate({ execute: true });
  assert.equal(writes.length, 2);

  // An outside change (for example the boiler's own schedule) is put back after the cooldown.
  clock = NOW + 60_000;
  boilerSurface.attributes.temperature = 21;
  await controller.evaluate({ execute: true });
  assert.deepEqual(writes[2]?.data, { temperature: 10 });
  await controller.stop();
});

test("temperature-switched boilers clamp to the advertised range and refuse an inverted configuration", () => {
  const boiler = temperatureOnlyBoiler("narrow", { min_temp: 12, max_temp: 25 });
  const radiator = device("radiator", "radiator", { hvac_mode: "heat", temperature: 21, current_temperature: 19 });
  const verification = buildReadOnlyVerification({ controllerConfig: { ...DEFAULT_HEATING_DEMAND_CONFIG, boilerDeviceId: "narrow", radiatorDeviceIds: ["radiator"] }, devices: [boiler, radiator], now: NOW });
  const ready = verification.checks.find((check) => check.name === "boiler_climate_ready");
  assert.equal(ready.result, "pass");
  assert.match(ready.detail, /25°C to call for heat, 12°C standby/);
  assert.deepEqual(verification.validationResults.map((row) => row.result), [true, true]);
  assert.equal(verification.writesAttempted, 0);
  assert.throws(() => new HeatingDemandController({ store: fakeStore({}), eventBus: new EventEmitter(), getDevices: () => [boiler, radiator], getIntegrations: () => ({}) })
    .config.call({ store: fakeStore({ ...DEFAULT_HEATING_DEMAND_CONFIG, standbyTemperatureCelsius: 30, requestTemperatureCelsius: 30 }), getDevices: () => [boiler, radiator] }), { code: "invalid_boiler_temperatures" });
});

test("boilers with a writable mode keep heat/off mode control unchanged", () => {
  const evaluation = evaluateHeatingDemand({ boiler: snapshot({ modeWritable: true, temperatureWritable: true, range: { min: 5, max: 35 } }),
    radiators: [snapshot({ deviceId: "r", mode: "heat", action: "heat" })], config: DEFAULT_HEATING_DEMAND_CONFIG, now: NOW });
  assert.equal(evaluation.boilerControl, "mode");
  assert.equal(evaluation.desiredBoilerMode, "heat");
  assert.equal(evaluation.desiredBoilerTemperature, 30);
});
