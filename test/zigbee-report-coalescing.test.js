const test = require("node:test");
const assert = require("node:assert/strict");
const { MqttBridge } = require("../src/mqttBridge");

function bridgeWithSlowHandler() {
  const bridge = new MqttBridge({ url: "", store: { getDevice() { return null; }, listDevices() { return []; } }, logger: { log() {}, error() {}, warn() {} } });
  const handled = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  bridge.handleMessageNow = async (topic, payload, packet) => {
    handled.push({ topic, value: JSON.parse(payload.toString()), retain: packet?.retain });
    if (handled.length === 1) await gate;
  };
  return { bridge, handled, release };
}

const live = { retain: false };
const send = (bridge, value, packet = live, topic = "zigbee2mqtt/0xradiator") =>
  bridge.handleMessage(topic, Buffer.from(JSON.stringify(value)), packet);

test("live reports waiting behind a slow save merge into one, newest values win", async () => {
  const { bridge, handled, release } = bridgeWithSlowHandler();
  const first = send(bridge, { occupied_heating_setpoint: 30, last_seen: "1" });
  await new Promise((resolve) => setImmediate(resolve)); // the first report is now being saved
  const all = [
    first,
    send(bridge, { occupied_heating_setpoint: 31, local_temperature: 24, last_seen: "2" }),
    send(bridge, { occupied_heating_setpoint: 32, last_seen: "3" }),
    send(bridge, { occupied_heating_setpoint: 35, last_seen: "4" }),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all(all);
  assert.equal(handled.length, 2);
  assert.deepEqual(handled[1].value, { occupied_heating_setpoint: 35, local_temperature: 24, last_seen: "4" });
  assert.equal(bridge.waitingDeviceObservations.size, 0);
});

test("button actions, retained replays and other topics are never merged", async () => {
  const { bridge, handled, release } = bridgeWithSlowHandler();
  const all = [
    send(bridge, { state: "ON" }),
    send(bridge, { action: "single" }),
    send(bridge, { action: "double" }),
    send(bridge, { state: "OFF" }, { retain: true }),
    send(bridge, { state: "ON" }, { retain: true }),
    send(bridge, { state: "online" }, live, "zigbee2mqtt/0xradiator/availability"),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all(all);
  assert.equal(handled.length, 6);
  assert.deepEqual(handled.map((item) => item.value.action).filter(Boolean), ["single", "double"]);
});

test("an older report arriving late is not merged over a newer one", async () => {
  const { bridge, handled, release } = bridgeWithSlowHandler();
  const first = send(bridge, { occupied_heating_setpoint: 30, last_seen: "2026-12-16T21:00:00Z" });
  await new Promise((resolve) => setImmediate(resolve));
  const all = [
    first,
    send(bridge, { occupied_heating_setpoint: 20, last_seen: "2026-12-16T21:00:03Z" }),
    send(bridge, { occupied_heating_setpoint: 18, last_seen: "2026-12-16T21:00:02Z" }),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all(all);
  assert.deepEqual(handled.map((item) => item.value.occupied_heating_setpoint), [30, 20, 18]);
});
