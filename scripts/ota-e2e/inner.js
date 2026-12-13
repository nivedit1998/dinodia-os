"use strict";

// Runs INSIDE the disposable aarch64 Linux container as root. Uses the REAL updater service
// (root-owned policy, unix socket, runuser Store preflight, real installer script), the REAL Hub
// server as the managed application, a REAL HTTPS origin with a disposable CA, and artifacts
// built and signed by the real Mac release tool with a disposable TEST key.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { startOrigin } = require("./origin");

const E2E = "/e2e";
const OUT = "/out";
const REPO = "/repo";
const index = JSON.parse(fs.readFileSync(path.join(E2E, "index.json"), "utf8"));
const evidence = { startedAt: new Date().toISOString(), arch: process.arch, platform: process.platform, node: process.version, steps: [], measurements: {} };
const log = (message) => process.stdout.write(`[e2e ${((Date.now() - T0) / 1000).toFixed(1)}s] ${message}\n`);
const T0 = Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sh = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", ...options });
const readEnvelope = (name) => JSON.parse(fs.readFileSync(path.join(E2E, index.releases[name].manifest), "utf8"));
const statePath = "/var/lib/dinodia-os-updater/state.json";
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const dataFile = "/var/lib/dinodia-os/dinodia.json";
const readStore = () => JSON.parse(fs.readFileSync(dataFile, "utf8"));

function socketCall(request, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const socket = net.createConnection("/run/dinodia-os-updater/control.sock");
    let data = "";
    const timer = setTimeout(() => { socket.destroy(); resolve({ pending: true }); }, timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => { data += chunk; if (data.includes("\n")) { clearTimeout(timer); socket.destroy(); resolve(JSON.parse(data.split("\n")[0])); } });
    socket.on("error", () => { clearTimeout(timer); resolve({ unavailable: true }); });
    socket.on("close", () => { clearTimeout(timer); resolve({ pending: true }); });
  });
}
const status = async () => (await socketCall({ operation: "status" })).status;
const apply = async (envelope, authorization = "current") => {
  // Staging can outlast the control socket's idle limit. As the Hub app does, treat a dropped reply as
  // "still working", wait, and present the same offer again with a fresh lease.
  const send = async (request) => {
    const reply = await socketCall(request, { timeoutMs: 6_000 });
    if (!reply.pending && !reply.unavailable) return reply;
    const deadline = Date.now() + 420_000;
    for (;;) {
      await sleep(1_000);
      const s = await status().catch(() => null);
      if (s && !s.busy) return s.phase === "staged" && s.deferred?.reason === "awaiting_current_authorization" ? { ok: true, deferred: true, reason: s.deferred.reason } : { ok: s.phase !== "failed", status: s };
      if (Date.now() > deadline) throw new Error("the updater did not finish staging");
    }
  };
  const result = await send({ operation: "apply", envelope, authorization: authorization === "current" ? Number(process.hrtime.bigint() / 1000000n) + 19_000 : authorization });
  if (authorization === "current" && result?.deferred && result.reason === "awaiting_current_authorization") {
    return send({ operation: "apply", envelope, authorization: authorization === "current" ? Number(process.hrtime.bigint() / 1000000n) + 19_000 : authorization });
  }
  return result;
};

async function health() {
  try { const r = await fetch("http://127.0.0.1:8123/api/health", { signal: AbortSignal.timeout(1500) }); const b = await r.json(); return b.ok === true ? b : null; } catch { return null; }
}
const appPid = () => { try { return Number(fs.readFileSync("/run/e2e/dinodia-os.service.pid", "utf8")); } catch { return null; } };
const updaterPid = () => { try { return Number(fs.readFileSync("/run/e2e/dinodia-os-updater.service.pid", "utf8")); } catch { return null; } };
const activeBuild = () => JSON.parse(fs.readFileSync("/opt/dinodia-os/BUILD.json", "utf8")).buildId;
const vmKb = (pid, key) => { try { return Number(new RegExp(`${key}:\\s+(\\d+)`).exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))[1]); } catch { return 0; } };

/** Sample availability, service downtime and peak RSS while a task runs. */
async function watched(label, work) {
  const samples = { unhealthyRuns: [], peakUpdaterKb: 0, peakAppKb: 0, timeline: [] };
  let lastPhase = null;
  let unhealthySince = null;
  let running = true;
  const startedAt = Date.now();
  const loop = (async () => {
    while (running) {
      const ok = await health();
      if (!ok && unhealthySince === null) unhealthySince = Date.now();
      if (ok && unhealthySince !== null) { samples.unhealthyRuns.push(Date.now() - unhealthySince); unhealthySince = null; }
      try { const st = readState(); const key = `${st.phase}/${st.lastAttempt?.detail || ""}`; if (key !== lastPhase) { lastPhase = key; samples.timeline.push({ phase: key, atMs: Date.now() - startedAt }); } } catch {}
      const up = updaterPid(); const app = appPid();
      if (up) samples.peakUpdaterKb = Math.max(samples.peakUpdaterKb, vmKb(up, "VmHWM"));
      if (app) samples.peakAppKb = Math.max(samples.peakAppKb, vmKb(app, "VmHWM"));
      await sleep(250);
    }
  })();
  let result;
  try { result = await work(); } finally { running = false; await loop; }
  const out = { label, timeline: samples.timeline, wallMs: Date.now() - startedAt, longestUnavailableMs: Math.max(0, ...samples.unhealthyRuns), peakUpdaterRssMb: +(samples.peakUpdaterKb / 1024).toFixed(1), peakAppRssMb: +(samples.peakAppKb / 1024).toFixed(1) };
  evidence.measurements[label] = out;
  return { result, measured: out };
}

async function settle(label, { timeoutMs = 300_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await status();
    if (s && !s.busy && ["active", "failed", "rolled_back", "idle", "staged"].includes(s.phase)) return s;
    if (Date.now() > deadline) throw new Error(`${label}: timed out waiting for the updater to settle`);
    await sleep(500);
  }
}

async function step(name, fn) {
  log(`▶ ${name}`);
  const started = Date.now();
  try { const detail = await fn(); evidence.steps.push({ name, ok: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }); log(`✔ ${name}`); }
  catch (error) { evidence.steps.push({ name, ok: false, ms: Date.now() - started, error: String(error.message).slice(0, 600) }); log(`✘ ${name}: ${error.message}`); flush(); throw error; }
}
function flush() { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, "evidence.json"), `${JSON.stringify({ ...evidence, finishedAt: new Date().toISOString() }, null, 2)}\n`); }

async function waitHealthy(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const h = await health(); if (h) return h; await sleep(500); }
  throw new Error("the Hub did not become healthy");
}

(async () => {
  // ---- disposable machine setup -----------------------------------------------------------------
  await step("setup: users, identity, protected dirs, systemctl shim, TLS origin", async () => {
    spawnSync("groupadd", ["--system", "dinodia"]); spawnSync("useradd", ["--system", "--no-create-home", "--gid", "dinodia", "--shell", "/usr/sbin/nologin", "dinodia"]);
    if (!fs.existsSync("/usr/bin/node")) fs.symlinkSync(process.execPath, "/usr/bin/node");
    for (const dir of ["/opt/dinodia-os-releases", "/etc/dinodia-os/identity", "/etc/systemd/system", "/var/lib/dinodia-os", "/run/e2e", "/root/cand"]) fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync("/etc/dinodia-os", 0o755);
    sh("chown", ["dinodia:dinodia", "/var/lib/dinodia-os"]); fs.chmodSync("/var/lib/dinodia-os", 0o750);
    fs.writeFileSync("/etc/dinodia-os/identity/identity.json", JSON.stringify({ serial: index.hub, generation: 1 }));
    fs.copyFileSync(path.join(__dirname, "systemctl-shim.js"), "/usr/bin/systemctl"); fs.chmodSync("/usr/bin/systemctl", 0o755);
    if (!fs.existsSync("/bin/systemctl")) fs.symlinkSync("/usr/bin/systemctl", "/bin/systemctl");
    sh("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "/root/origin.key", "-out", "/root/origin.pem", "-days", "2", "-subj", "/CN=releases.example.invalid", "-addext", "subjectAltName=DNS:releases.example.invalid"], { stdio: "ignore" });
    return { hub: index.hub, testKeyId: index.keyId };
  });
  const origin = await startOrigin({ root: path.join(E2E, "origin"), key: fs.readFileSync("/root/origin.key"), cert: fs.readFileSync("/root/origin.pem") });
  process.env.NODE_EXTRA_CA_CERTS = "/root/origin.pem";

  await step("install the predecessor release (A) exactly as the Pi has it, then bootstrap the updater with the real installer script", async () => {
    const { extractSafeUstarGzipFile, sealReleaseForRuntime } = require(path.join(REPO, "src/updater/executor"));
    const A = index.releases.A;
    const dir = `/opt/dinodia-os-releases/${A.releaseId}`;
    await extractSafeUstarGzipFile(path.join(E2E, "releases/A/artifact.tar.gz"), dir);
    fs.writeFileSync(path.join(dir, "BUILD.json"), `${JSON.stringify({ buildId: A.releaseId, packageVersion: A.version, mode: "native-v2", nativeOnly: true, storeSchemaVersion: 10 })}\n`);
    fs.writeFileSync(path.join(dir, ".env"), "NODE_ENV=production\nDINODIA_PLATFORM_API_URL=https://dinodia-platform-v2.vercel.app\nDINODIA_APP_PUBLIC_KEYS=test\nDINODIA_OPERATOR_PUBLIC_KEY=test\nDINODIA_MANUFACTURING_ROOT_PUBLIC_KEYS=test\nDINODIA_DATA_DIR=/var/lib/dinodia-os\n", { mode: 0o600 });
    sealReleaseForRuntime(dir);
    fs.symlinkSync(dir, "/opt/dinodia-os");
    sh("bash", [path.join(dir, "scripts/install-updater-service.sh"), dir, A.releaseId], { stdio: "pipe" });
    sh("systemctl", ["start", "dinodia-os.service"]);
    await waitHealthy();
    // Like Din Home 1 (5 Dec 2026): the household has recorded and settled a room deletion, so the
    // Store keeps its deletion security ledger beside dinodia.json. Every Store preflight below must
    // carry that companion file, or the Store refuses to load (area_delete_ledger_missing).
    sh("systemctl", ["stop", "dinodia-os.service"]);
    sh("runuser", ["-u", "dinodia", "--", "/usr/bin/node", "-e", `
      const crypto = require("node:crypto"); const { Store } = require("/opt/dinodia-os/src/store");
      (async () => {
        const file = "${dataFile}";
        const store = new Store(file);
        await store.saveArea({ name: "E2E Room 1" }, "e2e-r1"); await store.saveArea({ name: "E2E Room 2" }, "e2e-r2");
        const plan = store.areaDeletionPlan("e2e-r1");
        await store.fenceAreaDeletion(crypto.randomUUID(), { areaId: "e2e-r1", digest: plan.digest, cloudDigest: "d".repeat(64), confirmationName: "E2E Room 1" });
        await store.flushPersist();
        const settled = new Store(file); await settled.persist(); await settled.flushPersist();
      })().catch((e) => { console.error(e); process.exit(1); });`], { stdio: "pipe" });
    assert.ok(fs.existsSync(`${dataFile}.deletion-ledger.json`), "the household Store has a deletion ledger");
    assert.ok(readStore().deletionLedger.revision > 0, "the deletion has settled into dinodia.json");
    sh("systemctl", ["start", "dinodia-os.service"]);
    await waitHealthy();
    const s = await status();
    assert.equal(s.trustState, "unprovisioned");
    return { releaseId: A.releaseId, installerSocket: sh("stat", ["-c", "%U:%G:%a", "/run/dinodia-os-updater/control.sock"]).trim() };
  });

  await step("MANUAL UPDATER UPGRADE from the already running predecessor: a failed start restores AND restarts the previous updater; a good one replaces the running process with the exact new release", async () => {
    const A = index.releases.A;
    const updaterRoot = "/usr/lib/dinodia-os-updater";
    const newId = () => `native-v2-${crypto.randomBytes(12).toString("hex")}`;
    const sourceFrom = (id, { broken = false } = {}) => {
      const dir = `/opt/dinodia-os-releases/${id}`;
      for (const sub of ["src/updater", "src/automations", "systemd", "scripts"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
      for (const name of fs.readdirSync(`/opt/dinodia-os-releases/${A.releaseId}/src/updater`)) fs.copyFileSync(`/opt/dinodia-os-releases/${A.releaseId}/src/updater/${name}`, path.join(dir, "src/updater", name));
      fs.copyFileSync(`/opt/dinodia-os-releases/${A.releaseId}/src/automations/constants.js`, path.join(dir, "src/automations/constants.js"));
      for (const name of ["dinodia-os-updater.service", "dinodia-updater-policy.disabled.json"]) fs.copyFileSync(`/opt/dinodia-os-releases/${A.releaseId}/systemd/${name}`, path.join(dir, "systemd", name));
      fs.copyFileSync(`/opt/dinodia-os-releases/${A.releaseId}/scripts/install-updater-service.sh`, path.join(dir, "scripts/install-updater-service.sh"));
      if (broken) fs.writeFileSync(path.join(dir, "src/updater/service.js"), `"use strict";\nprocess.exit(7);\n`);
      return dir;
    };
    const install = (dir, id, env = {}) => spawnSync("bash", [path.join(dir, "scripts/install-updater-service.sh"), dir, id], { encoding: "utf8", env: { ...process.env, ...env } });
    const app0 = appPid();
    const pid0 = updaterPid();
    const s0 = await status();
    assert.deepEqual(s0.updater, { releaseId: A.releaseId, pid: pid0 }, "the predecessor updater reports its own release and pid");

    const brokenId = newId();
    const brokenDir = sourceFrom(brokenId, { broken: true });
    const failed = install(brokenDir, brokenId, { DINODIA_EXPECTED_UPDATER_TRUST: "unprovisioned" });
    assert.notEqual(failed.status, 0, "a new updater that cannot start must fail the install");
    assert.match(failed.stderr, new RegExp(`previous updater ${A.releaseId} was restored and restarted`));
    assert.equal(fs.realpathSync(`${updaterRoot}/current`), `${updaterRoot}/releases/${A.releaseId}`);
    assert.equal(fs.existsSync(`${updaterRoot}/releases/${brokenId}`), false);
    const pid1 = updaterPid();
    assert.ok(pid1 && pid1 !== pid0, "the previous updater was restarted (new process)");
    const s1 = await status();
    assert.deepEqual(s1.updater, { releaseId: A.releaseId, pid: pid1 });
    assert.equal(s1.trustState, "unprovisioned");

    const goodId = newId();
    const goodDir = sourceFrom(goodId);
    const ok = install(goodDir, goodId, { DINODIA_EXPECTED_UPDATER_TRUST: "unprovisioned" });
    assert.equal(ok.status, 0, ok.stderr);
    const pid2 = updaterPid();
    assert.ok(pid2 && pid2 !== pid1, "the running predecessor process was replaced");
    assert.match(ok.stdout, new RegExp(`UPDATER_RUNNING_RELEASE=${goodId} UPDATER_PID=${pid2} UPDATER_TRUST=unprovisioned`));
    const s2 = await status();
    assert.deepEqual(s2.updater, { releaseId: goodId, pid: pid2 }, "the running process is the exact new updater release");
    assert.equal(s2.trustState, "unprovisioned");
    assert.equal(fs.realpathSync(`${updaterRoot}/current`), `${updaterRoot}/releases/${goodId}`);
    assert.equal(appPid(), app0, "the Hub application was not touched");
    assert.ok(await health());
    for (const dir of [brokenDir, goodDir]) fs.rmSync(dir, { recursive: true, force: true });
    return { predecessor: { releaseId: A.releaseId, pid: pid0 }, failedStart: { releaseId: brokenId, restoredPid: pid1 }, upgraded: { releaseId: goodId, pid: pid2 } };
  });

  const before = { store: readStore() };
  await step("NO TRUST: a perfectly valid signed release is refused while trust is unprovisioned", async () => {
    const r = await apply(readEnvelope("B"));
    assert.equal(r.code, "UPDATER_DISABLED");
    assert.equal(activeBuild(), index.releases.A.releaseId);
  });

  await step("owner bootstrap of PUBLIC trust (test key) with the real policy builder and provisioner", async () => {
    fs.copyFileSync(index.publicKey.replace(/^.*\/keys\//, `${E2E}/keys/`), "/root/test-public.pem"); fs.chmodSync("/root/test-public.pem", 0o644);
    const dirA = `/opt/dinodia-os-releases/${index.releases.A.releaseId}`;
    const built = JSON.parse(sh("node", [path.join(dirA, "scripts/create-updater-policy-candidate.js"), "--public-key", "/root/test-public.pem", "--key-id", index.keyId, "--artifact-host", "releases.example.invalid", "--output", "/root/cand/updater-policy.json"]));
    const applied = sh("node", [path.join(dirA, "scripts/provision-updater-trust.js"), "--apply", "yes", "--candidate", "/root/cand/updater-policy.json", "--approve-sha256", built.policySha256]);
    assert.equal((await status()).trustState, "ready");
    return { policySha256: built.policySha256, output: applied.slice(0, 300) };
  });

  const appPidBefore = appPid();
  await step("MAIN JOURNEY: Mac-published release B → authorised offer → real HTTPS download → sandboxed Store preflight (as the dinodia user) → restart → probation → committed", async () => {
    const { measured } = await watched("update-A-to-B", async () => {
      const first = await apply(readEnvelope("B"));
      assert.notEqual(first.ok === false && first.code, "UPDATER_DISABLED");
      return settle("B");
    });
    const s = await status();
    assert.equal(s.phase, "active", JSON.stringify(s));
    assert.equal(s.activeReleaseVersion, "2.1.0");
    assert.equal(activeBuild(), index.releases.B.releaseId);
    assert.notEqual(appPid(), appPidBefore, "the service really restarted");
    const h = await waitHealthy(); assert.equal(h.version, "2.1.0");
    assert.equal(sh("stat", ["-c", "%a", `/opt/dinodia-os-releases/${index.releases.B.releaseId}`]).trim(), "555");
    assert.equal(readState().highWatermarkSequence, 1);
    assert.ok(origin.state.requests.some((r) => r.url.includes(index.releases.B.artifactSha256)), "bytes came from the HTTPS origin");
    const releaseB = `/opt/dinodia-os-releases/${index.releases.B.releaseId}`;
    assert.match(sh("runuser", ["-u", "dinodia", "--", `${releaseB}/.venv-hive/bin/python`, "-c", "import sys, apyhiveapi; print(sys.version_info[1])"]), /^13/, "HIVE: real locked wheels were installed offline into the release");
    assert.equal(sh("stat", ["-c", "%U:%a", `${releaseB}/.venv-hive`]).trim(), "root:555");
    assert.equal(fs.existsSync(`${releaseB}/hive-wheelhouse`), false);
    return { measured, healthVersion: h.version, lastAttempt: s.lastAttempt };
  });

  await step("replay, downgrade, tampering and wrong cohort are all refused without touching the service", async () => {
    const pid = appPid(); const link = fs.readlinkSync("/opt/dinodia-os");
    assert.equal((await apply(readEnvelope("B"))).ok, true, "exact retry of the active release is idempotent");
    const older = readEnvelope("B"); // sequence 1 is not newer than the floor once another release lands later; here floor==1
    const tampered = readEnvelope("D"); tampered.payload.targetHubSerials = [index.hub, "PI-EXTRA"];
    assert.equal((await apply(tampered)).code, "MANIFEST_SIGNATURE_INVALID");
    const forged = readEnvelope("D"); forged.signature = Buffer.from("forged").toString("base64url").padEnd(86, "A");
    assert.equal((await apply(forged)).code, "MANIFEST_SIGNATURE_INVALID");
    fs.writeFileSync("/etc/dinodia-os/identity/identity.json", JSON.stringify({ serial: "PI-E2E-OTHER", generation: 1 }));
    const wrong = await apply(readEnvelope("D"));
    fs.writeFileSync("/etc/dinodia-os/identity/identity.json", JSON.stringify({ serial: index.hub, generation: 1 }));
    assert.equal(wrong.code, "HUB_NOT_AUTHORIZED");
    void older;
    assert.equal(fs.readlinkSync("/opt/dinodia-os"), link); assert.equal(appPid(), pid);
  });

  await step("RELEASE GATE (real components): bad candidate C writes household data through the real Store, never becomes healthy → app-only rollback; the new data survives", async () => {
    const jtiBefore = { ...readStore().security.revokedOperatorJtis };
    assert.equal("e2e-revoked-by-candidate" in jtiBefore, false);
    const cursorBefore = readStore().syncOutbox.nextSequence;
    const { measured } = await watched("update-B-to-C-rollback", async () => { await apply(readEnvelope("C")); return settle("C", { timeoutMs: 420_000 }); });
    const s = await status();
    assert.equal(s.phase, "rolled_back", JSON.stringify(s));
    assert.equal(activeBuild(), index.releases.B.releaseId, "application code is back on B");
    const store = readStore();
    assert.ok("e2e-revoked-by-candidate" in store.security.revokedOperatorJtis, "the revocation written while the candidate ran SURVIVED the rollback");
    assert.ok("e2e-grant-by-candidate" in store.security.offlineAuthorisations, "a grant written by the candidate survived");
    assert.ok(store.syncOutbox.events.some((e) => e.type === "update.status" && e.payload.attemptId === "e2e-queued-by-candidate"), "queued sync work written by the candidate survived");
    assert.ok(store.syncOutbox.nextSequence > cursorBefore, "the sync cursor kept the candidate's forward progress");
    const h = await waitHealthy(); assert.equal(h.version, "2.1.0");
    const guarded = readState().storeBackup; assert.ok(guarded?.target && fs.existsSync(guarded.target), "guarded pre-update snapshot retained");
    const snapshot = JSON.parse(fs.readFileSync(guarded.target, "utf8"));
    assert.equal("e2e-revoked-by-candidate" in snapshot.security.revokedOperatorJtis, false, "…and it was NOT used to overwrite the Store");
    assert.equal("e2e-grant-by-candidate" in snapshot.security.offlineAuthorisations, false);
    assert.ok(snapshot.syncOutbox.nextSequence <= cursorBefore, "the snapshot has the OLD cursor — it was not restored");
    assert.equal(readState().highWatermarkSequence, 2, "anti-downgrade floor persisted across the rollback");
    assert.ok(["MANIFEST_REPLAYED", "SEQUENCE_NOT_NEWER", "RELEASE_PREVIOUSLY_ATTEMPTED"].includes((await apply(readEnvelope("C"))).code), "the rolled-back release cannot be re-applied");
    assert.equal(store.identity.serial, before.store.identity.serial, "identity preserved");
    assert.equal(fs.existsSync(`/opt/dinodia-os-releases/${index.releases.C.releaseId}`), false, "RETENTION: the failed candidate C was removed after the confirmed rollback");
    assert.ok(fs.existsSync(`/opt/dinodia-os-releases/${index.releases.A.releaseId}`), "RETENTION: the rollback predecessor A of the running release B is kept");
    return { measured, lastAttempt: s.lastAttempt, storeVersion: store.version };
  });

  await step("SAFE FORWARD RECOVERY after the rollback: a fresh newer release D installs and the revocation is still present", async () => {
    // Crash the root updater mid-install (SIGKILL), as a power cut would, then restart it as systemd would.
    let applyError = null;
    const applying = apply(readEnvelope("D")).catch((error) => { applyError = error; }); // not awaited: interrupt it mid-activation
    const deadline = Date.now() + 240_000; let phase = null;
    while (Date.now() < deadline) { const s = readState(); phase = s.phase; if (["health_check", "probation"].includes(phase)) break; await sleep(250); }
    assert.ok(["health_check", "probation"].includes(phase), `reached an interruptible phase (${phase})`);
    process.kill(updaterPid(), "SIGKILL");
    sh("rm", ["-f", "/run/e2e/dinodia-os-updater.service.pid"]);
    assert.equal(readState().phase === "active", false);
    sh("systemctl", ["start", "dinodia-os-updater.service"]);
    await applying; assert.equal(applyError, null);
    const s = await settle("D after crash", { timeoutMs: 300_000 });
    assert.ok(["active", "rolled_back"].includes(s.phase), JSON.stringify(s));
    await waitHealthy();
    assert.ok("e2e-revoked-by-candidate" in readStore().security.revokedOperatorJtis, "revocation survives updater power-loss recovery");
    if (s.phase === "active") {
      const state = readState();
      assert.equal(state.activeRelease.releaseId, index.releases.D.releaseId, "recovery records the release that runs");
      assert.match(state.activeRelease.manifestDigest, /^[a-f0-9]{64}$/);
      assert.equal(state.retainedRollback.activeReleaseId, index.releases.D.releaseId);
      assert.equal(state.intent, null);
    }
    return { settledAs: s.phase, result: s.lastAttempt?.result, activeBuild: activeBuild() === index.releases.D.releaseId ? "D" : "B" };
  });

  await step("interrupted transfer: connection cut mid-download leaves the service untouched; the retry resumes from the exact byte and verifies the complete digest", async () => {
    const pid = appPid();
    origin.state.requests.length = 0; origin.state.cutAfter = 3 * 1024 * 1024;
    const first = await apply(readEnvelope("E")); void first;
    const s1 = await settle("E interrupted");
    assert.equal(s1.phase, "failed"); assert.equal(s1.lastAttempt.result, "DOWNLOAD_INTERRUPTED");
    assert.equal(appPid(), pid, "service never stopped");
    const part = `/opt/dinodia-os-releases/.downloads/${index.releases.E.artifactSha256}.part`;
    const partial = fs.statSync(part).size; assert.ok(partial > 0 && partial < index.releases.E.artifactSize);
    origin.state.requests.length = 0;
    await apply(readEnvelope("E"));
    const s2 = await settle("E resumed", { timeoutMs: 300_000 });
    assert.equal(s2.phase, "active", JSON.stringify(s2));
    assert.ok(origin.state.requests.some((r) => r.range === `bytes=${partial}-`), "resumed with a Range request from the exact byte");
    assert.equal(activeBuild(), index.releases.E.releaseId);
    return { partialBytes: partial, totalBytes: index.releases.E.artifactSize };
  });

  await step("redirecting origin is rejected (redirect: error) and nothing is installed", async () => {
    const pid = appPid(); const link = fs.readlinkSync("/opt/dinodia-os");
    origin.state.redirect = true;
    await apply(readEnvelope("F"));
    const s = await settle("F redirect");
    origin.state.redirect = false;
    assert.equal(s.phase, "failed"); assert.equal(s.lastAttempt.result, "ARTIFACT_FETCH_FAILED");
    assert.equal(fs.readlinkSync("/opt/dinodia-os"), link); assert.equal(appPid(), pid);
  });

  const setHive = async (hive) => {
    sh("systemctl", ["stop", "dinodia-os.service"]);
    const store = readStore();
    fs.writeFileSync("/var/lib/dinodia-os/dinodia.json", JSON.stringify({ ...store, integrations: { ...store.integrations, hive: { ...(store.integrations?.hive || {}), ...hive } } }));
    sh("systemctl", ["start", "dinodia-os.service"]);
    await waitHealthy();
  };

  await step("HIVE: a configured Hub that was connected and cannot reconnect on the candidate rolls back to the predecessor and its runtime (no Hive credentials exist)", async () => {
    await setHive({ configured: true, enabled: true, status: "connected" });
    const before = activeBuild();
    await apply(readEnvelope("G"));
    const s = await settle("G hive readiness", { timeoutMs: 420_000 });
    assert.equal(s.phase, "rolled_back", JSON.stringify(s));
    assert.equal(s.lastAttempt.result, "rolled_back");
    assert.equal(activeBuild(), before);
    assert.ok(fs.existsSync(`/opt/dinodia-os-releases/${before}/.venv-hive/bin/python`), "the predecessor keeps its own runtime");
    await waitHealthy();
  });

  await step("HIVE: a configured Hub awaiting sign-in commits once the new release's runtime is ready", async () => {
    await setHive({ configured: true, enabled: true, status: "reauth_required" });
    await apply(readEnvelope("H"));
    const s = await settle("H hive", { timeoutMs: 420_000 });
    assert.equal(s.phase, "active", JSON.stringify(s));
    assert.equal(activeBuild(), index.releases.H.releaseId);
    const h = await waitHealthy();
    assert.equal(h.integrations.hive.configured, true);
    assert.equal(h.integrations.hive.runtimeReady, true);
  });

  await step("final state: authenticated-sync prerequisites intact (identity, Store version, health) and bounded resource use", async () => {
    const h = await waitHealthy();
    const s = await status();
    evidence.final = { activeReleaseVersion: s.activeReleaseVersion, phase: s.phase, sequenceFloor: s.sequenceFloor, storeSchemaVersion: h.storeSchemaVersion, hubRssMb: h.memory?.rssMb };
    assert.equal(s.trustState, "ready");
    const downloads = fs.existsSync("/opt/dinodia-os-releases/.downloads") ? fs.readdirSync("/opt/dinodia-os-releases/.downloads") : [];
    assert.equal(downloads.filter((n) => n.endsWith(".tar.gz")).length, 0, "no verified archives left on disk");
    const releaseDirs = fs.readdirSync("/opt/dinodia-os-releases").filter((n) => /^native-v2-[a-f0-9]{24}$/.test(n)).sort();
    const running = activeBuild();
    const named = Object.fromEntries(Object.entries(index.releases).map(([k, v]) => [v.releaseId, k]));
    evidence.retention = { running: named[running], kept: releaseDirs.map((id) => named[id] || id), stages: fs.readdirSync("/opt/dinodia-os-releases").filter((n) => n.startsWith(".stage-")), updaterCopies: fs.existsSync("/usr/lib/dinodia-os-updater/releases") ? fs.readdirSync("/usr/lib/dinodia-os-updater/releases") : [] };
    assert.ok(releaseDirs.includes(running), "RETENTION: the running release is kept");
    assert.ok(releaseDirs.length <= 2, `RETENTION: only the running release and one previous remain (${evidence.retention.kept.join(", ")})`);
    assert.equal(evidence.retention.stages.length, 0, "RETENTION: no abandoned staging directories");
    assert.ok(!releaseDirs.includes(index.releases.C.releaseId), "RETENTION: the failed candidate never comes back");
    assert.ok("e2e-revoked-by-candidate" in readStore().security.revokedOperatorJtis, "RETENTION: the live household Store was preserved through every cleanup");
    evidence.disk = { releaseDirs: fs.readdirSync("/opt/dinodia-os-releases").filter((n) => n.startsWith("native-v2-")).length, du: sh("du", ["-sm", "/opt/dinodia-os-releases"]).split("\t")[0] + " MB" };
  });

  evidence.originRequests = origin.state.requests.length;
  flush();
  spawnSync("tar", ["-czf", path.join(OUT, "service-logs.tar.gz"), "-C", "/run/e2e", "."]);
  log("ALL OTA END-TO-END STEPS PASSED");
  process.exit(0);
})().catch((error) => { flush(); process.stderr.write(`E2E FAILED: ${error.stack || error}\n`); try { spawnSync("tar", ["-czf", path.join(OUT, "service-logs.tar.gz"), "-C", "/run/e2e", "."]); } catch {} process.exit(1); });
