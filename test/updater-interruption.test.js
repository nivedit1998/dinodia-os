"use strict";

// REAL PROCESS KILLS: a separate updater process is SIGKILLed after each durable step, leaving its own state
// and lock behind, and a new updater recovers. Filesystem writes that reached the kernel survive a process
// kill, so this does NOT cover power loss (unsynced data, torn writes).
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");
const { NativeReleaseExecutor } = require("../src/updater/executor");
const { canonicalJson } = require("../src/updater/releaseManifest");
const { executorOptions } = require("./helpers/updater-kill-child");

const REPO = path.join(__dirname, "..");
const CHILD = path.join(__dirname, "helpers", "updater-kill-child.js");
const NOW = Date.parse("2026-10-04T12:00:00.000Z");
const HUB = "PI-TEST-1";
const id = (n) => `native-v2-${String(n).padStart(24, "0")}`;
const OLDER = ["c80c671", "06d6ff5"]; // the updater on Din Home 1 (2.0.9) and the 2.0.11 source

function tar(name, data) {
  const header = Buffer.alloc(512, 0);
  const put = (offset, value) => Buffer.from(String(value)).copy(header, offset);
  const octal = (value, width) => `${value.toString(8).padStart(width - 1, "0")}\0`;
  put(0, name); put(100, octal(0o644, 8)); put(108, octal(0, 8)); put(116, octal(0, 8)); put(124, octal(data.length, 12)); put(136, octal(1, 12));
  header.fill(32, 148, 156); put(156, "0"); put(257, "ustar\0"); put(263, "00");
  put(148, `${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512, 0)]);
}
function writable(root) {
  const info = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink()) return;
  fs.chmodSync(root, info.isDirectory() ? 0o700 : 0o600);
  if (info.isDirectory()) for (const name of fs.readdirSync(root)) writable(path.join(root, name));
}

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-kill-"));
  t.after(() => { writable(root); fs.rmSync(root, { recursive: true, force: true }); });
  const releaseRoot = path.join(fs.realpathSync(root), "releases");
  fs.mkdirSync(path.join(releaseRoot, id(1)), { recursive: true });
  fs.writeFileSync(path.join(releaseRoot, id(1), "BUILD.json"), JSON.stringify({ buildId: id(1), packageVersion: "4.0.0", mode: "native-v2" }));
  const currentLink = path.join(root, "current");
  fs.symlinkSync(path.join(releaseRoot, id(1)), currentLink);
  fs.writeFileSync(path.join(root, "env"), "DISPOSABLE_TEST_ONLY=value\n", { mode: 0o600 });
  const dataFile = path.join(root, "store.json");
  fs.writeFileSync(dataFile, `${JSON.stringify({ version: 3, identity: { serial: HUB }, revocations: ["rev-1"], commands: ["cmd-1"], events: ["event-1"] })}\n`, { mode: 0o600 });
  const keys = crypto.generateKeyPairSync("ed25519");
  const config = {
    hub: HUB, now: NOW, oldId: id(1), unhealthy: [], releaseRoot, currentLink, dataFile, envPath: path.join(root, "env"), statePath: path.join(root, "state", "updater.json"),
    policy: { enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: 3, signingKeyId: "disposable-test-only",
      releaseSigningPublicKey: keys.publicKey.export({ type: "spki", format: "pem" }), allowedArtifactHosts: ["releases.example.invalid"], minimumFreeBytes: 1024, downloadTimeoutMs: 5_000 },
  };
  function offer(n, version, sequence) {
    const bytes = zlib.gzipSync(Buffer.concat([tar("marker", Buffer.from(id(n))), tar("filler.bin", crypto.randomBytes(2048)), Buffer.alloc(1024, 0)]));
    const artifact = path.join(root, `artifact-${n}.tar.gz`);
    fs.writeFileSync(artifact, bytes);
    const payload = { version: 2, releaseId: id(n), releaseVersion: version, channel: "stable", targetArch: "aarch64", minimumApiVersion: 2, apiVersion: 2,
      minimumStoreSchemaVersion: 3, storeSchemaVersion: 3, artifactUrl: `https://releases.example.invalid/native/${id(n)}.tar.gz`,
      artifactSha256: crypto.createHash("sha256").update(bytes).digest("hex"), artifactSize: bytes.length, signingKeyId: "disposable-test-only",
      releasedAt: "2026-10-04T11:00:00Z", expiresAt: "2026-10-05T11:00:00Z", rollbackPolicy: "restore-previous-release-keep-store", attemptId: `attempt-0000000${n}`,
      sequence, sourceCommit: "a".repeat(40), targetHubSerials: [HUB], minimumPredecessorVersion: "4.0.0", maximumPredecessorVersion: `4.${Number(version.split(".")[1]) - 1}.99`,
      storeWriteCompatibility: "backward-compatible-writes", activation: { notBefore: "2026-10-04T10:00:00Z", jitterSeconds: 0, window: null } };
    return { artifact, envelope: { payload, signature: crypto.sign(null, Buffer.from(canonicalJson(payload)), keys.privateKey).toString("base64url") } };
  }
  const run = (n, version, sequence, { killAt = null, updaterDir = path.join(REPO, "src", "updater"), unhealthy = [] } = {}) => {
    const file = path.join(root, `run-${n}.json`);
    const next = offer(n, version, sequence);
    fs.writeFileSync(file, JSON.stringify({ ...config, ...next, killAt, updaterDir, unhealthy }));
    return { child: spawnSync(process.execPath, [CHILD, file], { encoding: "utf8", timeout: 30_000 }), ...next };
  };
  const recover = (artifact, overrides = {}) => new NativeReleaseExecutor({ ...executorOptions({ ...config, artifact, unhealthy: [] }), ...overrides });
  const running = () => path.basename(fs.realpathSync(currentLink));
  const releases = () => fs.readdirSync(releaseRoot).filter((name) => /^native-v2-/.test(name)).sort();
  const store = () => JSON.parse(fs.readFileSync(dataFile, "utf8"));
  const lock = path.join(path.dirname(config.statePath), "install.lock.d");
  return { root, config, offer, run, recover, running, releases, store, lock, state: () => JSON.parse(fs.readFileSync(config.statePath, "utf8")) };
}

/** What must hold after any interruption: one known release runs, its real predecessor survives low-space pruning, nothing live is lost. */
async function proveSurvivors(w, artifact, candidate) {
  const running = w.running();
  assert.ok([id(2), id(candidate)].includes(running), `running ${running}`);
  const predecessor = running === id(candidate) ? id(2) : id(1);
  const before = w.store();
  const tight = w.recover(artifact);
  tight.limits.minimumExpandedEstimateBytes = Number.MAX_SAFE_INTEGER / 4;
  tight.limits.expandedBytes = Number.MAX_SAFE_INTEGER / 2;
  const next = w.offer(9, "4.9.0", 9);
  const deferred = await tight.execute(next.envelope, {});
  assert.equal(deferred.reason, "insufficient_space", JSON.stringify(deferred));
  assert.equal(w.running(), running);
  assert.ok(w.releases().includes(predecessor), `rollback predecessor ${predecessor} survives: ${w.releases()}`);
  assert.ok(w.releases().includes(running));
  assert.deepEqual(w.store(), before, "pruning never touches the Store");
  return running;
}

function scenario(label, { killAt, updaterDir, unhealthy = [], expectRunning, written }) {
  return async (t) => {
    const w = world(t);
    const first = w.run(2, "4.1.0", 1, updaterDir ? { updaterDir } : {});
    assert.match(first.child.stdout, /finished \{"ok":true/, first.child.stderr);
    const next = w.run(3, "4.2.0", 2, { killAt, unhealthy, ...(updaterDir ? { updaterDir } : {}) });
    assert.equal(next.child.signal, "SIGKILL", `${label}: ${next.child.stdout}${next.child.stderr}`);
    assert.ok(fs.lstatSync(w.lock, { throwIfNoEntry: false }), "the killed process left its lock behind");
    const liveAtKill = w.store();
    const rebooted = w.recover(next.artifact);
    const recovered = await rebooted.recoverInterruptedAttempt();
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.notEqual(recovered.pending, true, "a dead owner's lock is reclaimed");
    assert.notEqual(recovered.manualRecovery, true, JSON.stringify(w.state()));
    assert.equal(w.running(), expectRunning);
    const after = w.store();
    for (const key of ["revocations", "commands", "events"]) for (const value of liveAtKill[key]) assert.ok(after[key].includes(value), `${key} keeps ${value}`);
    if (written) assert.ok(after.revocations.includes("written-under-003"), "what the candidate wrote while live is still there");
    await proveSurvivors(w, next.artifact, 3);
  };
}

const CASES = [
  ["maintenance (intent written, app about to stop)", { killAt: "maintenance", expectRunning: id(2) }],
  ["activating (sequence burned, link not moved)", { killAt: "activating", expectRunning: id(2) }],
  ["health check (link moved)", { killAt: "health_check", expectRunning: id(3) }],
  ["probation", { killAt: "probation", expectRunning: id(3), written: true }],
  ["commit (recorded, clean-up not run)", { killAt: "active", expectRunning: id(3), written: true }],
  ["rolling back an unhealthy candidate", { killAt: "rolling_back", unhealthy: [id(3)], expectRunning: id(2), written: true }],
];
for (const [label, options] of CASES) test(`process killed during ${label}`, scenario(label, options));

for (const commit of OLDER) {
  for (const [label, options] of CASES.filter(([, o]) => ["maintenance", "activating", "probation"].includes(o.killAt))) {
    test(`state left by the updater at ${commit}, killed during ${label}`, async (t) => {
      let archive;
      try { archive = execFileSync("git", ["-C", REPO, "archive", commit, "src/updater", "src/automations/constants.js"], { maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
      catch { return t.skip(`git history for ${commit} is not available here`); }
      const old = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-old-updater-"));
      t.after(() => fs.rmSync(old, { recursive: true, force: true }));
      execFileSync("tar", ["-x", "-C", old], { input: archive });
      await scenario(label, { ...options, updaterDir: path.join(old, "src", "updater") })(t);
    });
  }
}
