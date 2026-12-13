const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { hiveRuntimeEvidence, createHub, hiveCredentialTransportAllowed } = require("../src/server");
const { createOperatorSessionToken } = require("../src/auth/operatorSession");

function mockIntegration() {
  return { start() {}, close() {}, status() { return { configured: false, connected: false, lastError: null }; }, async command() {}, async refresh() { return []; } };
}

function mockCloudflare() {
  return { start() {}, async stop() {}, status() { return { configured: true, connected: true, hostname: "hub.example.com", publicUrl: "https://hub.example.com" }; } };
}

function fakeHive() {
  let current = { enabled: true, configured: false, status: "disconnected", maskedUsername: "", heatingDeviceCount: 0 };
  return {
    status: () => ({ ...current }),
    start() {},
    async close() {},
    async connect({ username }) { current = { ...current, configured: true, status: "connected", maskedUsername: `${String(username)[0]}***@example.com`, heatingDeviceCount: 1 }; return { status: "connected", discovered: 1, needsSetup: [] }; },
    async submitMfa() { return { status: "connected", discovered: 1, needsSetup: [] }; },
    cancelSetup() { return true; },
    async refresh() { return { heatingDeviceCount: current.heatingDeviceCount }; },
    async restoreDevice() { return true; },
    async disconnect() { current = { enabled: true, configured: false, status: "disconnected", heatingDeviceCount: 0 }; return { ok: true, remote: { supported: false, deregistered: false } }; },
    async command() {},
    async ignoreDevice() {},
  };
}

async function request(base, route, options = {}) {
  const response = await fetch(`${base}${route}`, { ...options, headers: { "content-type": "application/json", connection: "close", authorization: "Bearer test-token", ...(options.headers || {}) } });
  return { response, body: await response.json().catch(() => ({})) };
}

test("Hive credential endpoints require secure remote production transport and never return credentials", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dinodia-hive-api-"));
  const hub = createHub({
    config: { nodeEnv: "production", hubId: "hive-api-test", operatorPublicKey: (globalThis.__hiveOperatorKeys = require("node:crypto").generateKeyPairSync("ed25519")).publicKey.export({ type: "spki", format: "pem" }).toString(), cloudflarePublicHostname: "hub.example.com", dataDir: directory, dataFile: path.join(directory, "dinodia.json"), backupDir: path.join(directory, "backups"), staticDir: path.join(__dirname, "..", "public"), otbrUrl: "" },
    mqttBridge: mockIntegration(),
    matterBridge: mockIntegration(),
    cloudflareTunnel: mockCloudflare(),
    hiveBridge: fakeHive(),
    platformSync: { start() {}, stop() {}, status() { return { configured: false }; } },
  });
  await new Promise((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const auth = { authorization: `Bearer ${createOperatorSessionToken({ sub: "employee-hive", hubId: "hive-api-test", scope: ["os:admin"], recentAuthAt: Date.now() }, globalThis.__hiveOperatorKeys.privateKey)}` };
  const route = "/_dinodia/admin/api/integrations/hive/connect";
  assert.equal(hiveCredentialTransportAllowed({ headers: { host: "wrong.example.com", origin: "http://wrong.example.com" }, socket: { remoteAddress: "192.168.1.10" } }, { nodeEnv: "production", configuredHostname: "hub.example.com" }), false);
  assert.equal(hiveCredentialTransportAllowed({ headers: { host: "hub.example.com", origin: "https://hub.example.com" }, socket: { remoteAddress: "192.168.1.10" } }, { nodeEnv: "production", configuredHostname: "hub.example.com" }), false);
  assert.equal(hiveCredentialTransportAllowed({ headers: { host: "hub.example.com", origin: "https://hub.example.com", "x-forwarded-proto": "https" }, socket: { remoteAddress: "192.168.1.10" } }, { nodeEnv: "production", configuredHostname: "hub.example.com" }), false, "a direct LAN client cannot spoof the Cloudflare forwarded-proto header");
  assert.equal(hiveCredentialTransportAllowed({ headers: { host: "hub.example.com", origin: "https://hub.example.com", "x-forwarded-proto": "https" }, socket: { remoteAddress: "127.0.0.1" } }, { nodeEnv: "production", configuredHostname: "hub.example.com" }), true, "the local Cloudflared proxy may attest the HTTPS origin");

  const secure = await request(base, route, { method: "POST", headers: { ...auth, host: "hub.example.com", origin: "https://hub.example.com", "x-forwarded-proto": "https" }, body: JSON.stringify({ username: "owner@example.com", password: "secret" }) });
  assert.equal(secure.response.status, 200);
  assert.equal(JSON.stringify(secure.body).includes("secret"), false);
  const status = await request(base, "/_dinodia/admin/api/integrations/hive", { headers: auth });
  assert.equal(status.body.configured, true);
  assert.equal(status.body.maskedUsername, "o***@example.com");
  assert.equal(JSON.stringify(status.body).includes("owner@example.com"), false);
  const disconnected = await request(base, "/_dinodia/admin/api/integrations/hive/account", { method: "DELETE", headers: auth, body: JSON.stringify({}) });
  assert.equal(disconnected.response.status, 200);
  assert.equal(disconnected.body.ok, true);
  await hub.stop();
});

// Guard for updaters that cannot provision a runtime: they only see health, so health itself must fail.
for (const [label, configured, interpreter, expected] of [["configured without a runtime", true, false, false], ["configured with a runtime", true, true, true], ["unconfigured without a runtime", false, false, true]]) {
  test(`health of a Hive Hub ${label} is ${expected ? "ok" : "not ok"}`, async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dinodia-hive-health-"));
    const hivePythonPath = path.join(directory, "python");
    if (interpreter) await fs.writeFile(hivePythonPath, "");
    const bridge = fakeHive();
    if (configured) await bridge.connect({ username: "synthetic@example.test" });
    const hub = createHub({
      config: { nodeEnv: "development", hubId: "hive-health", hiveEnabled: true, hivePythonPath, dataDir: directory, dataFile: path.join(directory, "dinodia.json"), backupDir: path.join(directory, "backups"), staticDir: path.join(__dirname, "..", "public"), otbrUrl: "" },
      mqttBridge: mockIntegration(), matterBridge: mockIntegration(), cloudflareTunnel: mockCloudflare(), hiveBridge: bridge,
      platformSync: { start() {}, stop() {}, status() { return { configured: false }; } },
    });
    await new Promise((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
    try {
      const health = await request(`http://127.0.0.1:${hub.server.address().port}`, "/api/health");
      assert.equal(health.body.ok, expected);
    } finally { await hub.stop(); }
  });
}

test("Hive runtime evidence requires an installed interpreter and a poll by this process", () => {
  const config = { hivePythonPath: process.execPath };
  const now = Date.now();
  const evidence = (status, extra = {}) => hiveRuntimeEvidence(status, config, { now, uptimeSeconds: 60, ...extra });
  assert.deepEqual(evidence({ runtime: { worker: "running" }, lastSuccessfulPollAt: new Date(now - 1000).toISOString() }), { runtimeReady: true, polledSinceStart: true });
  assert.deepEqual(evidence({ runtime: { worker: "stopped" }, lastSuccessfulPollAt: new Date(now - 3_600_000).toISOString() }), { runtimeReady: false, polledSinceStart: false });
  assert.equal(evidence({}, { hasCredential: false }).runtimeReady, true);
  assert.equal(hiveRuntimeEvidence({}, { hivePythonPath: "/nonexistent/python" }, { hasCredential: false }).runtimeReady, false);
});
