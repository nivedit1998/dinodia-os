"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const zlib = require("node:zlib");
const test = require("node:test");
const { NativeReleaseExecutor, extractSafeUstarGzip, extractSafeUstarGzipFile, sealReleaseForRuntime, sha256File } = require("../src/updater/executor");
const { canonicalJson } = require("../src/updater/releaseManifest");

const fixedNow = Date.parse("2026-10-04T12:00:00.000Z");
const keys = crypto.generateKeyPairSync("ed25519");
const otherKeys = crypto.generateKeyPairSync("ed25519");
const releaseId = (last) => `native-v2-${String(last).padStart(24, "0")}`;
const HUB = "PI-TEST-1";
const VALID_STATUS_PHASES = new Set(["idle", "downloading", "verifying", "staged", "maintenance", "activating", "health_check", "active", "rolled_back", "failed"]);

function removeReadonlyTree(root) {
  if (!fs.existsSync(root)) return;
  const info = fs.lstatSync(root);
  if (info.isDirectory()) {
    fs.chmodSync(root, 0o700);
    for (const name of fs.readdirSync(root)) removeReadonlyTree(path.join(root, name));
  } else if (!info.isSymbolicLink()) {
    fs.chmodSync(root, 0o600);
  }
  fs.rmSync(root, { recursive: true, force: true });
}

function tarEntry({ name, data = Buffer.alloc(0), type = "0", linkName = "" }) {
  const header = Buffer.alloc(512, 0);
  const put = (offset, length, value) => Buffer.from(String(value)).copy(header, offset, 0, Math.min(length, Buffer.byteLength(String(value))));
  const octal = (value, width) => value.toString(8).padStart(width - 1, "0") + "\0";
  put(0, 100, name);
  put(100, 8, octal(0o644, 8));
  put(108, 8, octal(0, 8));
  put(116, 8, octal(0, 8));
  put(124, 12, octal(data.length, 12));
  put(136, 12, octal(1, 12));
  header.fill(32, 148, 156);
  put(156, 1, type);
  put(157, 100, linkName);
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512, 0)]);
}
const tarGz = (...entries) => zlib.gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024, 0)]));

/** Serves bytes like an object store: Range support, optional interruption, hostile variants. */
function makeOrigin() {
  const origin = { bytes: null, requests: [], interruptAfter: null, ignoreRange: false, badContentRange: false, redirectHost: null, status: 200 };
  origin.fetch = async (url, init = {}) => {
    origin.requests.push({ url, range: init.headers?.Range || null, redirect: init.redirect });
    if (origin.status !== 200) return { ok: false, status: origin.status, headers: { get: () => null } };
    const range = !origin.ignoreRange && init.headers?.Range ? /^bytes=(\d+)-$/.exec(init.headers.Range) : null;
    const start = range ? Number(range[1]) : 0;
    const slice = origin.bytes.subarray(start);
    let offset = 0;
    let sent = 0;
    const limit = origin.interruptAfter;
    const stream = new ReadableStream({
      pull(controller) {
        if (limit !== null && sent >= limit) { controller.error(new Error("connection reset")); return; }
        if (offset >= slice.length) { controller.close(); return; }
        const piece = slice.subarray(offset, offset + 16 * 1024);
        offset += piece.length; sent += piece.length;
        controller.enqueue(new Uint8Array(piece));
      },
    });
    const headers = new Map([["content-length", String(slice.length)]]);
    if (range) headers.set("content-range", origin.badContentRange ? "bytes 0-1/2" : `bytes ${start}-${origin.bytes.length - 1}/${origin.bytes.length}`);
    return { ok: true, status: range ? 206 : 200, url: origin.redirectHost ? `https://${origin.redirectHost}/x` : url, headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null }, body: stream };
  };
  return origin;
}

function below(version) {
  const [major, minor] = version.split(".").map(Number);
  return minor > 0 ? `${major}.${minor - 1}.99` : `${major - 1}.99.99`;
}

function fixture(t, { unhealthy = [], rollbackCompatible = true, restartsDuringProbation = [], limits = {}, clock = { now: fixedNow }, onPersist = null, hubSerial = HUB } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-updater-executor-"));
  t.after(() => removeReadonlyTree(root));
  const releaseRoot = path.join(root, "releases");
  const oldId = releaseId(1);
  const oldRelease = path.join(releaseRoot, oldId);
  fs.mkdirSync(oldRelease, { recursive: true });
  fs.writeFileSync(path.join(oldRelease, "BUILD.json"), JSON.stringify({ buildId: oldId, packageVersion: "4.0.0", mode: "native-v2" }));
  fs.writeFileSync(path.join(oldRelease, "marker"), "old-release");
  const currentLink = path.join(root, "dinodia-os");
  fs.symlinkSync(oldRelease, currentLink);
  const envPath = path.join(root, "production.env");
  fs.writeFileSync(envPath, "DISPOSABLE_TEST_ONLY=value\n", { mode: 0o600 });
  const dataFile = path.join(root, "data", "dinodia.json");
  fs.mkdirSync(path.dirname(dataFile));
  const initialStore = { version: 3, identity: { serial: HUB }, grants: { alice: "granted" }, revocations: ["rev-1"], commands: ["cmd-1"], syncCursor: 10 };
  fs.writeFileSync(dataFile, `${JSON.stringify(initialStore)}\n`, { mode: 0o600 });
  const statePath = path.join(root, "state", "updater.json");
  const policy = {
    enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: 3,
    signingKeyId: "disposable-test-only", releaseSigningPublicKey: keys.publicKey, allowedArtifactHosts: ["releases.example.invalid"],
    minimumFreeBytes: 1024, downloadTimeoutMs: 5_000,
  };
  const origin = makeOrigin();
  const calls = { stop: 0, start: 0, health: 0, rollbackCheck: 0 };
  const writes = []; // household writes made while a candidate was live
  let candidateWriteDone = new Set();
  const config = { unhealthy: new Set(unhealthy), rollbackCompatible, restartsDuringProbation: new Set(restartsDuringProbation), restarts: 0 };
  const build = ({ authorizeOffline = true } = {}) => new NativeReleaseExecutor({
    policy, releaseRoot, currentLink, statePath, envPath, dataFile, now: () => clock.now, monotonicNow: () => clock.monotonic ?? clock.now, hubSerial: () => hubSerial, onPersist,
    limits: { healthAttempts: 1, healthDelayMs: 0, probationChecks: 2, probationDelayMs: 0, archiveBytes: 4 * 1024 * 1024, expandedBytes: 8 * 1024 * 1024, ...limits },
    fetchImpl: origin.fetch,
    authorizeOffline,
    preflight: async (candidateDir, payload) => {
      assert.equal(fs.readFileSync(path.join(candidateDir, "marker"), "utf8"), payload.releaseId);
      assert.equal(fs.readFileSync(path.join(candidateDir, ".env"), "utf8"), `DISPOSABLE_TEST_ONLY=value\nDINODIA_BUILD_ID=${payload.releaseId}\n`);
      return payload.releaseId;
    },
    storePreflight: async (candidateDir, payload) => { assert.equal(payload.storeSchemaVersion, 3); return { ok: true }; },
    rollbackStoreCheck: async () => { calls.rollbackCheck += 1; return { ok: config.rollbackCompatible }; },
    stabilityCheck: async (expected, baseline) => {
      const real = fs.realpathSync(currentLink);
      if (config.restartsDuringProbation.has(expected) && baseline) config.restarts += 1;
      return { ok: path.basename(real) === expected, restarts: config.restarts };
    },
    stopService: async () => { calls.stop += 1; },
    startService: async () => { calls.start += 1; },
    healthCheck: async (expected) => {
      calls.health += 1;
      const real = fs.realpathSync(currentLink);
      const buildRecord = JSON.parse(fs.readFileSync(path.join(real, "BUILD.json"), "utf8"));
      if (buildRecord.buildId !== oldId && !candidateWriteDone.has(buildRecord.buildId)) {
        // The candidate is live: the household keeps writing (a new revocation, a command, a cursor move).
        candidateWriteDone.add(buildRecord.buildId);
        const store = JSON.parse(fs.readFileSync(dataFile, "utf8"));
        const tag = `live-write-${buildRecord.buildId.slice(-3)}`;
        store.revocations.push(tag); store.commands.push(`cmd-${tag}`); store.syncCursor += 5;
        fs.writeFileSync(dataFile, `${JSON.stringify(store)}\n`);
        writes.push(tag);
      }
      const healthy = buildRecord.buildId === expected && !config.unhealthy.has(expected);
      return { ok: healthy, mode: buildRecord.mode, buildId: buildRecord.buildId };
    },
    sleep: async () => {},
  });
  const executor = build();
  const sourceFiles = (id, extra = []) => [
    { name: "marker", data: Buffer.from(id) },
    { name: "filler.bin", data: crypto.randomBytes(2048) },
    ...extra,
  ];
  function artifactFor(id, extra = []) { return tarGz(...sourceFiles(id, extra)); }
  function envelope(id, version, attempt, artifactBytes, overrides = {}, signer = keys.privateKey) {
    origin.bytes = artifactBytes;
    const payload = {
      version: 2, releaseId: id, releaseVersion: version, channel: "stable", targetArch: "aarch64",
      minimumApiVersion: 2, apiVersion: 2, minimumStoreSchemaVersion: 3, storeSchemaVersion: 3,
      artifactUrl: `https://releases.example.invalid/native/${id}.tar.gz`,
      artifactSha256: crypto.createHash("sha256").update(artifactBytes).digest("hex"), artifactSize: artifactBytes.length,
      signingKeyId: "disposable-test-only", releasedAt: "2026-10-04T11:00:00Z", expiresAt: "2026-10-05T11:00:00Z",
      rollbackPolicy: "restore-previous-release-keep-store", attemptId: attempt,
      sequence: 1, sourceCommit: "a".repeat(40), targetHubSerials: [HUB], minimumPredecessorVersion: "4.0.0", maximumPredecessorVersion: below(version),
      storeWriteCompatibility: "backward-compatible-writes",
      activation: { notBefore: "2026-10-04T10:00:00Z", jitterSeconds: 0, window: null },
      ...overrides,
    };
    return { payload, signature: crypto.sign(null, Buffer.from(canonicalJson(payload)), signer).toString("base64url") };
  }
  const readStore = () => JSON.parse(fs.readFileSync(dataFile, "utf8"));
  return { root, releaseRoot, oldRelease, oldId, currentLink, statePath, dataFile, executor, build, artifactFor, envelope, origin, calls, writes, config, readStore, initialStore, clock,
    state: () => JSON.parse(fs.readFileSync(statePath, "utf8")), activeBuild: () => JSON.parse(fs.readFileSync(path.join(currentLink, "BUILD.json"), "utf8")).buildId };
}

test("a signed v2 release is staged, probation-checked and activated; exact retry is idempotent and leaves the Store alone", async (t) => {
  const f = fixture(t);
  const id = releaseId(2);
  const first = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  const activated = await f.executor.execute(first);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(activated.status.phase, "active");
  assert.equal(f.activeBuild(), id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.currentLink, "BUILD.json"), "utf8")).nativeOnly, true, "an OTA release is a certified native-only rollback target for the manual installer");
  assert.equal(fs.readFileSync(path.join(f.currentLink, ".env"), "utf8"), `DISPOSABLE_TEST_ONLY=value\nDINODIA_BUILD_ID=${id}\n`);
  assert.equal(f.state().highWatermarkSequence, 1);
  assert.equal(fs.statSync(fs.realpathSync(f.currentLink)).mode & 0o777, 0o555);
  assert.equal(fs.existsSync(path.join(f.releaseRoot, ".downloads", `${first.payload.artifactSha256}.tar.gz`)), false, "verified archive removed once extracted");
  const downloads = f.origin.requests.length;
  const retry = await f.executor.execute(first);
  assert.equal(retry.idempotent, true);
  assert.equal(f.origin.requests.length, downloads, "an idempotent retry must not download again");
  assert.ok(f.state().storeBackup.target, "a guarded backup is kept");
  assert.equal(JSON.stringify(f.readStore().grants), JSON.stringify(f.initialStore.grants));
});

test("RELEASE GATE: a failed candidate is rolled back in code only; the latest household Store, revocations, commands and cursor survive", async (t) => {
  const f = fixture(t, { unhealthy: [releaseId(3)] });
  const good = releaseId(2);
  assert.equal((await f.executor.execute(f.envelope(good, "4.1.0", "attempt-00000001", f.artifactFor(good), { sequence: 1 }))).ok, true);
  const bad = releaseId(3);
  const rejected = await f.executor.execute(f.envelope(bad, "4.2.0", "attempt-00000002", f.artifactFor(bad), { sequence: 2 }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "CANDIDATE_HEALTH_FAILED");
  assert.equal(rejected.status.phase, "rolled_back");
  assert.equal(f.activeBuild(), good, "application code returned to the predecessor");
  const store = f.readStore();
  assert.ok(f.writes.length >= 2, "the candidate was live and the household wrote while it ran");
  for (const tag of f.writes) {
    assert.ok(store.revocations.includes(tag), `revocation ${tag} must survive the rollback`);
    assert.ok(store.commands.includes(`cmd-${tag}`));
  }
  assert.ok(store.syncCursor > f.initialStore.syncCursor, "sync cursor kept its forward progress");
  assert.ok(store.revocations.includes("rev-1"));
  assert.notEqual(JSON.stringify(store), JSON.stringify(f.initialStore), "the old snapshot was NOT restored");
  assert.ok(fs.existsSync(f.state().storeBackup.target), "the pre-update snapshot is retained only as a guarded manual-recovery file");
  assert.equal(f.state().highWatermarkSequence, 2, "anti-downgrade state is independent of the application rollback");

  const replay = await f.executor.execute(f.envelope(bad, "4.2.0", "attempt-00000009", f.artifactFor(bad), { sequence: 3 }));
  assert.equal(replay.code, "RELEASE_PREVIOUSLY_ATTEMPTED", "a rolled-back release cannot be silently re-offered");
  const older = releaseId(4);
  const stale = await f.executor.execute(f.envelope(older, "4.3.0", "attempt-00000010", f.artifactFor(older), { sequence: 2 }));
  assert.equal(stale.code, "SEQUENCE_NOT_NEWER");
  const forward = releaseId(5);
  const recovered = await f.executor.execute(f.envelope(forward, "4.3.0", "attempt-00000011", f.artifactFor(forward), { sequence: 4 }));
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(f.activeBuild(), forward, "safe forward recovery from a fresh authorised release");
  for (const tag of f.writes) assert.ok(f.readStore().revocations.includes(tag));
});

test("when the predecessor cannot read the candidate's Store, recovery goes FORWARD, never restores an old Store", async (t) => {
  const f = fixture(t, { unhealthy: [releaseId(2)], rollbackCompatible: false });
  const id = releaseId(2);
  const result = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "ROLLBACK_BLOCKED");
  assert.equal(result.status.phase, "failed", "externally reported inside the pre-existing contract");
  assert.equal(result.status.phaseDetail, "manual_recovery");
  assert.equal(result.status.manualRecovery, true);
  assert.equal(f.activeBuild(), id, "candidate stays linked because its Store is the newest data");
  assert.equal(f.calls.start >= 2, true, "household service is brought back up on the candidate");
  assert.ok(f.readStore().revocations.some((entry) => entry.startsWith("live-write")));
  const next = releaseId(3);
  const fixed = await f.executor.execute(f.envelope(next, "4.2.0", "attempt-00000002", f.artifactFor(next), { sequence: 2, minimumPredecessorVersion: "4.0.0", maximumPredecessorVersion: "4.1.0" }));
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal(fixed.status.manualRecovery, false);
});

test("a candidate that restarts during probation is rolled back even though it answered health once", async (t) => {
  const f = fixture(t, { restartsDuringProbation: [releaseId(2)] });
  const id = releaseId(2);
  const result = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }));
  assert.equal(result.code, "CANDIDATE_PROBATION_FAILED");
  assert.equal(f.activeBuild(), f.oldId);
  assert.ok(f.writes.every((tag) => f.readStore().revocations.includes(tag)));
});

test("authenticity, authorisation, compatibility and freshness failures never stop the service or move the link", async (t) => {
  const cases = [
    ["wrong signing key", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000001", f.artifactFor(id), {}, otherKeys.privateKey), "MANIFEST_SIGNATURE_INVALID"],
    ["not targeted at this Hub", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000002", f.artifactFor(id), { targetHubSerials: ["PI-OTHER"] }), "HUB_NOT_AUTHORIZED"],
    ["legacy v1 manifest", (f, id) => { const e = f.envelope(id, "4.1.0", "attempt-a0000003", f.artifactFor(id)); const payload = { version: 1, releaseId: e.payload.releaseId, releaseVersion: "4.1.0", channel: "stable", targetArch: "aarch64", minimumApiVersion: 2, apiVersion: 2, minimumStoreSchemaVersion: 3, storeSchemaVersion: 3, artifactUrl: e.payload.artifactUrl, artifactSha256: e.payload.artifactSha256, signingKeyId: "disposable-test-only", releasedAt: e.payload.releasedAt, expiresAt: e.payload.expiresAt, rollbackPolicy: "restore-previous-release", attemptId: "attempt-a0000003" }; return { payload, signature: crypto.sign(null, Buffer.from(canonicalJson(payload)), keys.privateKey).toString("base64url") }; }, "MANIFEST_VERSION_UNSUPPORTED"],
    ["wrong architecture", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000004", f.artifactFor(id), { targetArch: "x86_64" }), "TARGET_OR_COMPATIBILITY_MISMATCH"],
    ["wrong channel", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000005", f.artifactFor(id), { channel: "beta" }), "TARGET_OR_COMPATIBILITY_MISMATCH"],
    ["incompatible predecessor", (f, id) => f.envelope(id, "4.9.0", "attempt-a0000006", f.artifactFor(id), { minimumPredecessorVersion: "4.5.0", maximumPredecessorVersion: "4.6.0" }), "PREDECESSOR_UNSUPPORTED"],
    ["incompatible Store schema", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000007", f.artifactFor(id), { storeSchemaVersion: 9, minimumStoreSchemaVersion: 3 }), "TARGET_OR_COMPATIBILITY_MISMATCH"],
    ["store writes not backward compatible", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000008", f.artifactFor(id), { storeWriteCompatibility: "migrates-forward-only" }), "STORE_COMPATIBILITY_UNSUPPORTED"],
    ["expired offer", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000009", f.artifactFor(id), { releasedAt: "2026-10-01T00:00:00Z", expiresAt: "2026-10-02T00:00:00Z" }), "MANIFEST_EXPIRED_OR_UNBOUNDED"],
    ["host not on the allowlist", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000010", f.artifactFor(id), { artifactUrl: "https://evil.example.invalid/a.tar.gz" }), "ARTIFACT_URL_INVALID"],
    ["plain http origin", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000011", f.artifactFor(id), { artifactUrl: "http://releases.example.invalid/a.tar.gz" }), "ARTIFACT_URL_INVALID"],
    ["rollback policy that restores data", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000012", f.artifactFor(id), { rollbackPolicy: "restore-previous-release" }), "ARTIFACT_POLICY_INVALID"],
    ["not a newer version", (f, id) => f.envelope(id, "4.0.0", "attempt-a0000013", f.artifactFor(id), { minimumPredecessorVersion: "3.0.0", maximumPredecessorVersion: "3.9.9" }), "RELEASE_DOWNGRADE_OR_REPLAY"],
    ["extra undeclared field", (f, id) => f.envelope(id, "4.1.0", "attempt-a0000014", f.artifactFor(id), { command: "reboot" }), "MANIFEST_SHAPE_INVALID"],
  ];
  for (const [name, build, code] of cases) {
    await t.test(name, async (inner) => {
      const f = fixture(inner);
      const before = fs.readlinkSync(f.currentLink);
      const result = await f.executor.execute(build(f, releaseId(2)));
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      assert.equal(f.calls.stop, 0, "the service was never stopped");
      assert.equal(fs.readlinkSync(f.currentLink), before);
      assert.equal(f.origin.requests.length, 0, "nothing is downloaded for a rejected manifest");
      assert.equal(JSON.stringify(f.readStore()), JSON.stringify(f.initialStore));
    });
  }
});

test("a rolled-back clock cannot revive an expired offer, even across a restart", async (t) => {
  const clock = { now: fixedNow };
  const f = fixture(t, { clock });
  const id = releaseId(2);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  assert.equal((await f.executor.execute(envelope)).ok, true);
  clock.now = fixedNow - 6 * 3600_000; // wound back inside the offer's validity
  const next = releaseId(3);
  const reboot = f.build();
  const result = await reboot.execute(f.envelope(next, "4.2.0", "attempt-00000002", f.artifactFor(next), { sequence: 2 }));
  assert.equal(result.code, "CLOCK_ROLLED_BACK");
});

test("interrupted transfers resume from the exact byte and still verify the complete signed digest", async (t) => {
  const f = fixture(t);
  const id = releaseId(2);
  const big = f.artifactFor(id, [{ name: "payload.bin", data: crypto.randomBytes(200 * 1024) }]);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", big, { sequence: 1 });
  f.origin.interruptAfter = 64 * 1024;
  const interrupted = await f.executor.execute(envelope);
  assert.equal(interrupted.code, "DOWNLOAD_INTERRUPTED");
  const part = path.join(f.releaseRoot, ".downloads", `${envelope.payload.artifactSha256}.part`);
  const partial = fs.statSync(part).size;
  assert.ok(partial > 0 && partial < big.length);
  assert.equal(f.calls.stop, 0);
  f.origin.interruptAfter = null;
  const resumed = await f.executor.execute(envelope);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(f.origin.requests.at(-1).range, `bytes=${partial}-`);
  assert.equal(f.origin.requests.every((request) => request.redirect === "error"), true);
  assert.equal(f.activeBuild(), id);
});

test("hostile or broken origins are rejected: ignored ranges restart, bad ranges, oversize, redirects, errors, corruption", async (t) => {
  await t.test("origin ignores Range and resends from zero", async (inner) => {
    const f = fixture(inner);
    const id = releaseId(2);
    const bytes = f.artifactFor(id, [{ name: "payload.bin", data: crypto.randomBytes(100 * 1024) }]);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000001", bytes, { sequence: 1 });
    f.origin.interruptAfter = 32 * 1024;
    assert.equal((await f.executor.execute(envelope)).code, "DOWNLOAD_INTERRUPTED");
    f.origin.interruptAfter = null; f.origin.ignoreRange = true;
    assert.equal((await f.executor.execute(envelope)).ok, true);
  });
  await t.test("origin returns the wrong byte range", async (inner) => {
    const f = fixture(inner);
    const id = releaseId(2);
    const bytes = f.artifactFor(id, [{ name: "payload.bin", data: crypto.randomBytes(100 * 1024) }]);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000002", bytes, { sequence: 1 });
    f.origin.interruptAfter = 32 * 1024;
    await f.executor.execute(envelope);
    f.origin.interruptAfter = null; f.origin.badContentRange = true;
    assert.equal((await f.executor.execute(envelope)).code, "ARTIFACT_RANGE_INVALID");
  });
  await t.test("digest mismatch removes the partial file and never installs", async (inner) => {
    const f = fixture(inner);
    const id = releaseId(2);
    const bytes = f.artifactFor(id);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000003", bytes, { sequence: 1, artifactSha256: "b".repeat(64) });
    const result = await f.executor.execute(envelope);
    assert.equal(result.code, "ARTIFACT_HASH_MISMATCH");
    assert.equal(fs.readdirSync(path.join(f.releaseRoot, ".downloads")).length, 0);
    assert.equal(f.calls.stop, 0);
  });
  await t.test("origin serves more than the signed size", async (inner) => {
    const f = fixture(inner);
    const id = releaseId(2);
    const bytes = f.artifactFor(id);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000004", bytes, { sequence: 1, artifactSize: bytes.length - 100 });
    assert.equal((await f.executor.execute(envelope)).code, "ARTIFACT_TOO_LARGE");
  });
  await t.test("redirect to another host is refused", async (inner) => {
    const f = fixture(inner);
    const id = releaseId(2);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000005", f.artifactFor(id), { sequence: 1 });
    f.origin.redirectHost = "attacker.example.invalid";
    assert.equal((await f.executor.execute(envelope)).code, "ARTIFACT_FETCH_FAILED");
  });
  await t.test("origin error status", async (inner) => {
    const f = fixture(inner);
    const id = releaseId(2);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000006", f.artifactFor(id), { sequence: 1 });
    f.origin.status = 503;
    assert.equal((await f.executor.execute(envelope)).code, "ARTIFACT_FETCH_FAILED");
  });
  await t.test("insufficient disk space is refused before any download", async (inner) => {
    const f = fixture(inner, { limits: { archiveBytes: 4 * 1024 * 1024 } });
    f.executor.policy.minimumFreeBytes = Number.MAX_SAFE_INTEGER / 4;
    const id = releaseId(2);
    const envelope = f.envelope(id, "4.1.0", "attempt-b0000007", f.artifactFor(id), { sequence: 1 });
    const result = await f.executor.execute(envelope);
    assert.deepEqual([result.ok, result.deferred, result.reason], [true, true, "insufficient_space"], "too little room defers (retention decision) instead of failing the signed attempt");
    assert.equal(f.origin.requests.length, 0);
  });
});

test("an offer outside its signed window is staged and verified but not activated; it activates later without a second download", async (t) => {
  const clock = { now: fixedNow };
  const f = fixture(t, { clock });
  const id = releaseId(2);
  const window = { timeZone: "UTC", startMinute: 13 * 60, endMinute: 15 * 60 };
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1, activation: { notBefore: "2026-10-04T10:00:00Z", jitterSeconds: 0, window } });
  const deferred = await f.executor.execute(envelope);
  assert.equal(deferred.ok, true);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.reason, "outside_window");
  assert.equal(deferred.status.phase, "staged");
  assert.equal(deferred.status.deferred.retryAt, "2026-10-04T13:00:00.000Z");
  assert.equal(f.calls.stop, 0, "staging never touches the running service");
  assert.equal(f.activeBuild(), f.oldId);
  assert.equal(f.origin.requests.length, 1);
  const reboot = f.build();
  assert.equal((await reboot.recoverInterruptedAttempt()).recovered, false, "a deferred stage survives restart");
  clock.now = Date.parse("2026-10-04T13:30:00Z");
  const done = await reboot.execute(envelope);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(f.origin.requests.length, 1, "activation reused the staged, verified release");
  assert.equal(f.activeBuild(), id);
});

test("an expired staged offer is replaced by a fresh higher-sequence attempt: stale candidate removed, running release, rollback and Store kept (Din Home 1, 14 Dec 2026)", async (t) => {
  const clock = { now: fixedNow };
  const f = fixture(t, { clock });
  const running = releaseId(2); const stale = releaseId(3); const fresh = releaseId(4);
  assert.equal((await f.executor.execute(f.envelope(running, "4.1.0", "attempt-00000001", f.artifactFor(running), { sequence: 4 }))).ok, true);
  const window = { timeZone: "UTC", startMinute: 13 * 60, endMinute: 15 * 60 };
  const old = f.envelope(stale, "4.2.0", "attempt-00000002", f.artifactFor(stale), { sequence: 5, activation: { notBefore: "2026-10-04T10:00:00Z", jitterSeconds: 0, window } });
  assert.equal((await f.executor.execute(old)).reason, "outside_window");
  assert.equal(fs.existsSync(path.join(f.releaseRoot, stale)), true);
  // The offer expires unused and the Hub reboots: the stale candidate is still on disk and still recorded.
  clock.now = Date.parse("2026-10-06T12:00:00Z");
  const reboot = f.build();
  await reboot.recoverInterruptedAttempt();
  const before = f.readStore();
  const next = f.envelope(fresh, "4.3.0", "attempt-00000003", f.artifactFor(fresh), { sequence: 6, releasedAt: "2026-10-06T11:00:00Z", expiresAt: "2026-10-07T11:00:00Z", minimumPredecessorVersion: "4.1.0", maximumPredecessorVersion: "4.1.0", activation: { notBefore: "2026-10-06T11:00:00Z", jitterSeconds: 0, window } });
  const staged = await reboot.execute(next);
  assert.deepEqual([staged.ok, staged.reason], [true, "outside_window"], JSON.stringify(staged));
  assert.equal(fs.existsSync(path.join(f.releaseRoot, stale)), false, "the expired candidate is reconciled by the new staging");
  assert.equal(f.activeBuild(), running);
  assert.equal(fs.existsSync(path.join(f.releaseRoot, f.oldId)), true, "the rollback target survives staging");
  assert.deepEqual(f.readStore(), before, "staging never touches the household Store");
  clock.now = Date.parse("2026-10-06T13:30:00Z");
  assert.equal((await reboot.execute(next)).ok, true);
  assert.equal(f.activeBuild(), fresh);
  assert.deepEqual(fs.readdirSync(f.releaseRoot).filter((n) => /^native-v2-/.test(n)).sort(), [running, fresh].sort(), "running plus one previous");
  assert.equal(f.state().highWatermarkSequence, 6);
});

test("without a live authorization from the current sync, nothing activates", async (t) => {
  const f = fixture(t);
  const strict = new NativeReleaseExecutor({ ...Object.fromEntries(Object.entries(f.executor).filter(() => false)), policy: f.executor.policy, releaseRoot: f.releaseRoot, currentLink: f.currentLink, statePath: f.statePath, envPath: path.join(f.root, "production.env"), dataFile: f.dataFile, now: () => fixedNow, hubSerial: () => HUB, fetchImpl: f.origin.fetch, limits: { healthAttempts: 1, healthDelayMs: 0, probationChecks: 1, probationDelayMs: 0 }, preflight: async (_d, p) => p.releaseId, storePreflight: async () => ({}), healthCheck: async () => ({ ok: true }), sleep: async () => {} });
  const id = releaseId(2);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  const result = await strict.execute(envelope, { authorization: "none" });
  assert.equal(result.deferred, true);
  assert.equal(result.reason, "awaiting_current_authorization");
  assert.equal(fs.readlinkSync(f.currentLink), f.oldRelease);
});

test("updater reports the installed build after a manual install without resetting the replay floor", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.statePath), { recursive: true });
  fs.writeFileSync(f.statePath, JSON.stringify({
    version: 1, phase: "idle", usedAttemptIds: [], highWatermarkSequence: 7,
    activeRelease: { releaseId: releaseId(99), releaseVersion: "3.9.0", manifestDigest: null },
  }));
  const status = f.build().status();
  assert.equal(status.activeReleaseId, f.oldId);
  assert.equal(status.activeReleaseVersion, "4.0.0");
  assert.equal(status.sequenceFloor, 7);
});

test("OTA rejects a legacy directory before touching the running installation", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.currentLink);
  fs.renameSync(f.oldRelease, f.currentLink);
  const id = releaseId(2);
  const result = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }));
  assert.equal(result.code, "OTA_PREDECESSOR_LAYOUT_UNSUPPORTED");
  assert.equal(f.calls.stop, 0);
  assert.equal(f.origin.requests.length, 0);
  assert.equal(fs.lstatSync(f.currentLink).isDirectory(), true);
});

test("fleet activation must be delivered again after staging", async (t) => {
  const clock = { now: fixedNow };
  let expireAtSwitch = true;
  const f = fixture(t, { clock, onPersist: (phase) => {
    // The lease runs out while the release is being fetched and verified, i.e. BEFORE the app is stopped.
    if (phase === "verifying" && expireAtSwitch) { clock.monotonic = fixedNow + 20_000; clock.now -= 1_000; }
  } });
  const strict = f.build({ authorizeOffline: false });
  const id = releaseId(2);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  const result = await strict.execute(envelope, { authorization: fixedNow + 20_000 });
  assert.equal(result.deferred, true);
  assert.equal(result.reason, "awaiting_current_authorization");
  assert.equal(fs.readlinkSync(f.currentLink), f.oldRelease);
  assert.equal((await strict.execute(envelope)).deferred, true, "a paused offer must stay staged");
  assert.equal(fs.readlinkSync(f.currentLink), f.oldRelease);
  const expired = await strict.execute(envelope, { authorization: fixedNow + 20_000 });
  assert.equal(expired.deferred, true);
  assert.equal(f.activeBuild(), f.oldId);
  assert.equal(f.calls.stop, 0, "an expired lease is caught BEFORE the app is stopped, so the household sees no restart");
  expireAtSwitch = false;
  const activated = await strict.execute(envelope, { authorization: f.clock.monotonic + 20_000 });
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(f.activeBuild(), id);
  assert.equal(f.origin.requests.length, 1);
});

test("a stop that outlives the 20 s activation lease still activates (7 Dec 2026: 83 pointless restarts)", async (t) => {
  const clock = { now: fixedNow };
  const f = fixture(t, { clock, onPersist: (phase) => {
    // The app stops slowly: by the time it is down, the lease that authorised the start has run out.
    if (phase === "maintenance") clock.monotonic = fixedNow + 60_000;
  } });
  const strict = f.build({ authorizeOffline: false });
  const id = releaseId(2);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  assert.equal((await strict.execute(envelope, { authorization: fixedNow + 20_000 })).deferred, true, "the first delivery only stages the release");
  assert.equal(f.calls.stop, 0);
  const result = await strict.execute(envelope, { authorization: fixedNow + 20_000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(result.deferred, true, JSON.stringify(result));
  assert.equal(f.activeBuild(), id, JSON.stringify(result));
  assert.equal(f.calls.stop, 1, "stopped exactly once");
});

test("one installer at a time: concurrent offers and a live manual installer both lose to the first", async (t) => {
  const f = fixture(t);
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const original = f.origin.fetch;
  f.origin.fetch = async (...args) => { await gate; return original(...args); };
  const rebuilt = f.build();
  const id = releaseId(2);
  const first = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  const pending = rebuilt.execute(first);
  await new Promise((resolve) => setImmediate(resolve));
  const other = releaseId(3);
  const concurrent = await rebuilt.execute(f.envelope(other, "4.2.0", "attempt-00000002", f.artifactFor(other), { sequence: 2 }));
  assert.equal(concurrent.code, "UPDATE_ALREADY_RUNNING");
  f.origin.bytes = original ? f.origin.bytes : null;
  release();
  await pending;

  const blocker = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "ignore" });
  t.after(() => blocker.kill());
  const lock = path.join(path.dirname(f.statePath), "install.lock.d");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner"), `${blocker.pid}\n`);
  const third = releaseId(4);
  const conflict = await f.build().execute(f.envelope(third, "4.3.0", "attempt-00000003", f.artifactFor(third), { sequence: 3 }));
  assert.equal(conflict.code, "INSTALLER_CONFLICT");
  blocker.kill();
  await new Promise((resolve) => blocker.once("exit", resolve));
  const afterDeath = await f.build().execute(f.envelope(third, "4.3.0", "attempt-00000004", f.artifactFor(third), { sequence: 3 }));
  assert.equal(afterDeath.ok, true, "a stale lock from a dead installer is reclaimed");
});

test("unsafe archives are rejected by both extractors and cannot activate", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-updater-archive-"));
  t.after(() => removeReadonlyTree(root));
  const hostile = {
    "path traversal": tarGz({ name: "../escape", data: Buffer.from("x") }),
    "absolute path": tarGz({ name: "/etc/cron.d/x", data: Buffer.from("x") }),
    "symlink escaping the tree": tarGz({ name: "link", type: "2", linkName: "../../etc/passwd" }),
    "absolute symlink": tarGz({ name: "link", type: "2", linkName: "/etc/passwd" }),
    "private key material": tarGz({ name: "secrets/signing.pem", data: Buffer.from("x") }),
    "environment file": tarGz({ name: ".env", data: Buffer.from("x") }),
    "environment variant": tarGz({ name: "src/.env.local", data: Buffer.from("x") }),
    "duplicate entries": tarGz({ name: "a", data: Buffer.from("1") }, { name: "a", data: Buffer.from("2") }),
    "device node": tarGz({ name: "dev", type: "3" }),
    "hard link": tarGz({ name: "hard", type: "1", linkName: "a" }),
    "truncated gzip": tarGz({ name: "a", data: crypto.randomBytes(4096) }).subarray(0, 60),
  };
  let n = 0;
  for (const [name, bytes] of Object.entries(hostile)) {
    n += 1;
    const sync = path.join(root, `sync-${n}`);
    const stream = path.join(root, `stream-${n}`);
    const file = path.join(root, `a-${n}.tar.gz`);
    fs.writeFileSync(file, bytes);
    assert.throws(() => extractSafeUstarGzip(bytes, sync), undefined, `buffered extractor must reject: ${name}`);
    await assert.rejects(() => extractSafeUstarGzipFile(file, stream), undefined, `streaming extractor must reject: ${name}`);
  }
  assert.equal(fs.existsSync(path.join(root, "escape")), false);
  const bomb = zlib.gzipSync(Buffer.concat([tarEntry({ name: "big", data: Buffer.alloc(6 * 1024 * 1024) }), Buffer.alloc(1024)]));
  fs.writeFileSync(path.join(root, "bomb.tar.gz"), bomb);
  await assert.rejects(() => extractSafeUstarGzipFile(path.join(root, "bomb.tar.gz"), path.join(root, "bomb-out"), { archiveBytes: 1 << 20, expandedBytes: 4 * 1024 * 1024, entries: 100 }), /expanded size bound/);

  const template = path.join(root, "template-out");
  fs.writeFileSync(path.join(root, "template.tar.gz"), tarGz({ name: ".env.example", data: Buffer.from("PUBLIC=template\n") }));
  await extractSafeUstarGzipFile(path.join(root, "template.tar.gz"), template);
  assert.equal(fs.readFileSync(path.join(template, ".env.example"), "utf8"), "PUBLIC=template\n", "the public .env.example template the fingerprint requires is allowed");
  const good = tarGz({ name: "dir", type: "5" }, { name: "dir/file", data: crypto.randomBytes(100_000) }, { name: "dir/link", type: "2", linkName: "file" });
  fs.writeFileSync(path.join(root, "good.tar.gz"), good);
  const out = path.join(root, "good-out");
  const result = await extractSafeUstarGzipFile(path.join(root, "good.tar.gz"), out);
  assert.equal(result.entries, 3);
  assert.equal(fs.readlinkSync(path.join(out, "dir", "link")), "file");
  assert.equal(sha256File(path.join(out, "dir", "file")).length, 64);

  const f = fixture(t);
  const id = releaseId(2);
  f.origin.bytes = hostile["path traversal"];
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", hostile["path traversal"], { sequence: 1 });
  assert.equal((await f.executor.execute(envelope)).ok, false);
  assert.equal(f.calls.stop, 0);
  assert.equal(fs.existsSync(path.join(f.root, "escape")), false);
});

test("runtime sealing preserves the private environment mode and rejects links escaping the release", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-updater-seal-"));
  t.after(() => removeReadonlyTree(root));
  const nested = path.join(root, "src", "updater");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(root, ".env"), "DISPOSABLE_TEST_ONLY=value\n", { mode: 0o600 });
  fs.writeFileSync(path.join(nested, "service.js"), "module.exports = true\n", { mode: 0o644 });
  sealReleaseForRuntime(root);
  assert.equal(fs.statSync(root).mode & 0o777, 0o555);
  assert.equal(fs.statSync(path.join(nested, "service.js")).mode & 0o777, 0o444);
  assert.equal(fs.statSync(path.join(root, ".env")).mode & 0o777, 0o600);
  const badRoot = `${root}-bad`;
  const other = `${root}-outside`;
  fs.mkdirSync(badRoot);
  fs.mkdirSync(other);
  t.after(() => removeReadonlyTree(badRoot));
  t.after(() => removeReadonlyTree(other));
  fs.symlinkSync(other, path.join(badRoot, "escape"));
  assert.throws(() => sealReleaseForRuntime(badRoot), /outside its immutable root/);
});

// ---- exhaustive interruption matrix ------------------------------------------------------------

// Platform (hubSyncIngestion) rejects an update.status whose phase moves backwards within one attempt id,
// or that leaves a terminal phase. A rejected event would wedge the Hub's sync stream, so the executor
// must never produce one. This mirrors that exact rule over every durable state write.
const PLATFORM_RANK = { idle: 0, downloading: 1, verifying: 2, staged: 3, maintenance: 4, activating: 5, health_check: 6, active: 7, failed: 7, rolled_back: 7 };
function platformMonotone(log) {
  const last = new Map();
  for (const { id, phase } of log) {
    if (id === null) continue;
    const prior = last.get(id);
    if (prior !== undefined) {
      assert.ok(PLATFORM_RANK[phase] >= PLATFORM_RANK[prior], `attempt ${id} moved backwards ${prior} -> ${phase}`);
      if (["active", "failed", "rolled_back"].includes(prior)) assert.equal(phase, prior, `attempt ${id} left terminal ${prior} -> ${phase}`);
    }
    last.set(id, phase);
  }
}
const statusTap = (log) => (_phase, state) => {
  const external = { probation: "health_check", rolling_back: "health_check", manual_recovery: "failed" }[state.phase] || state.phase;
  log.push({ id: state.lastAttempt?.attemptId ?? null, phase: external });
};

test("status events never regress within an attempt id: a resumed transfer is reported under a derived id", async (t) => {
  const log = [];
  const f = fixture(t, { onPersist: statusTap(log) });
  const id = releaseId(2);
  const big = f.artifactFor(id, [{ name: "payload.bin", data: crypto.randomBytes(200 * 1024) }]);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", big, { sequence: 1 });
  f.origin.interruptAfter = 64 * 1024;
  const first = await f.executor.execute(envelope);
  assert.equal(first.status.lastAttempt.attemptId, "attempt-00000001");
  f.origin.interruptAfter = null;
  const second = await f.executor.execute(envelope);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.status.lastAttempt.attemptId, "attempt-00000001-r1");
  platformMonotone(log);
  assert.ok(new Set(log.map((entry) => entry.id)).size >= 2);
  assert.equal(f.state().usedAttemptIds.some((entry) => entry.attemptId === "attempt-00000001"), true, "replay protection still uses the signed base id");
});

function assertSafeAfterRestart(f, label) {
  const state = f.state();
  const link = fs.realpathSync(f.currentLink);
  const build = JSON.parse(fs.readFileSync(path.join(link, "BUILD.json"), "utf8"));
  assert.equal(path.basename(link), build.buildId, `${label}: link targets a complete release`);
  assert.ok([f.oldId, releaseId(2)].includes(build.buildId), `${label}: link is the predecessor or the candidate`);
  assert.ok(VALID_STATUS_PHASES.has(f.build().status().phase), `${label}: external phase stays inside the contract`);
  assert.equal(["downloading", "verifying", "maintenance", "activating", "health_check", "probation", "rolling_back"].includes(state.phase), false, `${label}: no in-flight phase remains (${state.phase})`);
  const store = f.readStore();
  assert.equal(store.identity.serial, HUB, `${label}: identity preserved`);
  assert.deepEqual(store.grants, f.initialStore.grants, `${label}: grants preserved, none resurrected`);
  assert.ok(store.revocations.includes("rev-1"), `${label}: revocations preserved`);
  for (const tag of f.writes) assert.ok(store.revocations.includes(tag), `${label}: household write ${tag} survived`);
  assert.ok(store.syncCursor >= f.initialStore.syncCursor, `${label}: cursor never moves backwards`);
  assert.ok(["active", "rolled_back", "failed", "manual_recovery", "idle", "staged"].includes(state.phase), `${label}: settled phase (${state.phase})`);
  if (state.phase === "staged") assert.ok(state.staged && build.buildId === f.oldId, `${label}: a deferred stage never changes the running release`);
  if (build.buildId === releaseId(2) && state.phase === "active") assert.equal(state.activeRelease.releaseId, releaseId(2));
  return { state, build };
}

test("power loss after every durable state write: restart recovers to a verified release with all household data intact", async (t) => {
  const counter = fixture(t);
  let persists = 0;
  const probe = fixture(t, { onPersist: () => { persists += 1; } });
  const id = releaseId(2);
  assert.equal((await probe.executor.execute(probe.envelope(id, "4.1.0", "attempt-00000001", probe.artifactFor(id), { sequence: 1 }))).ok, true);
  assert.ok(persists >= 10, `expected many persisted transitions, saw ${persists}`);
  void counter;
  for (let crashAt = 1; crashAt <= persists; crashAt += 1) {
    await t.test(`crash immediately after durable write #${crashAt}`, async (inner) => {
      let seen = 0;
      const log = [];
      const tap = statusTap(log);
      const f = fixture(inner, { onPersist: (phase, state) => { tap(phase, state); seen += 1; if (seen === crashAt) throw Object.assign(new Error(`power loss after ${phase}`), { simulatedPowerLoss: true }); } });
      const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
      await assert.rejects(() => f.executor.execute(envelope), /power loss/);
      const reboot = f.build();
      const recovered = await reboot.recoverInterruptedAttempt();
      assert.equal(recovered.ok, true, `recovery must succeed (#${crashAt})`);
      const { state } = assertSafeAfterRestart(f, `#${crashAt}`);
      if (state.phase === "active") assert.equal(state.highWatermarkSequence, 1);
      platformMonotone(log);
      // Whatever happened, a fresh authorised newer release can always proceed afterwards.
      const next = releaseId(3);
      const forward = await f.build().execute(f.envelope(next, "4.2.0", `attempt-0000f${String(crashAt).padStart(3, "0")}`, f.artifactFor(next), { sequence: 2, minimumPredecessorVersion: "4.0.0", maximumPredecessorVersion: "4.1.0" }));
      assert.equal(forward.ok, true, `forward recovery after crash #${crashAt}: ${JSON.stringify(forward)}`);
    });
  }
});

test("power loss between service operations (stop/start/switch) never loses data or leaves an unusable link", async (t) => {
  for (const [name, hook] of [["stop", "stopService"], ["start", "startService"]]) {
    for (const nth of [1, 2, 3]) {
      await t.test(`crash during ${name} call #${nth}`, async (inner) => {
        const f = fixture(inner, { unhealthy: nth === 3 ? [releaseId(2)] : [] });
        let count = 0;
        const inject = (original) => async () => { count += 1; if (count === nth) throw Object.assign(new Error("power loss"), { simulatedPowerLoss: true }); return original(); };
        f.executor[hook] = inject(f.executor[hook]);
        const id = releaseId(2);
        const outcome = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 })).catch((error) => ({ crashed: error.simulatedPowerLoss === true }));
        if (outcome.crashed) {
          assert.equal((await f.build().recoverInterruptedAttempt()).ok, true);
        }
        assertSafeAfterRestart(f, `${name}#${nth}`);
      });
    }
  }
});

test("a stop that fails or times out restarts the unchanged app and reports SERVICE_STOP_FAILED", async (t) => {
  const f = fixture(t);
  let stops = 0;
  f.executor.stopService = async () => { stops += 1; throw new Error("fixed updater service operation failed"); };
  const startsBefore = f.calls.start;
  const id = releaseId(2);
  const result = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "SERVICE_STOP_FAILED");
  assert.equal(stops, 1);
  assert.equal(f.calls.start, startsBefore + 1, "the app is started again after the failed stop");
  assert.equal(result.status.lastAttempt.result, "SERVICE_STOP_FAILED");
  assert.equal(fs.realpathSync(f.currentLink), fs.realpathSync(f.oldRelease), "the link still points at the previous release");
});

test("status always reports a phase from the existing Hub/Platform contract", async (t) => {
  const f = fixture(t, { unhealthy: [releaseId(2)], rollbackCompatible: false });
  const id = releaseId(2);
  const result = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }));
  assert.ok(VALID_STATUS_PHASES.has(result.status.phase));
  assert.ok(VALID_STATUS_PHASES.has(result.status.lastAttempt.phase));
  assert.match(result.status.lastAttempt.result, /^[a-z_]+$/);
  assert.equal(JSON.stringify(result.status).includes("http"), false, "no URL or path leaks into status");
});

test("disk stays bounded: after a commit only the running release and its predecessor remain; unknown entries are never touched", async (t) => {
  const f = fixture(t);
  const sealed = (id, age) => {
    const dir = path.join(f.releaseRoot, id);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "BUILD.json"), JSON.stringify({ buildId: id, packageVersion: "1.0.0", mode: "native-v2" }));
    fs.writeFileSync(path.join(dir, "src", "x.js"), "1");
    sealReleaseForRuntime(dir);
    fs.utimesSync(dir, new Date(Date.now() - age * 1000), new Date(Date.now() - age * 1000));
    return dir;
  };
  const old = [releaseId(90), releaseId(91), releaseId(92), releaseId(93)];
  old.forEach((id, i) => sealed(id, (old.length - i) * 1000)); // 93 is the newest of the old ones
  fs.mkdirSync(path.join(f.releaseRoot, `.stage-${releaseId(9)}-Ab12Cd`), { recursive: true });
  fs.mkdirSync(path.join(f.releaseRoot, ".stage-leftover"), { recursive: true });
  fs.mkdirSync(path.join(f.releaseRoot, "not-a-release"), { recursive: true });
  const id = releaseId(2);
  assert.equal((await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }))).ok, true);
  const left = fs.readdirSync(f.releaseRoot).sort();
  assert.ok(left.includes(id), "active kept");
  assert.ok(left.includes(f.oldId), "predecessor kept");
  // Owner retention decision (4 Dec 2026): running release + ONE previous release only.
  for (const gone of [releaseId(90), releaseId(91), releaseId(92), releaseId(93)]) assert.equal(left.includes(gone), false, `${gone} pruned`);
  assert.equal(left.includes(`.stage-${releaseId(9)}-Ab12Cd`), false, "leftover staging removed");
  assert.ok(left.includes(".stage-leftover"), "a directory the updater cannot positively identify is kept");
  assert.ok(left.includes("not-a-release"), "unknown directories are never touched");
});

test("D29 window 01:00–04:00 Europe/London: a staged release activates only inside the window on both sides of each DST change", async (t) => {
  const window = { timeZone: "Europe/London", startMinute: 60, endMinute: 240 };
  const scenarios = [
    // BST ends 2026-10-25 01:00Z (clocks 02:00 BST -> 01:00 GMT).
    { name: "autumn", released: "2026-10-24T00:00:00Z", expires: "2026-10-27T00:00:00Z", steps: [["2026-10-24T20:00:00Z", false], ["2026-10-24T23:59:00Z", false], ["2026-10-25T00:30:00Z", true]] },
    // BST starts 2027-03-28 01:00Z (clocks 01:00 GMT -> 02:00 BST): 00:30Z is 00:30 GMT = outside; 01:30Z is 02:30 BST = inside.
    { name: "spring", released: "2027-03-27T00:00:00Z", expires: "2027-03-30T00:00:00Z", steps: [["2027-03-27T20:00:00Z", false], ["2027-03-28T00:30:00Z", false], ["2027-03-28T01:30:00Z", true]] },
    // Ordinary winter and summer days.
    { name: "winter", released: "2026-12-01T00:00:00Z", expires: "2026-12-05T00:00:00Z", steps: [["2026-12-01T12:00:00Z", false], ["2026-12-02T04:30:00Z", false], ["2026-12-03T02:00:00Z", true]] },
    { name: "summer", released: "2027-07-01T00:00:00Z", expires: "2027-07-05T00:00:00Z", steps: [["2027-07-01T12:00:00Z", false], ["2027-07-02T03:30:00Z", false], ["2027-07-03T00:30:00Z", true]] },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (inner) => {
      const clock = { now: Date.parse(scenario.steps[0][0]) };
      const f = fixture(inner, { clock });
      f.executor.policy.maxManifestLifetimeMs = 7 * 24 * 3600_000;
      const id = releaseId(2);
      const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1, releasedAt: scenario.released, expiresAt: scenario.expires, activation: { notBefore: scenario.released, jitterSeconds: 0, window } });
      for (const [at, shouldActivate] of scenario.steps) {
        clock.now = Date.parse(at);
        const result = await f.executor.execute(envelope);
        if (shouldActivate) { assert.equal(result.ok, true, `${at}: ${JSON.stringify(result)}`); assert.equal(f.activeBuild(), id, `${at} activates inside the window`); }
        else { assert.equal(result.deferred, true, `${at} is outside the window`); assert.equal(f.activeBuild(), f.oldId); assert.equal(f.calls.stop, 0); }
      }
      assert.equal(f.origin.requests.length, 1, "downloaded once, staged, then activated");
    });
  }
});

test("RETENTION ACCEPTANCE: two sequential upgrades leave only the running release and its immediate predecessor, and rollback still works", async (t) => {
  const f = fixture(t, { unhealthy: [releaseId(4)] });
  // A manually installed Hub: older releases, installer previous-* symlinks and a legacy previous-* directory.
  const legacy = path.join(f.releaseRoot, "previous-20260101T000000Z-1");
  fs.mkdirSync(legacy); fs.writeFileSync(path.join(legacy, "keep"), "legacy tree is not managed software");
  for (const n of [80, 81]) { const dir = path.join(f.releaseRoot, releaseId(n)); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, "BUILD.json"), "{}"); }
  fs.symlinkSync(path.join(f.releaseRoot, releaseId(80)), path.join(f.releaseRoot, "previous-20261101T000000Z-80"));
  fs.symlinkSync(path.join(f.releaseRoot, releaseId(81)), path.join(f.releaseRoot, "previous-20261102T000000Z-81"));
  const storeBefore = fs.readFileSync(f.dataFile, "utf8");
  const envBefore = fs.readFileSync(path.join(f.root, "production.env"), "utf8");
  const second = releaseId(2), third = releaseId(3);
  assert.equal((await f.executor.execute(f.envelope(second, "4.1.0", "attempt-00000001", f.artifactFor(second), { sequence: 1 }))).ok, true);
  let left = fs.readdirSync(f.releaseRoot).filter((n) => !n.startsWith("."));
  assert.deepEqual(left.filter((n) => /^native-v2-/.test(n)).sort(), [f.oldId, second].sort(), "after upgrade 1: running + the release it replaced");
  assert.equal(left.includes("previous-20261101T000000Z-80") || left.includes("previous-20261102T000000Z-81"), false, "installer links to removed releases are cleared");
  assert.ok(left.includes("previous-20260101T000000Z-1"), "a legacy previous-* directory is never touched");
  assert.equal((await f.executor.execute(f.envelope(third, "4.2.0", "attempt-00000002", f.artifactFor(third), { sequence: 2 }))).ok, true);
  left = fs.readdirSync(f.releaseRoot).filter((n) => /^native-v2-/.test(n)).sort();
  assert.deepEqual(left, [second, third].sort(), "after upgrade 2: only the running release and its immediate predecessor");
  assert.equal(fs.existsSync(path.join(f.releaseRoot, ".downloads")) ? fs.readdirSync(path.join(f.releaseRoot, ".downloads")).length : 0, 0, "no temporary packages remain");
  // Rollback still works with the pruned layout: an unhealthy fourth release returns to the third.
  const bad = releaseId(4);
  const rejected = await f.executor.execute(f.envelope(bad, "4.3.0", "attempt-00000003", f.artifactFor(bad), { sequence: 3 }));
  assert.equal(rejected.status.phase, "rolled_back");
  assert.equal(f.activeBuild(), third);
  left = fs.readdirSync(f.releaseRoot).filter((n) => /^native-v2-/.test(n)).sort();
  assert.deepEqual(left, [second, third].sort(), "the failed, burned candidate is removed after the confirmed rollback; the rollback target stays");
  // Household data, identity and configuration are never pruned; the Store kept every live write.
  const store = f.readStore();
  for (const tag of f.writes) assert.ok(store.revocations.includes(tag));
  assert.ok(fs.existsSync(f.dataFile) && storeBefore.length > 0, "the Store file is never pruned");
  assert.equal(fs.readFileSync(path.join(f.root, "production.env"), "utf8"), envBefore);
  assert.ok(fs.existsSync(f.state().storeBackup?.target ?? f.dataFile));
});

test("free space is checked before staging: old managed software is pruned first, and if there is still no room the update defers without using the attempt", async (t) => {
  const huge = 1e15;
  const f = fixture(t, { limits: { minimumExpandedEstimateBytes: huge, expandedBytes: huge } });
  const extra = path.join(f.releaseRoot, releaseId(70)); fs.mkdirSync(extra); fs.writeFileSync(path.join(extra, "BUILD.json"), "{}");
  // A manually installed Hub: the installer's newest previous-* link names the rollback target (69).
  const target = path.join(f.releaseRoot, releaseId(69)); fs.mkdirSync(target); fs.writeFileSync(path.join(target, "BUILD.json"), "{}");
  fs.symlinkSync(target, path.join(f.releaseRoot, "previous-20261101T000000Z-69"));
  const id = releaseId(2);
  const envelope = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 });
  const result = await f.executor.execute(envelope);
  assert.deepEqual([result.ok, result.deferred, result.reason], [true, true, "insufficient_space"]);
  assert.equal(f.origin.requests.length, 0, "nothing was downloaded");
  assert.equal(result.status.lastAttempt.result, "deferred_insufficient_space");
  assert.equal(f.activeBuild(), f.oldId, "the running release is untouched");
  assert.equal(fs.existsSync(extra), false, "unprotected old software was pruned to make room");
  assert.ok(fs.existsSync(f.oldRelease), "the running release is never pruned");
  assert.ok(fs.existsSync(target), "the installer's rollback target is kept");
  assert.equal(f.state().usedAttemptIds.some((e) => (typeof e === "string" ? e : e.attemptId) === "attempt-00000001"), false, "the signed attempt was not consumed");
  // With room available the same signed attempt installs normally.
  const roomy = f.build();
  Object.assign(roomy.limits, { minimumExpandedEstimateBytes: 1, expandedBytes: 8 * 1024 * 1024 });
  assert.equal((await roomy.execute(envelope)).ok, true);
  assert.equal(f.activeBuild(), id);
});

// A manual install exactly as scripts/install-pi.sh does it: the old /opt/dinodia-os link is MOVED to
// <releaseRoot>/previous-<timestamp>-<pid> (so it points at the release that was running) and a new link
// points at the newly installed release. The root updater's own state file is not touched.
function manualInstall(f, id, version, stamp = "20261206T120000Z-4242") {
  const dir = path.join(f.releaseRoot, id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "BUILD.json"), JSON.stringify({ buildId: id, packageVersion: version, mode: "native-v2" }));
  fs.writeFileSync(path.join(dir, "marker"), id);
  fs.renameSync(f.currentLink, path.join(f.releaseRoot, `previous-${stamp}`));
  fs.symlinkSync(dir, f.currentLink);
  return dir;
}
const releaseDirs = (f) => fs.readdirSync(f.releaseRoot).filter((n) => /^native-v2-[a-f0-9]{24}$/.test(n)).sort();
const lowSpace = (executor) => Object.assign(executor.limits, { minimumExpandedEstimateBytes: 1e15, expandedBytes: 1e15 });
const roomy = (executor) => Object.assign(executor.limits, { minimumExpandedEstimateBytes: 1, expandedBytes: 8 * 1024 * 1024 });

test("RETENTION after OTA then MANUAL INSTALL: with stale updater predecessor state and low space, the running release and the installer's real rollback target survive", async (t) => {
  const f = fixture(t);
  const A = f.oldId, B = releaseId(2), C = releaseId(5), D = releaseId(6);
  // 1. A successful OTA A -> B. The updater records A as B's rollback target.
  assert.equal((await f.executor.execute(f.envelope(B, "4.1.0", "attempt-00000001", f.artifactFor(B), { sequence: 1 }))).ok, true);
  assert.deepEqual(releaseDirs(f), [A, B].sort());
  assert.equal(f.state().previousBuildId, A);
  // 2. The owner then installs C by hand. The updater's state still says "previous = A" (stale).
  manualInstall(f, C, "4.1.5");
  const restarted = f.build();
  assert.equal(f.activeBuild(), C);
  assert.equal(f.state().previousBuildId, A, "precondition: the updater's recorded predecessor is stale");
  // 3. A new OTA offer arrives while free space is short: prune first, then defer.
  lowSpace(restarted);
  const envelopeD = f.envelope(D, "4.2.0", "attempt-00000002", f.artifactFor(D), { sequence: 2 });
  const deferred = await restarted.execute(envelopeD);
  assert.deepEqual([deferred.ok, deferred.deferred, deferred.reason], [true, true, "insufficient_space"]);
  assert.equal(f.activeBuild(), C, "the running release is untouched");
  assert.ok(fs.existsSync(path.join(f.releaseRoot, C)), "the running release C survives");
  assert.ok(fs.existsSync(path.join(f.releaseRoot, B)), "C's ACTUAL immediate rollback target B (the installer's previous link) survives");
  assert.equal(fs.existsSync(path.join(f.releaseRoot, A)), false, "the stale recorded predecessor A is the one pruned");
  assert.equal(fs.realpathSync(path.join(f.releaseRoot, "previous-20261206T120000Z-4242")), fs.realpathSync(path.join(f.releaseRoot, B)), "the installer rollback link still resolves");
  // 4. With room the same signed attempt installs; afterwards only D and its predecessor C remain.
  roomy(restarted);
  assert.equal((await restarted.execute(envelopeD)).ok, true);
  assert.deepEqual(releaseDirs(f), [C, D].sort(), "running D + its immediate predecessor C");
  assert.equal(fs.existsSync(path.join(f.releaseRoot, "previous-20261206T120000Z-4242")), false, "the installer link to the removed B is cleared");
  // 5. Rollback still returns to C under low space (the failed candidate is removed, C is kept).
  const E = releaseId(7);
  f.config.unhealthy.add(E);
  const rejected = await restarted.execute(f.envelope(E, "4.3.0", "attempt-00000003", f.artifactFor(E), { sequence: 3 }));
  assert.equal(rejected.status.phase, "rolled_back");
  assert.equal(f.activeBuild(), D);
  lowSpace(restarted);
  const F = releaseId(8);
  const again = await restarted.execute(f.envelope(F, "4.4.0", "attempt-00000004", f.artifactFor(F), { sequence: 4 }));
  assert.equal(again.deferred, true);
  assert.deepEqual(releaseDirs(f), [C, D].sort(), "after a rolled-back attempt, a low-space prune still keeps D's real rollback target C");
  const store = f.readStore();
  for (const tag of f.writes) assert.ok(store.revocations.includes(tag), "the live household Store kept every write");
});

test("RETENTION after a ROLLED-BACK attempt: low space never prunes the committed predecessor even though the attempt overwrote previousBuildId", async (t) => {
  const f = fixture(t, { unhealthy: [releaseId(3)] });
  const A = f.oldId, B = releaseId(2), C = releaseId(3), D = releaseId(4);
  assert.equal((await f.executor.execute(f.envelope(B, "4.1.0", "attempt-00000001", f.artifactFor(B), { sequence: 1 }))).ok, true);
  const junk = path.join(f.releaseRoot, releaseId(70)); fs.mkdirSync(junk); fs.writeFileSync(path.join(junk, "BUILD.json"), "{}");
  const rejected = await f.executor.execute(f.envelope(C, "4.2.0", "attempt-00000002", f.artifactFor(C), { sequence: 2 }));
  assert.equal(rejected.status.phase, "rolled_back");
  assert.equal(f.state().previousBuildId, B, "precondition: the failed attempt overwrote previousBuildId with the running release");
  lowSpace(f.executor);
  const deferred = await f.executor.execute(f.envelope(D, "4.3.0", "attempt-00000003", f.artifactFor(D), { sequence: 3 }));
  assert.equal(deferred.deferred, true);
  assert.deepEqual(releaseDirs(f), [A, B].sort(), "running B and its committed rollback target A survive; only unmanaged-by-retention junk is pruned");
});

test("RETENTION when the rollback target cannot be identified: no release directory is pruned, even under low space", async (t) => {
  const f = fixture(t);
  const other = path.join(f.releaseRoot, releaseId(70)); fs.mkdirSync(other); fs.writeFileSync(path.join(other, "BUILD.json"), "{}");
  lowSpace(f.executor);
  const id = releaseId(2);
  const deferred = await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }));
  assert.equal(deferred.deferred, true);
  assert.ok(fs.existsSync(other) && fs.existsSync(f.oldRelease), "with no recorded or installer predecessor, nothing that might be the rollback target is deleted");
});

test("interrupted staging is cleaned up on restart without touching the running release or its rollback target", async (t) => {
  const f = fixture(t);
  const id = releaseId(2);
  assert.equal((await f.executor.execute(f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id), { sequence: 1 }))).ok, true);
  // Simulate power loss in the middle of staging the next release.
  fs.mkdirSync(path.join(f.releaseRoot, `.stage-${releaseId(3)}-abc`), { recursive: true });
  fs.writeFileSync(path.join(f.releaseRoot, `.stage-${releaseId(3)}-abc`, "partial"), "x");
  const state = f.state(); state.phase = "verifying"; state.lastAttempt = { attemptId: "attempt-00000002", releaseId: releaseId(3), phase: "verifying" };
  fs.writeFileSync(f.statePath, JSON.stringify(state));
  const restarted = f.build();
  assert.equal((await restarted.recoverInterruptedAttempt()).recovered, true);
  const left = fs.readdirSync(f.releaseRoot);
  assert.equal(left.some((n) => n.startsWith(".stage-")), false, "abandoned staging removed");
  assert.ok(left.includes(id) && left.includes(f.oldId), "running release and rollback target kept");
  assert.equal(f.activeBuild(), id);
});

// ---- doc 15.ae: recovery commit, install lock and bounded maintenance ---------------------------

const powerLoss = () => Object.assign(new Error("power loss"), { simulatedPowerLoss: true });
function crashable(t, options = {}) {
  const hook = { at: null };
  const f = fixture(t, { ...options, onPersist: (phase) => { if (hook.at === phase) { hook.at = null; throw powerLoss(); } } });
  const lockDir = path.join(path.dirname(f.statePath), "install.lock.d");
  const offer = (id, version, attempt, sequence, extra = {}) => f.envelope(id, version, attempt, f.artifactFor(id), { sequence, ...extra });
  const releases = () => fs.readdirSync(f.releaseRoot).filter((n) => /^native-v2-/.test(n)).sort();
  return { f, hook, lockDir, offer, releases };
}
function holdLock(lockDir, pid, boot = null) {
  fs.mkdirSync(lockDir, { recursive: true });
  if (pid !== null) fs.writeFileSync(path.join(lockDir, "owner"), `${pid}\n`);
  if (boot) fs.writeFileSync(path.join(lockDir, "boot"), `${boot}\n`);
}
function livingProcess(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child;
}
const A = releaseId(1); const B = releaseId(2); const C = releaseId(3);

for (const crashAt of ["health_check", "probation"]) {
  test(`power loss after the switch (${crashAt}): recovery commits the same record as a normal activation and pruning keeps C and B, never an older installer link`, async (t) => {
    const { f, hook, offer, releases } = crashable(t);
    assert.equal((await f.executor.execute(offer(B, "4.1.0", "attempt-00000001", 1))).ok, true);
    fs.symlinkSync(path.join(f.releaseRoot, A), path.join(f.releaseRoot, "previous-20260101T000000Z-1")); // an older manual-install link to A
    const next = offer(C, "4.2.0", "attempt-00000002", 2);
    hook.at = crashAt;
    await assert.rejects(f.executor.execute(next), { simulatedPowerLoss: true });
    assert.equal(f.activeBuild(), C);
    const intent = f.state().intent;
    assert.deepEqual([intent.releaseId, intent.previousReleaseId, intent.attemptId, intent.sequence], [C, B, "attempt-00000002", 2]);
    assert.match(intent.manifestDigest, /^[a-f0-9]{64}$/);
    const store = f.readStore();
    const rebooted = f.build();
    assert.deepEqual(await rebooted.recoverInterruptedAttempt(), { ok: true, recovered: true });
    const state = f.state();
    assert.equal(state.phase, "active");
    assert.deepEqual(state.activeRelease, { releaseId: C, releaseVersion: "4.2.0", manifestDigest: intent.manifestDigest });
    assert.deepEqual(state.retainedRollback, { activeReleaseId: C, rollbackReleaseId: B });
    assert.ok(state.usedAttemptIds.some((e) => e.attemptId === "attempt-00000002"), "the attempt is consumed");
    assert.equal(state.highWatermarkSequence, 2);
    assert.equal(state.intent, null);
    assert.deepEqual(releases(), [B, C].sort(), "the actual predecessor survives; A is pruned");
    const after = f.readStore(); // the recovered candidate is live, so the household may have written again
    for (const key of ["commands", "revocations"]) for (const value of store[key]) assert.ok(after[key].includes(value), `${key} keeps ${value}`);
    assert.equal(after.identity.serial, store.identity.serial);
    assert.equal((await f.build().recoverInterruptedAttempt()).recovered, false, "repeating recovery changes nothing");
    assert.equal((await rebooted.execute(next)).idempotent, true);
    // Low space: pruning under pressure must still keep the running release and B.
    const tight = f.build();
    tight.limits.minimumExpandedEstimateBytes = Number.MAX_SAFE_INTEGER / 4; tight.limits.expandedBytes = Number.MAX_SAFE_INTEGER / 2;
    const deferred = await tight.execute(offer(releaseId(4), "4.3.0", "attempt-00000003", 3));
    assert.equal(deferred.reason, "insufficient_space");
    assert.deepEqual(releases(), [B, C].sort());
  });
}

test("state left by an older updater (switched, commit never recorded) keeps its real predecessor, not the installer's older link", async (t) => {
  const { f, offer, releases } = crashable(t);
  assert.equal((await f.executor.execute(offer(B, "4.1.0", "attempt-00000001", 1))).ok, true);
  assert.equal((await f.executor.execute(offer(C, "4.2.0", "attempt-00000002", 2))).ok, true);
  fs.mkdirSync(path.join(f.releaseRoot, releaseId(9)));
  fs.symlinkSync(path.join(f.releaseRoot, releaseId(9)), path.join(f.releaseRoot, "previous-20260101T000000Z-1"));
  const legacy = f.state(); delete legacy.retainedRollback; delete legacy.intent;
  fs.writeFileSync(f.statePath, JSON.stringify(legacy));
  const tight = f.build();
  tight.limits.minimumExpandedEstimateBytes = Number.MAX_SAFE_INTEGER / 4; tight.limits.expandedBytes = Number.MAX_SAFE_INTEGER / 2;
  await tight.execute(offer(releaseId(4), "4.3.0", "attempt-00000003", 3));
  assert.deepEqual(releases(), [B, C].sort());
});

test("while a manual installer holds the lock, recovery and new offers change nothing; recovery runs once it is released", async (t) => {
  const { f, hook, lockDir, offer } = crashable(t);
  hook.at = "activating"; // crash after the intent is durable and before the link moves
  await assert.rejects(f.executor.execute(offer(B, "4.1.0", "attempt-00000001", 1)), { simulatedPowerLoss: true });
  const leftover = path.join(f.releaseRoot, `.stage-${releaseId(7)}-Ab12Cd`);
  fs.mkdirSync(leftover);
  const owner = livingProcess(t);
  holdLock(lockDir, owner.pid);
  const before = fs.readFileSync(f.statePath, "utf8");
  const calls = { ...f.calls };
  const rebooted = f.build();
  assert.deepEqual(await rebooted.recoverInterruptedAttempt(), { ok: true, recovered: false, pending: true, code: "INSTALLER_CONFLICT" });
  assert.equal((await rebooted.execute(offer(C, "4.2.0", "attempt-00000002", 2))).code, "INSTALLER_CONFLICT");
  assert.equal(fs.readFileSync(f.statePath, "utf8"), before, "state untouched");
  assert.deepEqual([f.calls.stop, f.calls.start], [calls.stop, calls.start], "no service action");
  assert.equal(fs.readlinkSync(f.currentLink), f.oldRelease);
  assert.ok(fs.existsSync(leftover) && fs.existsSync(path.join(lockDir, "owner")), "nothing deleted");
  owner.kill("SIGKILL");
  await new Promise((resolve) => owner.once("exit", resolve));
  assert.equal((await rebooted.recoverInterruptedAttempt()).recovered, true);
  assert.equal(f.state().phase, "rolled_back");
  assert.equal(fs.existsSync(lockDir), false);
});

test("a held lock does not consume a new offer, and only a provably stale lock is taken over", async (t) => {
  const { f, lockDir, offer } = crashable(t);
  const next = offer(B, "4.1.0", "attempt-00000001", 1);
  const owner = livingProcess(t);
  const boot = () => { const e = f.build(); e.bootId = () => "boot-now"; return e; };
  for (const [pid, lockBoot] of [[owner.pid, "boot-now"], [null, null]]) {
    holdLock(lockDir, pid, lockBoot);
    assert.equal((await boot().execute(next)).code, "INSTALLER_CONFLICT", "live owner, or a lock still being written");
    assert.equal(fs.existsSync(f.statePath) ? f.state().usedAttemptIds.length : 0, 0);
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
  holdLock(lockDir, owner.pid, "boot-before"); // the pid was reused after a reboot
  assert.equal((await boot().execute(next)).ok, true);
  assert.equal(f.activeBuild(), B);
});

test("an updater or manual-installer interruption during staging is cleaned under the lock, touching only exact staging names", async (t) => {
  const { f, hook, offer } = crashable(t);
  hook.at = "verifying";
  await assert.rejects(f.executor.execute(offer(B, "4.1.0", "attempt-00000001", 1)), { simulatedPowerLoss: true });
  const outside = path.join(f.root, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "1");
  const stale = `.stage-${releaseId(7)}-Ab12Cd`;
  fs.mkdirSync(path.join(f.releaseRoot, stale));
  fs.symlinkSync(outside, path.join(f.releaseRoot, `.staging-${releaseId(8)}-123`));
  for (const name of [".stage-notes", "operator-files"]) fs.mkdirSync(path.join(f.releaseRoot, name));
  await f.build().recoverInterruptedAttempt();
  const left = fs.readdirSync(f.releaseRoot);
  assert.equal(left.includes(stale), false);
  for (const kept of [`.staging-${releaseId(8)}-123`, ".stage-notes", "operator-files", A]) assert.ok(left.includes(kept), kept);
  assert.ok(fs.existsSync(path.join(outside, "keep")));
});

test("maintenance is bounded: a stop that overruns switches nothing, restarts the predecessor once and cannot loop", async (t) => {
  const clock = { now: fixedNow, monotonic: 1_000 };
  const { f, offer } = crashable(t, { clock });
  let stops = 0;
  f.executor.stopService = async () => { stops += 1; clock.monotonic += 11 * 60_000; };
  const next = offer(B, "4.1.0", "attempt-00000001", 1);
  const result = await f.executor.execute(next);
  assert.equal(result.code, "MAINTENANCE_BOUND_EXCEEDED");
  assert.equal(f.activeBuild(), A);
  assert.equal(f.state().phase, "failed");
  assert.equal((await f.executor.execute(next)).code, "MANIFEST_REPLAYED");
  assert.equal(stops, 1);
});

test("a slow stop that outlives the install window defers without switching", async (t) => {
  const clock = { now: fixedNow };
  const { f, offer } = crashable(t, { clock });
  const window = { timeZone: "UTC", startMinute: 11 * 60, endMinute: 12 * 60 + 1 };
  f.executor.stopService = async () => { clock.now = fixedNow + 5 * 60_000; };
  const next = offer(B, "4.1.0", "attempt-00000001", 1, { activation: { notBefore: "2026-10-04T10:00:00Z", jitterSeconds: 0, window } });
  const result = await f.executor.execute(next);
  assert.equal(f.activeBuild(), A);
  assert.equal(result.reason ?? f.state().staged?.reason, "awaiting_current_authorization");
  assert.equal(f.state().intent, null);
});

test("repeated crashes while stopping the app cannot stop it without limit", async (t) => {
  const { f, hook, offer } = crashable(t);
  const next = offer(B, "4.1.0", "attempt-00000001", 1);
  for (let i = 0; i < 3; i += 1) {
    hook.at = "maintenance";
    const executor = f.build();
    await executor.recoverInterruptedAttempt();
    hook.at = "maintenance";
    await assert.rejects(executor.execute(next), { simulatedPowerLoss: true });
  }
  const last = f.build();
  await last.recoverInterruptedAttempt();
  const stops = f.calls.stop;
  const result = await last.execute(next);
  assert.equal(result.code, "ACTIVATION_ADMISSIONS_EXHAUSTED", JSON.stringify(result));
  assert.equal(f.calls.stop, stops);
  assert.equal(f.activeBuild(), A);
});

test("recovery that cannot prove what runs, or has nothing to return to, asks for manual recovery and leaves the Store", async (t) => {
  for (const scenario of ["unknown-unhealthy", "predecessor-missing", "unhealthy-candidate-incompatible-store"]) {
    await t.test(scenario, async (inner) => {
      const { f, hook, offer } = crashable(inner);
      hook.at = "health_check";
      await assert.rejects(f.executor.execute(offer(B, "4.1.0", "attempt-00000001", 1)), { simulatedPowerLoss: true });
      const rebooted = f.build();
      if (scenario === "unknown-unhealthy") {
        const other = path.join(f.releaseRoot, releaseId(5)); fs.mkdirSync(other);
        fs.writeFileSync(path.join(other, "BUILD.json"), JSON.stringify({ buildId: releaseId(5), packageVersion: "9.0.0", mode: "native-v2" }));
        fs.unlinkSync(f.currentLink); fs.symlinkSync(other, f.currentLink);
        rebooted.healthCheck = async () => ({ ok: false });
      } else {
        rebooted.healthCheck = async () => ({ ok: false });
        if (scenario === "predecessor-missing") fs.rmSync(f.oldRelease, { recursive: true, force: true });
        else rebooted.rollbackStoreCheck = async () => ({ ok: false });
      }
      const store = f.readStore();
      const linked = fs.readlinkSync(f.currentLink);
      const result = await rebooted.recoverInterruptedAttempt();
      assert.deepEqual([result.ok, result.manualRecovery], [true, true]);
      assert.equal(f.state().phase, "manual_recovery");
      assert.equal(rebooted.status().manualRecovery, true);
      assert.equal(fs.readlinkSync(f.currentLink), linked, "the pointer is not moved");
      assert.deepEqual(f.readStore(), store);
      if (scenario === "unhealthy-candidate-incompatible-store") {
        assert.deepEqual(f.state().retainedRollback, { activeReleaseId: B, rollbackReleaseId: A });
        assert.equal(f.state().activeRelease.releaseId, B);
      }
    });
  }
});

test("a manual install made after the interruption is accepted only when it proves healthy", async (t) => {
  const { f, hook, offer } = crashable(t);
  hook.at = "health_check";
  await assert.rejects(f.executor.execute(offer(B, "4.1.0", "attempt-00000001", 1)), { simulatedPowerLoss: true });
  const manual = releaseId(5);
  const dir = path.join(f.releaseRoot, manual); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "BUILD.json"), JSON.stringify({ buildId: manual, packageVersion: "9.0.0", mode: "native-v2" }));
  fs.unlinkSync(f.currentLink); fs.symlinkSync(dir, f.currentLink);
  const rebooted = f.build();
  rebooted.healthCheck = async (id) => ({ ok: true, mode: "native-v2", buildId: id });
  assert.equal((await rebooted.recoverInterruptedAttempt()).recovered, true);
  assert.equal(f.state().activeRelease.releaseId, manual);
  assert.equal(f.state().lastAttempt.result, "superseded_by_manual_install");
});


// ---- doc 15.ae finding 6: Hive runtime -----------------------------------------------------------

const hiveStore = (f, hive) => { const store = f.readStore(); fs.writeFileSync(f.dataFile, `${JSON.stringify({ ...store, integrations: { hive } })}\n`, { mode: 0o600 }); };
function withHiveHealth(f, evidence) {
  const original = f.executor.healthCheck;
  f.executor.healthCheck = async (id) => ({ ...await original(id), hive: evidence(id) });
}

for (const [label, status, evidence, ok] of [
  ["connected before and reconnects", "connected", { runtimeReady: true, status: "connected", polledSinceStart: true }, true],
  ["connected before and only shows the stored status", "connected", { runtimeReady: true, status: "connected", polledSinceStart: false }, false],
  ["needed sign-in before and the adapter runs", "reauth_required", { runtimeReady: true, status: "reauth_required", polledSinceStart: false }, true],
  ["adapter does not run", "reauth_required", { runtimeReady: false, status: "degraded", polledSinceStart: false }, false],
]) {
  test(`configured Hive Hub, ${label}: ${ok ? "commits" : "rolls back"}`, async (t) => {
    const f = fixture(t, { limits: { hiveReadyAttempts: 2 } });
    hiveStore(f, { configured: true, enabled: true, status });
    withHiveHealth(f, (id) => (id === releaseId(1) ? {} : evidence));
    const warned = t.mock.method(console, "warn", () => {});
    const result = await f.executor.execute(f.envelope(releaseId(2), "4.1.0", "attempt-00000001", f.artifactFor(releaseId(2)), { sequence: 1 }));
    assert.equal(result.ok, ok, JSON.stringify(result));
    assert.equal(f.activeBuild(), ok ? releaseId(2) : releaseId(1));
    if (!ok) assert.equal(result.code, "HIVE_READINESS_FAILED");
    const causes = warned.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.startsWith("[updater] attempt failed:"));
    assert.deepEqual(causes, ok ? [] : ["[updater] attempt failed: HIVE_READINESS_FAILED"], "the journal keeps why a switched release was rolled back");
  });
}

test("a runtime that cannot be built rejects the update before the app is stopped and leaves no release behind", async (t) => {
  for (const crash of [false, true]) {
    const f = fixture(t);
    let fail = true;
    f.executor.provisionRuntime = async () => { if (fail) throw crash ? Object.assign(new Error("power loss"), { simulatedPowerLoss: true }) : Object.assign(new Error("abi"), { code: "HIVE_RUNTIME_ABI_UNSUPPORTED" }); };
    const offer = f.envelope(releaseId(2), "4.1.0", "attempt-00000001", f.artifactFor(releaseId(2)), { sequence: 1 });
    if (crash) {
      await assert.rejects(f.executor.execute(offer), { simulatedPowerLoss: true });
      assert.equal(f.state().provisioningReleaseId, releaseId(2));
      await f.build().recoverInterruptedAttempt();
    } else assert.equal((await f.executor.execute(offer)).code, "HIVE_RUNTIME_ABI_UNSUPPORTED");
    assert.equal(fs.existsSync(path.join(f.releaseRoot, releaseId(2))), false);
    assert.equal(f.calls.stop, 0);
    assert.equal(f.activeBuild(), releaseId(1));
    assert.equal(f.state().provisioningReleaseId, null);
    fail = false;
  }
});

test("Hive enrolled after a release was staged without its runtime: the release is staged again with the runtime required", async (t) => {
  const f = fixture(t);
  const id = releaseId(2);
  const required = [];
  const runtime = (executor) => {
    executor.provisionRuntime = async (releasePath, payload, options) => {
      required.push(options.required);
      if (options.required) { fs.chmodSync(releasePath, 0o755); fs.mkdirSync(path.join(releasePath, ".venv-hive")); fs.chmodSync(releasePath, 0o555); }
    };
    return executor;
  };
  const offer = f.envelope(id, "4.1.0", "attempt-00000001", f.artifactFor(id, [{ name: "requirements-hive.lock", data: Buffer.from("x\n") }]), { sequence: 1 });
  const held = await runtime(f.build({ authorizeOffline: false })).execute(offer, { authorization: "stage" });
  assert.equal(held.deferred, true, JSON.stringify(held));
  const store = f.readStore();
  fs.writeFileSync(f.dataFile, `${JSON.stringify({ ...store, integrations: { hive: { configured: true } } })}\n`);
  await runtime(f.build({ authorizeOffline: false })).execute(offer, { authorization: "stage" });
  assert.deepEqual(required, [false, true]);
});

// 15.ag finding 6: exactly when a started installation can still be called off.
async function staged(t, { overrides = {}, onPersist: persisted } = {}) {
  const clock = { now: fixedNow, monotonic: 1_000 };
  const hook = { run: null };
  const f = fixture(t, { clock, onPersist: (phase) => hook.run?.(phase) });
  const strict = f.build({ authorizeOffline: false });
  const offer = f.envelope(B, "4.1.0", "attempt-00000001", f.artifactFor(B), { sequence: 1, ...overrides });
  assert.equal((await strict.execute(offer, { authorization: clock.monotonic + 20_000 })).deferred, true);
  return { f, clock, hook, strict, offer, deliver: () => strict.execute(offer, { authorization: clock.monotonic + 20_000 }) };
}
const untouched = (f) => { assert.equal(f.activeBuild(), A); assert.equal(f.calls.stop, 0); assert.deepEqual(f.state().admissions || {}, {}); };

test("admission: a lease that runs out just before the stop costs nothing; one that runs out just after does not call it off", async (t) => {
  const before = await staged(t);
  let ticks = 0;
  before.strict.monotonicNow = () => 1_000 + ticks++; // accepted at 1000, expired by the time of the stop
  const refused = await before.strict.execute(before.offer, { authorization: 1_001 });
  assert.notEqual(refused.status?.lastAttempt?.phase, "activating");
  untouched(before.f);

  const after = await staged(t);
  after.hook.run = (phase) => { if (phase === "maintenance") after.clock.monotonic += 21_000; };
  assert.equal((await after.deliver()).ok, true);
  assert.equal(after.f.activeBuild(), B);
  assert.equal(after.f.calls.stop, 1);
});

test("signed expiry passing during the stop, and a Store backup that outlives the maintenance bound, switch nothing", async (t) => {
  const expiry = await staged(t);
  expiry.hook.run = (phase) => { if (phase === "maintenance") expiry.clock.now = Date.parse("2026-10-05T11:00:01Z"); };
  const expired = await expiry.deliver();
  assert.equal(expiry.f.activeBuild(), A, JSON.stringify(expired));
  assert.equal(expiry.f.calls.stop, 1);
  assert.equal(expiry.f.calls.start, 1, "the running app is started again");
  assert.equal(expiry.f.state().intent, null);

  const slow = await staged(t);
  let maintenance = 0; // the second "maintenance" write is the one made after the backup
  slow.hook.run = (phase) => { if (phase === "maintenance" && ++maintenance === 2) slow.clock.monotonic += 11 * 60_000; };
  const overrun = await slow.deliver();
  assert.equal(overrun.code, "MAINTENANCE_BOUND_EXCEEDED", JSON.stringify(overrun));
  assert.equal(slow.f.activeBuild(), A);
  assert.equal(slow.f.calls.start, 1);
});

test("the install window closing as the link is about to move: nothing is switched and the running app returns", async (t) => {
  const window = { timeZone: "UTC", startMinute: 11 * 60, endMinute: 12 * 60 + 1 };
  const run = await staged(t, { overrides: { activation: { notBefore: "2026-10-04T10:00:00Z", jitterSeconds: 0, window } } });
  run.hook.run = (phase) => { if (phase === "activating") run.clock.now = fixedNow + 5 * 60_000; };
  const result = await run.deliver();
  assert.equal(run.f.activeBuild(), A, JSON.stringify(result));
  assert.equal(run.f.calls.start, 1);
  assert.equal(run.f.state().intent, null);
  assert.equal(result.reason, "awaiting_current_authorization");
  assert.equal(run.f.state().highWatermarkSequence || 0, 0, "nothing was switched, so the same signed release can still install in a later window");
  assert.equal(run.f.state().admissions["attempt-00000001"], 1, "but the stop counts against the three allowed");
  run.hook.run = null;
  run.clock.now = fixedNow;
  assert.equal((await run.deliver()).ok, true);
  assert.equal(run.f.activeBuild(), B);
});

test("the same offer delivered again while it installs, or after a lost reply, never stops the app twice", async (t) => {
  const run = await staged(t);
  let release; const gate = new Promise((resolve) => { release = resolve; });
  let stops = 0;
  run.strict.stopService = async () => { stops += 1; await gate; };
  const first = run.deliver();
  while (!stops) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await run.deliver()).code, "UPDATE_ALREADY_RUNNING");
  release();
  assert.equal((await first).ok, true);
  assert.equal((await run.deliver()).idempotent, true, "a reply that never arrived is answered the same way");
  assert.equal(stops, 1);
});

test("a restarted updater holds the staged release until a fresh approval arrives", async (t) => {
  const run = await staged(t);
  const restarted = run.f.build({ authorizeOffline: false });
  await restarted.recoverInterruptedAttempt();
  assert.equal((await restarted.execute(run.offer)).deferred, true);
  assert.equal((await restarted.execute(run.offer, { authorization: run.clock.monotonic })).deferred, true, "an approval that has just run out is none");
  untouched(run.f);
});
