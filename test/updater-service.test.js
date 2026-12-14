"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createUpdaterControlServer, runningUpdaterRelease, disabledPolicy, loadRootPolicy, packageSourceFingerprint, preflightCandidate, preflightStoreCopy, requestMatches } = require("../src/updater/service");
const { initialState } = require("../src/store");
const { NATIVE_AUTOMATION_STORE_VERSION } = require("../src/automations/constants");
const { provisionTrustedUpdaterPolicy, validatePolicyFile } = require("../src/updater/trustProvisioning");
const { createRestartAndVerify } = require("../scripts/provision-updater-trust");
const { createCandidate: createUpdaterPolicyCandidate } = require("../scripts/create-updater-policy-candidate");

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-updater-service-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function send(socketPath, value) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = "";
    socket.setTimeout(2_000, () => { socket.destroy(); reject(new Error("control socket timed out")); });
    socket.on("connect", () => socket.write(`${value}\n`));
    socket.on("data", (chunk) => { response += chunk.toString("utf8"); if (response.includes("\n")) { socket.end(); resolve(JSON.parse(response.trim())); } });
    socket.on("error", reject);
  });
}

test("updater trust policy is root-owned, bounded, Ed25519-only and safely disabled by default", (t) => {
  const root = tempRoot(t);
  const policyDir = path.join(root, "etc");
  fs.mkdirSync(policyDir, { mode: 0o700 });
  const policyPath = path.join(policyDir, "updater-policy.json");
  const pair = crypto.generateKeyPairSync("ed25519");
  const valid = {
    enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION,
    signingKeyId: "release-key-1", releaseSigningPublicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    allowedArtifactHosts: ["releases.example.invalid"], maxManifestLifetimeMs: 259200000,
    downloadTimeoutMs: 60000, minimumFreeBytes: 67108864,
  };
  fs.writeFileSync(policyPath, JSON.stringify(valid), { mode: 0o600 });
  const expectedOwnerUid = process.getuid?.() ?? fs.statSync(policyPath).uid;
  assert.equal(loadRootPolicy(policyPath, { expectedOwnerUid }).enabled, true);
  fs.writeFileSync(policyPath, JSON.stringify({ ...valid, releaseSigningPublicKey: "private-key-must-not-be-used" }), { mode: 0o600 });
  assert.equal(loadRootPolicy(policyPath, { expectedOwnerUid }).enabled, false);
  fs.chmodSync(policyPath, 0o644);
  assert.equal(loadRootPolicy(policyPath, { expectedOwnerUid }).enabled, false);
  assert.equal(loadRootPolicy(path.join(root, "missing-policy.json"), { expectedOwnerUid }).enabled, false);
  assert.equal(disabledPolicy().storeSchemaVersion, NATIVE_AUTOMATION_STORE_VERSION);
});

function updaterTrustFixture(t) {
  const root = tempRoot(t);
  const etc = path.join(root, "etc-dinodia-os");
  const backupRoot = path.join(root, "trust-backups");
  fs.mkdirSync(etc, { mode: 0o700 });
  const policyPath = path.join(etc, "updater-policy.json");
  const prior = fs.readFileSync(path.join(__dirname, "..", "systemd", "dinodia-updater-policy.disabled.json"));
  fs.writeFileSync(policyPath, prior, { mode: 0o600 });
  const pair = crypto.generateKeyPairSync("ed25519");
  const policy = {
    enabled: true,
    approvedChannel: "stable",
    targetArch: "aarch64",
    apiVersion: 2,
    storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION,
    signingKeyId: "disposable-test-release-key",
    releaseSigningPublicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    allowedArtifactHosts: ["releases.example.invalid"],
    maxManifestLifetimeMs: 259200000,
    downloadTimeoutMs: 60000,
    minimumFreeBytes: 67108864,
  };
  const candidatePath = path.join(root, "approved-public-policy.json");
  const candidateBytes = Buffer.from(JSON.stringify(policy));
  fs.writeFileSync(candidatePath, candidateBytes, { mode: 0o600 });
  return { root, etc, backupRoot, policyPath, prior, candidatePath, candidateBytes, policy };
}

test("owner policy-candidate builder accepts only approved public Ed25519 material and emits a fingerprinted policy", (t) => {
  const root = tempRoot(t);
  const pair = crypto.generateKeyPairSync("ed25519");
  const publicKeyPath = path.join(root, "approved-public.pem");
  const candidatePath = path.join(root, "updater-policy.json");
  fs.writeFileSync(publicKeyPath, pair.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
  const result = createUpdaterPolicyCandidate({
    publicKeyPath, keyId: "org-release-2026", hosts: ["releases.example.invalid"], outputPath: candidatePath,
  });
  const policy = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  assert.equal(policy.enabled, true);
  assert.equal(policy.signingKeyId, "org-release-2026");
  assert.equal(policy.storeSchemaVersion, NATIVE_AUTOMATION_STORE_VERSION);
  assert.equal(policy.approvedChannel, "stable");
  assert.deepEqual(policy.allowedArtifactHosts, ["releases.example.invalid"]);
  assert.equal(fs.statSync(candidatePath).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(result).includes("PRIVATE KEY"), false);
  assert.equal(result.publicKeyFingerprint, validatePolicyFile(candidatePath, { ownerUid: process.getuid?.() ?? 0 }).fingerprint);
  assert.match(result.policySha256, /^[a-f0-9]{64}$/);
  assert.equal(policy.maxManifestLifetimeMs, 72 * 3600_000, "D29: the proposed trust policy caps every offer at 72 h");
});

test("LIFETIME CEILING: the Hub loads a 72 h policy, refuses a looser one, and its verifier rejects a manifest valid for more than 72 h", (t) => {
  const { APPROVED_MAX_MANIFEST_LIFETIME_MS, verifyReleaseManifest } = require("../src/updater/releaseManifest");
  assert.equal(APPROVED_MAX_MANIFEST_LIFETIME_MS, 72 * 3600_000);
  assert.equal(disabledPolicy().maxManifestLifetimeMs, APPROVED_MAX_MANIFEST_LIFETIME_MS);
  assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "systemd", "dinodia-updater-policy.disabled.json"), "utf8")).maxManifestLifetimeMs, APPROVED_MAX_MANIFEST_LIFETIME_MS);
  const root = tempRoot(t);
  const policyDir = path.join(root, "etc"); fs.mkdirSync(policyDir, { mode: 0o700 });
  const policyPath = path.join(policyDir, "updater-policy.json");
  const pair = crypto.generateKeyPairSync("ed25519");
  const base = {
    enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION,
    signingKeyId: "release-key-1", releaseSigningPublicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    allowedArtifactHosts: ["releases.example.invalid"], downloadTimeoutMs: 60000, minimumFreeBytes: 67108864,
  };
  const expectedOwnerUid = process.getuid?.() ?? 0;
  const load = (value) => { fs.writeFileSync(policyPath, JSON.stringify({ ...base, maxManifestLifetimeMs: value }), { mode: 0o600 }); fs.chmodSync(policyPath, 0o600); return loadRootPolicy(policyPath, { expectedOwnerUid }); };
  assert.equal(load(72 * 3600_000).enabled, true, "exactly 72 h is accepted");
  assert.equal(load(24 * 3600_000).enabled, true, "a tighter ceiling is accepted");
  for (const loose of [72 * 3600_000 + 1, 7 * 24 * 3600_000, 30 * 24 * 3600_000]) assert.equal(load(loose).enabled, false, `${loose} ms is refused (updater stays disabled)`);
  const policy = load(72 * 3600_000);
  const now = Date.parse("2026-12-06T12:00:00Z");
  const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
  const sha = "a".repeat(64);
  const payload = (lifetimeMs) => ({
    version: 2, releaseId: "native-v2-000000000000000000000001", releaseVersion: "2.0.4", channel: "stable", targetArch: "aarch64", minimumApiVersion: 2, apiVersion: 2,
    minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, artifactUrl: `https://releases.example.invalid/blobs/${sha}.tar.gz`,
    artifactSha256: sha, artifactSize: 4096, signingKeyId: "release-key-1", releasedAt: iso(now - 3600_000), expiresAt: iso(now - 3600_000 + lifetimeMs),
    rollbackPolicy: "restore-previous-release-keep-store", attemptId: "attempt-ceiling", sequence: 1, sourceCommit: "0".repeat(40), targetHubSerials: ["PI-1"],
    minimumPredecessorVersion: "2.0.3", maximumPredecessorVersion: "2.0.3", storeWriteCompatibility: "backward-compatible-writes",
    activation: { notBefore: iso(now - 3600_000), jitterSeconds: 0, window: null },
  });
  const { canonicalJson } = require("../src/updater/releaseManifest");
  const signed = (p) => ({ payload: p, signature: crypto.sign(null, Buffer.from(canonicalJson(p)), pair.privateKey).toString("base64url") });
  const context = { now, requireVersion: 2, hubSerial: "PI-1", sequenceFloor: 0, activeRelease: { releaseId: "x", releaseVersion: "2.0.3", manifestDigest: null } };
  assert.equal(verifyReleaseManifest(signed(payload(72 * 3600_000)), policy, context).ok, true, "a 72 h manifest verifies");
  assert.equal(verifyReleaseManifest(signed(payload(72 * 3600_000 + 1000)), policy, context).code, "MANIFEST_EXPIRED_OR_UNBOUNDED", "72 h + 1 s is refused");
  assert.equal(verifyReleaseManifest(signed(payload(7 * 24 * 3600_000)), { ...policy, maxManifestLifetimeMs: undefined }, context).code, "MANIFEST_EXPIRED_OR_UNBOUNDED", "the verifier's own fallback is 72 h too");
});

test("owner policy-candidate builder rejects private, non-Ed25519, unsafe or duplicate-host inputs", (t) => {
  const root = tempRoot(t);
  const ed25519 = crypto.generateKeyPairSync("ed25519");
  const privatePath = path.join(root, "private.pem");
  fs.writeFileSync(privatePath, ed25519.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const outputPath = path.join(root, "candidate.json");
  const input = { publicKeyPath: privatePath, keyId: "org-release", hosts: ["releases.example.invalid"], outputPath };
  assert.throws(() => createUpdaterPolicyCandidate(input), /private signing material/);
  assert.equal(fs.existsSync(outputPath), false);

  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPath = path.join(root, "rsa-public.pem");
  fs.writeFileSync(rsaPath, rsa.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
  assert.throws(() => createUpdaterPolicyCandidate({ ...input, publicKeyPath: rsaPath }), /Ed25519/);
  fs.writeFileSync(privatePath, ed25519.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
  assert.throws(() => createUpdaterPolicyCandidate({ ...input, publicKeyPath: privatePath, hosts: ["releases.example.invalid", "releases.example.invalid"] }), /unique exact lowercase/);
  assert.throws(() => createUpdaterPolicyCandidate({ ...input, publicKeyPath: privatePath, hosts: ["*.example.invalid"] }), /unique exact lowercase/);
  assert.equal(fs.existsSync(outputPath), false);
});

test("updater trust workflow verifies public-only tuple and atomically provisions after explicit digest approval", async (t) => {
  const fixture = updaterTrustFixture(t);
  const ownerUid = process.getuid?.() ?? fs.statSync(fixture.policyPath).uid;
  const ownerGid = process.getgid?.() ?? 0;
  const inspected = validatePolicyFile(fixture.candidatePath, { ownerUid });
  assert.equal(inspected.signingKeyId, fixture.policy.signingKeyId);
  assert.match(inspected.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.deepEqual(inspected.allowedArtifactHosts, ["releases.example.invalid"]);

  const restarts = [];
  const result = await provisionTrustedUpdaterPolicy({
    candidatePath: fixture.candidatePath,
    policyPath: fixture.policyPath,
    backupRoot: fixture.backupRoot,
    approvedSha256: inspected.sha256,
    ownerUid,
    ownerGid,
    restartAndVerify: async () => {
      const loaded = loadRootPolicy(fixture.policyPath, { expectedOwnerUid: ownerUid });
      restarts.push(loaded.enabled);
      return { trustState: loaded.enabled ? "ready" : "unprovisioned" };
    },
  });
  assert.deepEqual(restarts, [true]);
  assert.equal(loadRootPolicy(fixture.policyPath, { expectedOwnerUid: ownerUid }).enabled, true);
  assert.equal(fs.statSync(fixture.policyPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(result.backupPath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(result.backupPath), fixture.prior);
  assert.equal(result.publicKeyFingerprint, inspected.fingerprint);
  assert.equal(JSON.stringify(result).includes(fixture.policy.releaseSigningPublicKey), false);
});

test("updater trust workflow rejects an unapproved digest, symlink and private key without changing live policy", async (t) => {
  const fixture = updaterTrustFixture(t);
  const ownerUid = process.getuid?.() ?? fs.statSync(fixture.policyPath).uid;
  const before = fs.readFileSync(fixture.policyPath);
  let restarts = 0;
  const provision = (candidatePath, approvedSha256) => provisionTrustedUpdaterPolicy({
    candidatePath, policyPath: fixture.policyPath, backupRoot: fixture.backupRoot,
    approvedSha256, ownerUid, ownerGid: process.getgid?.() ?? 0,
    restartAndVerify: async () => { restarts += 1; return { trustState: "ready" }; },
  });

  await assert.rejects(provision(fixture.candidatePath, "0".repeat(64)), /SHA-256/);
  const linkedCandidate = path.join(fixture.root, "policy-link.json");
  fs.symlinkSync(fixture.candidatePath, linkedCandidate);
  await assert.rejects(provision(linkedCandidate, crypto.createHash("sha256").update(fixture.candidateBytes).digest("hex")), /owned, non-writable regular file/);

  const privatePair = crypto.generateKeyPairSync("ed25519");
  const privatePolicy = { ...fixture.policy, releaseSigningPublicKey: privatePair.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const privatePath = path.join(fixture.root, "private-key-policy.json");
  fs.writeFileSync(privatePath, JSON.stringify(privatePolicy), { mode: 0o600 });
  await assert.rejects(provision(privatePath, crypto.createHash("sha256").update(fs.readFileSync(privatePath)).digest("hex")), /public key/);
  assert.deepEqual(fs.readFileSync(fixture.policyPath), before);
  assert.equal(restarts, 0);
  assert.equal(fs.existsSync(fixture.backupRoot), false);
});

test("updater trust workflow restores the prior disabled policy when restart or status verification fails", async (t) => {
  const fixture = updaterTrustFixture(t);
  const ownerUid = process.getuid?.() ?? fs.statSync(fixture.policyPath).uid;
  let restarts = 0;
  await assert.rejects(provisionTrustedUpdaterPolicy({
    candidatePath: fixture.candidatePath,
    policyPath: fixture.policyPath,
    backupRoot: fixture.backupRoot,
    approvedSha256: crypto.createHash("sha256").update(fixture.candidateBytes).digest("hex"),
    ownerUid,
    ownerGid: process.getgid?.() ?? 0,
    restartAndVerify: async () => {
      restarts += 1;
      if (restarts === 1) throw new Error("simulated systemctl/status failure");
      return { trustState: "unprovisioned" };
    },
  }), /previous policy was restored/);
  assert.equal(restarts, 2);
  assert.deepEqual(fs.readFileSync(fixture.policyPath), fixture.prior);
  assert.equal(loadRootPolicy(fixture.policyPath, { expectedOwnerUid: ownerUid }).enabled, false);
  assert.equal(fs.statSync(fixture.policyPath).mode & 0o777, 0o600);
});

test("trust provisioning CLI restarts only the updater and verifies status through the bounded socket protocol", async (t) => {
  const root = tempRoot(t);
  const socketPath = path.join(root, "updater-control.sock");
  const tracePath = path.join(root, "systemctl-arguments.json");
  const systemctlPath = path.join(root, "systemctl-test-double");
  fs.writeFileSync(systemctlPath, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify(process.argv.slice(2)))\n`, { mode: 0o700 });
  fs.chmodSync(systemctlPath, 0o700);
  let request = "";
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      request += chunk.toString("utf8");
      if (!request.includes("\n")) return;
      socket.end('{"ok":true,"status":{"trustState":"ready"}}\n');
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.deepEqual(await createRestartAndVerify({ systemctlPath, socketPath })(), { trustState: "ready" });
  assert.deepEqual(JSON.parse(fs.readFileSync(tracePath, "utf8")), ["restart", "dinodia-os-updater.service"]);
  assert.deepEqual(JSON.parse(request), { operation: "status" });
});

test("provisioning waits for a control socket that is bound only after the restart returns, and gives up when it never appears", async (t) => {
  const root = tempRoot(t);
  const socketPath = path.join(root, "late.sock");
  const systemctlPath = path.join(root, "systemctl-test-double");
  fs.writeFileSync(systemctlPath, `#!${process.execPath}\nprocess.exit(0)\n`, { mode: 0o700 });
  fs.chmodSync(systemctlPath, 0o700);
  const server = net.createServer((socket) => { socket.once("data", () => socket.end('{"ok":true,"status":{"trustState":"ready"}}\n')); });
  setTimeout(() => server.listen(socketPath), 700); // Node needs time to boot after `systemctl restart` returns
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  assert.deepEqual(await createRestartAndVerify({ systemctlPath, socketPath, attempts: 40, retryDelayMs: 50 })(), { trustState: "ready" });
  await assert.rejects(createRestartAndVerify({ systemctlPath, socketPath: path.join(root, "never.sock"), attempts: 3, retryDelayMs: 10 })(), /socket unavailable/);
});

test("trust provisioning CLI fails closed unless the status socket reports ready", async (t) => {
  const root = tempRoot(t);
  const socketPath = path.join(root, "updater-control.sock");
  const systemctlPath = path.join(root, "systemctl-test-double");
  fs.writeFileSync(systemctlPath, `#!${process.execPath}\nprocess.exit(0)\n`, { mode: 0o700 });
  fs.chmodSync(systemctlPath, 0o700);
  const server = net.createServer((socket) => {
    socket.once("data", () => socket.end('{"ok":true,"status":{"trustState":"unprovisioned"}}\n'));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await assert.rejects(createRestartAndVerify({ systemctlPath, socketPath })(), /status did not confirm ready trust/);
});

test("updater preflight is data-only, checks production configuration and returns the installed build fingerprint", (t) => {
  const root = tempRoot(t);
  const source = path.join(root, "candidate");
  for (const dir of ["src", "public", "scripts", "docker", "systemd", "docs", "node_modules"]) fs.mkdirSync(path.join(source, dir), { recursive: true });
  fs.writeFileSync(path.join(source, "src", "server.js"), "candidate source\n");
  fs.writeFileSync(path.join(source, "systemd", "service"), "fixed service\n");
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ version: "4.2.0", dependencies: {}, optionalDependencies: {} }));
  for (const name of ["package-lock.json", "Dockerfile", "docker-compose.yml", ".env.example", "requirements-hive.in", "requirements-hive.lock", "THIRD_PARTY_NOTICES.md"]) fs.writeFileSync(path.join(source, name), "reviewed test input\n");
  fs.writeFileSync(path.join(source, ".env"), "NODE_ENV=production\nDINODIA_PLATFORM_API_URL=https://dinodia-platform-v2.vercel.app\nDINODIA_APP_PUBLIC_KEYS=public-only\nDINODIA_OPERATOR_PUBLIC_KEY=public-only\nDINODIA_MANUFACTURING_ROOT_PUBLIC_KEYS=public-only\n");
  const identityDir = path.join(root, "identity");
  fs.mkdirSync(identityDir);
  fs.writeFileSync(path.join(identityDir, "identity.json"), JSON.stringify({ serial: "din-home-test", generation: 1 }));
  const payload = { releaseId: packageSourceFingerprint(source), minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION };
  assert.equal(preflightCandidate(source, payload, { identityPath: identityDir }), payload.releaseId);
  payload.storeSchemaVersion -= 1;
  assert.throws(() => preflightCandidate(source, payload, { identityPath: identityDir }), /incompatible/);
});

test("a candidate refused by preflight names the check, so the Hub does not report a bare failure", (t) => {
  const root = tempRoot(t);
  const make = (name) => {
    const dir = path.join(root, name);
    for (const sub of ["src", "public", "scripts", "docker", "systemd", "docs", "node_modules"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "4.2.0", dependencies: {} }));
    for (const file of ["package-lock.json", "Dockerfile", "docker-compose.yml", ".env.example", "requirements-hive.in", "requirements-hive.lock", "THIRD_PARTY_NOTICES.md"]) fs.writeFileSync(path.join(dir, file), "reviewed test input\n");
    fs.writeFileSync(path.join(dir, ".env"), "NODE_ENV=production\nDINODIA_PLATFORM_API_URL=https://dinodia-platform-v2.vercel.app\nDINODIA_APP_PUBLIC_KEYS=a\nDINODIA_OPERATOR_PUBLIC_KEY=a\nDINODIA_MANUFACTURING_ROOT_PUBLIC_KEYS=a\n");
    return dir;
  };
  const candidate = make("candidate");
  const predecessor = make("predecessor");
  const identityDir = path.join(root, "identity");
  fs.mkdirSync(identityDir);
  fs.writeFileSync(path.join(identityDir, "identity.json"), JSON.stringify({ serial: "din-home-test", generation: 1 }));
  const payload = { releaseId: packageSourceFingerprint(candidate), minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION };
  const check = () => preflightCandidate(candidate, payload, { identityPath: identityDir, previousReleasePath: predecessor });
  assert.equal(check(), payload.releaseId);
  // The 15.ai failure: macOS "._" companions in the predecessor's docker/ folder, unpacked on Linux.
  fs.writeFileSync(path.join(predecessor, "docker", "._Dockerfile"), "metadata");
  assert.throws(check, { code: "HOST_SCOPE_CHANGED" });
  fs.rmSync(path.join(predecessor, "docker", "._Dockerfile"));
  assert.throws(() => preflightCandidate(candidate, { ...payload, releaseId: "native-v2-other" }, { identityPath: identityDir }), { code: "CANDIDATE_IDENTITY_MISMATCH" });
});

test("candidate store compatibility executes the real Store against a disposable copy and preserves core rows", (t) => {
  const root = tempRoot(t);
  const dataFile = path.join(root, "data", "dinodia.json");
  fs.mkdirSync(path.dirname(dataFile));
  const state = initialState();
  state.identity.serial = "disposable-hub";
  state.setup.state = "PAIRED";
  state.areas["area:one"] = { id: "area:one", name: "Test area" };
  state.devices["device:one"] = { id: "device:one", areaId: "area:one", name: "Virtual device" };
  state.aliases["legacy:one"] = "device:one";
  fs.writeFileSync(dataFile, JSON.stringify(state), { mode: 0o600 });
  const expected = NATIVE_AUTOMATION_STORE_VERSION;
  const result = preflightStoreCopy(path.resolve(__dirname, ".."), dataFile, {
    minimumStoreSchemaVersion: expected, storeSchemaVersion: expected,
  }, { serviceUser: "unused-in-test", scratchRoot: path.join(root, "preflight"), runAsServiceUser: false });
  assert.deepEqual(result, { ok: true, version: expected });
  const persistedCopy = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  assert.equal(persistedCopy.identity.serial, "disposable-hub");
  assert.equal(persistedCopy.setup.state, "PAIRED");
  assert.deepEqual(Object.keys(persistedCopy.areas), ["area:one"]);
  assert.deepEqual(Object.keys(persistedCopy.devices), ["device:one"]);
  assert.deepEqual(Object.keys(persistedCopy.aliases), ["legacy:one"]);

  const tooOld = { ...state, version: expected - 1 };
  fs.writeFileSync(dataFile, JSON.stringify(tooOld), { mode: 0o600 });
  assert.throws(() => preflightStoreCopy(path.resolve(__dirname, ".."), dataFile, {
    minimumStoreSchemaVersion: expected, storeSchemaVersion: expected,
  }, { serviceUser: "unused-in-test", scratchRoot: path.join(root, "preflight"), runAsServiceUser: false }), /compatibility range/);
});

test("installed updater package layout matches systemd and loads all modules from the immutable release", (t) => {
  const root = tempRoot(t);
  const release = path.join(root, "releases", "native-v2-layout-test");
  const updaterDir = path.join(release, "src", "updater");
  const automationsDir = path.join(release, "src", "automations");
  fs.mkdirSync(updaterDir, { recursive: true });
  fs.mkdirSync(automationsDir, { recursive: true });
  // Exactly what the installer copies, so a new module cannot be left out of the installed updater.
  const installer = fs.readFileSync(path.join(__dirname, "..", "scripts", "install-updater-service.sh"), "utf8");
  const installed = installer.match(/^for name in (.+?); do install .*src\/updater\/\$name/m)?.[1].split(" ");
  assert.ok(installed?.includes("installLock.js"));
  for (const name of installed) {
    fs.copyFileSync(path.join(__dirname, "..", "src", "updater", name), path.join(updaterDir, name));
  }
  fs.copyFileSync(path.join(__dirname, "..", "src", "automations", "constants.js"), path.join(automationsDir, "constants.js"));
  const unit = fs.readFileSync(path.join(__dirname, "..", "systemd", "dinodia-os-updater.service"), "utf8");
  fs.writeFileSync(path.join(release, "dinodia-os-updater.service"), unit);
  const current = path.join(root, "current");
  fs.symlinkSync(release, current);
  const execStart = unit.match(/^ExecStart=\/usr\/bin\/node (\S+)$/m)?.[1];
  assert.ok(execStart);
  assert.ok(execStart.startsWith("/usr/lib/dinodia-os-updater/current/"));
  const relativeExecutable = execStart.slice("/usr/lib/dinodia-os-updater/current/".length);
  const installedExecutable = path.join(current, relativeExecutable);
  assert.equal(fs.existsSync(installedExecutable), true);
  const installedService = require(installedExecutable);
  assert.equal(typeof installedService.createUpdaterControlServer, "function");
  assert.equal(typeof installedService.preflightCandidate, "function");
  assert.equal(fs.existsSync(path.join(updaterDir, "executor.js")), true);
  assert.equal(fs.existsSync(path.join(updaterDir, "releaseManifest.js")), true);
});

test("UPDATER UNIT keeps CAP_SETUID: no explicit User= (systemd 257 drops CAP_SETUID for User=root) and the installer proves the running process holds it", () => {
  const unit = fs.readFileSync(path.join(__dirname, "..", "systemd", "dinodia-os-updater.service"), "utf8");
  const service = unit.split(/^\[Service\]$/m)[1].split(/^\[/m)[0];
  assert.doesNotMatch(service, /^User=/m, "an explicit User= line removes CAP_SETUID on systemd 257; the Store preflight's runuser then fails");
  assert.match(service, /^Group=dinodia$/m);
  assert.match(service, /^NoNewPrivileges=true$/m);
  const bounding = service.match(/^CapabilityBoundingSet=(.*)$/m)?.[1].split(/\s+/) || [];
  for (const cap of ["CAP_SETUID", "CAP_SETGID"]) assert.ok(bounding.includes(cap), cap);
  const installer = fs.readFileSync(path.join(__dirname, "..", "scripts", "install-updater-service.sh"), "utf8");
  assert.match(installer, /\/proc\/"\$new_pid"\/status/);
  assert.match(installer, /16#\$cap_eff & 0xc0\) == 0xc0/);
});

test("local updater IPC exposes only status and signed-envelope apply, never arbitrary privileged commands", async (t) => {
  const root = tempRoot(t);
  const socketPath = path.join(root, "control.sock");
  const seen = [];
  const executor = {
    status: () => ({ phase: "idle", trustState: "unprovisioned" }),
    execute: async (envelope) => { seen.push(envelope); return { ok: true, status: { phase: "active" } }; },
    policy: { enabled: false },
  };
  const server = createUpdaterControlServer({ socketPath, executor, maxRequestBytes: 1024 });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.deepEqual(await send(socketPath, JSON.stringify({ operation: "status" })), { ok: true, status: { phase: "idle", trustState: "unprovisioned", updater: { releaseId: null, pid: process.pid } } });
  const envelope = { payload: { releaseId: "native-v2-test" }, signature: "signed-test-envelope" };
  assert.deepEqual(await send(socketPath, JSON.stringify({ operation: "apply", envelope })), { ok: true, status: { phase: "active" } });
  assert.deepEqual(seen, [envelope]);
  assert.deepEqual(await send(socketPath, JSON.stringify({ operation: "apply", command: "arbitrary-root-command" })), { ok: false, code: "INVALID_REQUEST" });
  assert.equal(requestMatches({ operation: "apply", envelope, shell: "id" }), false);
  assert.deepEqual(await send(socketPath, "x".repeat(1100)), { ok: false, code: "REQUEST_TOO_LARGE" });
});

test("UPDATER IDENTITY: status reports the exact updater release this process started from (real path, fixed at startup) and its pid", async (t) => {
  const root = tempRoot(t);
  const releases = path.join(root, "releases");
  const oldId = "native-v2-111111111111111111111111";
  const newId = "native-v2-222222222222222222222222";
  for (const id of [oldId, newId]) {
    fs.mkdirSync(path.join(releases, id, "src", "updater"), { recursive: true });
    fs.writeFileSync(path.join(releases, id, "src", "updater", "service.js"), "");
  }
  const current = path.join(root, "current");
  fs.symlinkSync(path.join(releases, oldId), current);
  const viaLink = path.join(current, "src", "updater", "service.js");
  const realReleases = fs.realpathSync(releases);
  assert.equal(runningUpdaterRelease(viaLink, realReleases), oldId);
  fs.unlinkSync(current);
  fs.symlinkSync(path.join(releases, newId), current);
  assert.equal(runningUpdaterRelease(viaLink, realReleases), newId);
  // outside the root-owned updater release root, a malformed id, or a missing file: no identity
  assert.equal(runningUpdaterRelease(viaLink, path.join(root, "elsewhere")), null);
  fs.mkdirSync(path.join(releases, "native-v2-NOT-AN-ID", "src", "updater"), { recursive: true });
  fs.writeFileSync(path.join(releases, "native-v2-NOT-AN-ID", "src", "updater", "service.js"), "");
  assert.equal(runningUpdaterRelease(path.join(releases, "native-v2-NOT-AN-ID", "src", "updater", "service.js"), realReleases), null);
  assert.equal(runningUpdaterRelease(path.join(root, "missing.js"), realReleases), null);

  const socketPath = path.join(root, "control.sock");
  const executor = { status: () => ({ phase: "idle", busy: false }), execute: async () => ({ ok: false }), policy: { enabled: false } };
  const server = createUpdaterControlServer({ socketPath, executor, updaterReleaseId: newId });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const reply = await send(socketPath, JSON.stringify({ operation: "status" }));
  assert.deepEqual(reply.status.updater, { releaseId: newId, pid: process.pid });
  assert.equal(reply.status.trustState, "unprovisioned");
  const bad = createUpdaterControlServer({ socketPath: path.join(root, "x.sock"), executor, updaterReleaseId: "../../etc" });
  const badSock = path.join(root, "x.sock");
  await new Promise((resolve, reject) => { bad.once("error", reject); bad.listen(badSock, resolve); });
  t.after(() => new Promise((resolve) => bad.close(resolve)));
  assert.equal((await send(badSock, JSON.stringify({ operation: "status" }))).status.updater.releaseId, null);
});
