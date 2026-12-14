"use strict";
// Runs INSIDE a throwaway systemd container named din-home-001. Real 2.0.9 updater and app under real
// systemd, provisioned disposable trust, the unedited owner script, and the exact 2.0.12 artifact.
//   usage: node owner-rehearsal.js <mode> <209|2011>
// Modes: wrapper (owner script, then apply); compat / compat-hive (the older 2.0.9 updater applies);
// new-hive-ok / new-hive-loss / abi / abi-hive (the new updater, after the owner script).
// The container has no network. Household data, Hive and the release signer are all synthetic.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync, spawn } = require("node:child_process");

const [mode, from] = process.argv.slice(2);
const VAULT_KEY = "integration:hive:account:v1";
const index = mode ? JSON.parse(fs.readFileSync("/srv/work/index.json", "utf8")) : { releases: {} };
const R = index.releases;
const UPDATER = "/usr/lib/dinodia-os-updater";
const PACKET = "/home/dinodia/dinodia-updater-212";
const STORE = "/var/lib/dinodia-os/dinodia.json";
const releaseDir = (id) => `/opt/dinodia-os-releases/${id}`;
const sh = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", ...options });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ok = (message) => console.log(`✔ ${message}`);
const mainPid = (unit) => Number(sh("systemctl", ["show", "-p", "MainPID", "--value", unit]).trim());
const digest = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const activeBuild = () => path.basename(fs.realpathSync("/opt/dinodia-os"));
const updaterBuild = () => path.basename(fs.realpathSync(`${UPDATER}/current`));
const lockHeld = () => fs.lstatSync("/var/lib/dinodia-os-updater/install.lock.d", { throwIfNoEntry: false }) !== undefined;

function socket(request) {
  return new Promise((resolve) => {
    const s = net.createConnection("/run/dinodia-os-updater/control.sock");
    let data = "";
    const timer = setTimeout(() => { s.destroy(); resolve({ pending: true }); }, 6_000);
    s.on("connect", () => s.write(`${JSON.stringify(request)}\n`));
    s.on("data", (chunk) => { data += chunk; if (data.includes("\n")) { clearTimeout(timer); s.destroy(); resolve(JSON.parse(data.split("\n")[0])); } });
    s.on("error", () => { clearTimeout(timer); resolve({ pending: true }); });
    s.on("close", () => { clearTimeout(timer); resolve({ pending: true }); });
  });
}
const status = async () => (await socket({ operation: "status" })).status;
async function health() {
  try { const r = await fetch("http://127.0.0.1:8123/api/health", { signal: AbortSignal.timeout(1500) }); return await r.json(); } catch { return null; }
}
async function healthy() {
  for (let i = 0; i < 120; i += 1) { const h = await health(); if (h?.ok === true) return h; await sleep(500); }
  throw new Error(`the Hub did not become healthy: ${JSON.stringify(await health())}\n${sh("journalctl", ["-u", "dinodia-os.service", "-n", "30", "--no-pager"])}`);
}
// What is running right now: the selected release, what health says, and which runtime the Hive worker uses.
const trace = [];
function hiveWorkers() {
  return fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).map((pid) => {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; }
  }).filter((argv) => argv[0]?.includes(".venv-hive") && argv[1]?.endsWith("hive_worker.py")).map((argv) => argv[0]);
}
const short = (id) => Object.keys(R).find((name) => R[name].releaseId === id) || id;
async function observe() {
  const h = await health();
  const worker = hiveWorkers()[0];
  const seen = `selected=${short(activeBuild())} health=${h ? `${h.ok ? "ok" : "not-ok"}:${short(h.buildId)}` : "down"}${worker ? ` worker=${short(worker.split("/.venv-hive")[0].split("/").at(-1))} runtimeReady=${h?.integrations?.hive?.runtimeReady}` : ""}`;
  if (trace.at(-1) !== seen) trace.push(seen);
}
const ran = (name) => trace.some((line) => line.includes(`health=ok:${name}`) || line.includes(`health=not-ok:${name}`));
const printTrace = () => console.log(trace.map((line) => `  . ${line}`).join("\n"));
/** Deliver a signed offer as the app does: the first delivery stages, a fresh lease then activates. */
async function offer(name) {
  const envelope = JSON.parse(fs.readFileSync(`/srv/work/manifest-${name}.json`, "utf8"));
  const deadline = Date.now() + 600_000;
  let delivered = 0;
  while (Date.now() < deadline) {
    const s = await status();
    await observe();
    if (s && !s.busy) {
      if (s.phase === "active" && activeBuild() === R[name].releaseId) return s;
      if (["failed", "rolled_back", "manual_recovery"].includes(s.phase) && delivered) return s;
      if (delivered >= 4) return s;
      await socket({ operation: "apply", envelope, authorization: Number(process.hrtime.bigint() / 1000000n) + 19_000 });
      delivered += 1;
    }
    await sleep(1_000);
  }
  throw new Error("the updater did not settle");
}
const owner = (env = {}) => spawnSync("bash", [`${PACKET}/OWNER_UPDATER_INSTALL.sh`], { encoding: "utf8", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", DINODIA_EXPECTED_TRUST_KEY_SHA256: index.trustSha, ...env } });
const ownerAsync = () => new Promise((resolve) => {
  const child = spawn("bash", [`${PACKET}/OWNER_UPDATER_INSTALL.sh`], { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", DINODIA_EXPECTED_TRUST_KEY_SHA256: index.trustSha } });
  let output = ""; child.stdout.on("data", (c) => { output += c; }); child.stderr.on("data", (c) => { output += c; });
  child.on("close", (code) => resolve({ code, output }));
});

async function setup() {
  for (const group of ["dinodia", "docker"]) spawnSync("groupadd", ["--system", "-f", group]);
  spawnSync("useradd", ["--system", "--no-create-home", "--gid", "dinodia", "--shell", "/usr/sbin/nologin", "dinodia"]);
  for (const dir of ["/opt/dinodia-os-releases", "/etc/dinodia-os/identity", "/etc/rehearsal", "/var/lib/dinodia-os", PACKET]) fs.mkdirSync(dir, { recursive: true });
  sh("chown", ["dinodia:dinodia", "/var/lib/dinodia-os"]); fs.chmodSync("/var/lib/dinodia-os", 0o750);
  fs.writeFileSync("/etc/dinodia-os/identity/identity.json", JSON.stringify({ serial: index.hub, generation: 1 }));
  for (const name of fs.readdirSync("/srv/packet")) fs.copyFileSync(`/srv/packet/${name}`, `${PACKET}/${name}`);
  sh("sh", ["-c", `cd ${PACKET} && sha256sum -c SHA256SUMS`]);

  // Disposable HTTPS origin and the provisioned (synthetic) trust, before any updater exists.
  sh("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "/etc/rehearsal/origin.key", "-out", "/etc/rehearsal/origin.pem", "-days", "2", "-subj", "/CN=releases.example.invalid", "-addext", "subjectAltName=DNS:releases.example.invalid"], { stdio: "ignore" });
  sh("systemd-run", ["--unit=rehearsal-origin", "/usr/bin/node", "-e", 'const fs=require("node:fs");require("/repo/scripts/ota-e2e/origin.js").startOrigin({root:"/srv/work/origin",key:fs.readFileSync("/etc/rehearsal/origin.key"),cert:fs.readFileSync("/etc/rehearsal/origin.pem")})']);
  fs.writeFileSync("/etc/dinodia-os/updater-policy.json", JSON.stringify({ enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: 10,
    signingKeyId: index.keyId, releaseSigningPublicKey: index.publicPem, allowedArtifactHosts: ["releases.example.invalid"], minimumFreeBytes: 64 * 1024 * 1024, downloadTimeoutMs: 120_000 }), { mode: 0o600 });

  // Predecessor 2.0.9: the real build, installed the way the Pi has it, with its own updater installer.
  const dir = releaseDir(R["209"].releaseId);
  fs.mkdirSync(dir);
  sh("tar", ["--no-same-owner", "-xzf", "/srv/work/209.tar.gz", "-C", dir]);
  fs.writeFileSync(path.join(dir, "BUILD.json"), `${JSON.stringify({ buildId: R["209"].releaseId, packageVersion: "2.0.9", mode: "native-v2", nativeOnly: true, storeSchemaVersion: 10 })}\n`);
  fs.writeFileSync(path.join(dir, ".env"), `NODE_ENV=production\nDINODIA_PLATFORM_API_URL=https://dinodia-platform-v2.vercel.app\nDINODIA_APP_PUBLIC_KEYS=test\nDINODIA_OPERATOR_PUBLIC_KEY=test\nDINODIA_MANUFACTURING_ROOT_PUBLIC_KEYS=test\nDINODIA_DATA_DIR=/var/lib/dinodia-os\nDINODIA_BUILD_ID=${R["209"].releaseId}\n`, { mode: 0o600 });
  require("/repo/src/updater/executor").sealReleaseForRuntime(dir);
  // The fixture must look like the Pi: no archive-tool metadata, and host-managed files equal to the candidate's.
  const stray = fs.readdirSync(dir, { recursive: true }).filter((name) => path.basename(String(name)).startsWith("._"));
  assert.equal(stray.length, 0, `the predecessor fixture holds macOS metadata files (repack it on Linux): ${stray.slice(0, 3).join(", ")}`);
  fs.symlinkSync(dir, "/opt/dinodia-os");

  const render = (name) => fs.readFileSync(path.join(dir, "systemd", name), "utf8").replaceAll("@INSTALL_USER@", "dinodia").replaceAll("@INSTALL_DIR@", "/opt/dinodia-os").replaceAll("@NODE_BIN@", "/usr/bin/node")
    .replaceAll("@DATA_DIR@", "/var/lib/dinodia-os").replaceAll("@IDENTITY_DIR@", "/etc/dinodia-os/identity").replaceAll("@IDENTITY_SOCKET@", "/run/dinodia-identity.sock").replaceAll("@INSTALL_GID@", sh("id", ["-g", "dinodia"]).trim());
  for (const name of ["dinodia-os.service", "dinodia-identityd.service"]) fs.writeFileSync(`/etc/systemd/system/${name}`, render(name));
  fs.writeFileSync("/etc/rehearsal/app.env", "NODE_ENV=development\nDINODIA_NATIVE_API_PORT=8123\nDINODIA_NATIVE_API_HOST=127.0.0.1\n");
  fs.mkdirSync("/etc/systemd/system/dinodia-os.service.d", { recursive: true });
  fs.writeFileSync("/etc/systemd/system/dinodia-os.service.d/10-rehearsal.conf", "[Service]\nEnvironmentFile=/etc/rehearsal/app.env\n");
  fs.mkdirSync("/etc/systemd/system/dinodia-os-updater.service.d", { recursive: true });
  // Test-only: the disposable CA, and a switch that makes ONLY the new updater fail to start.
  fs.writeFileSync("/etc/systemd/system/dinodia-os-updater.service.d/10-rehearsal.conf", `[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/rehearsal/origin.pem\nExecStartPre=/bin/sh -c '! { test -e /etc/rehearsal/fail-new && readlink -f ${UPDATER}/current | grep -q ${R["212"].releaseId}; }'\n`);
  sh("bash", [path.join(dir, "scripts/install-updater-service.sh"), dir, R["209"].releaseId], { stdio: "pipe" });
  sh("systemctl", ["daemon-reload"]);
  sh("systemctl", ["enable", "--now", "dinodia-os.service"]);
  await healthy();
  assert.equal((await status()).trustState, "ready");
  assert.equal(updaterBuild(), R["209"].releaseId);

  // Household data written through the real Store, which must survive everything below.
  sh("systemctl", ["stop", "dinodia-os.service"]);
  sh("runuser", ["-u", "dinodia", "--", "/usr/bin/node", "-e", `const { Store } = require("/opt/dinodia-os/src/store");(async () => { const s = new Store("${STORE}"); s.state.security.revokedOperatorJtis["rehearsal-revocation"] = Date.now(); await s.persist(); await s.flushPersist(); })();`]);
  sh("systemctl", ["start", "dinodia-os.service"]);
  await healthy();
  const candidateDigest = JSON.parse(fs.readFileSync("/srv/packet/release-record.json", "utf8")).hostScopeDigest;
  assert.equal(require("/repo/src/updater/service").hostScopeDigest(dir), candidateDigest, "the predecessor fixture differs from the candidate in host-managed files");
  console.log(`  environment: ${os.arch()} ${fs.readFileSync("/etc/os-release", "utf8").match(/PRETTY_NAME="([^"]+)"/)[1]}, node ${process.version}, ${sh("systemctl", ["--version"]).split("\n")[0]}, ${sh("python3", ["--version"]).trim()}, network interfaces: ${Object.keys(os.networkInterfaces()).join(",")}`);
  ok("real 2.0.9 app and updater running under systemd with provisioned disposable trust");

  if (from === "2011") {
    const s = await offer("2011");
    assert.equal(activeBuild(), R["2011"].releaseId, JSON.stringify(s));
    await healthy();
    ok("the 2.0.9 updater applied the real 2.0.11 build: the second supported starting point");
  }
}

// Store sections the running app maintains for itself; everything else is household data.
const APP_BOOKKEEPING = ["automationRuntime", "heatingDemandController", "updatedAt"];
const revoked = () => JSON.parse(fs.readFileSync(STORE, "utf8")).security.revokedOperatorJtis["rehearsal-revocation"] !== undefined;

async function wrapper() {
  const before = { app: activeBuild(), pid: mainPid("dinodia-os.service"), updaterPid: mainPid("dinodia-os-updater.service") };
  const unchanged = (label) => {
    assert.equal(updaterBuild(), R["209"].releaseId, label);
    assert.equal(mainPid("dinodia-os.service"), before.pid, label);
    assert.equal(mainPid("dinodia-os-updater.service"), before.updaterPid, label);
    assert.deepEqual(fs.readdirSync("/var/lib/dinodia-os-updater/scratch"), [], label);
    assert.equal(lockHeld(), false, label);
    assert.equal(fs.existsSync(`${UPDATER}/releases/${R["212"].releaseId}`), false, label);
  };
  const refused = (result, pattern, label) => { assert.notEqual(result.status, 0, label); assert.match(result.stderr, pattern, `${label}: ${result.stdout}${result.stderr}`); };
  fs.mkdirSync("/var/lib/dinodia-os-updater/scratch", { recursive: true, mode: 0o700 });
  fs.chmodSync("/var/lib/dinodia-os-updater/scratch", 0o700);
  const relink = (link, target) => { fs.symlinkSync(target, `${link}.next`); fs.renameSync(`${link}.next`, link); };

  const unsupported = releaseDir(`native-v2-${"0".repeat(24)}`);
  fs.mkdirSync(unsupported); relink("/opt/dinodia-os", unsupported);
  refused(owner(), /not 2\.0\.9 or 2\.0\.11/, "unsupported app"); relink("/opt/dinodia-os", releaseDir(before.app)); fs.rmdirSync(unsupported); unchanged("unsupported app");
  const otherUpdater = `${UPDATER}/releases/native-v2-${"1".repeat(24)}`;
  fs.mkdirSync(otherUpdater); relink(`${UPDATER}/current`, otherUpdater);
  refused(owner(), /the updater is native-v2-1{24}/, "unsupported updater"); relink(`${UPDATER}/current`, `${UPDATER}/releases/${R["209"].releaseId}`); fs.rmdirSync(otherUpdater); unchanged("unsupported updater");
  refused(owner({ DINODIA_EXPECTED_TRUST_KEY_SHA256: "" }), /trusts a different release key/, "the script's real pinned key against disposable trust"); unchanged("wrong trust");
  const policy = fs.readFileSync("/etc/dinodia-os/updater-policy.json", "utf8");
  fs.writeFileSync("/etc/dinodia-os/updater-policy.json", JSON.stringify({ ...JSON.parse(policy), enabled: false }));
  refused(owner(), /not provisioned/, "unprovisioned trust"); fs.writeFileSync("/etc/dinodia-os/updater-policy.json", policy); unchanged("unprovisioned");
  fs.appendFileSync(`${PACKET}/artifact.tar.gz`, "x");
  refused(owner(), /checksum does not match/, "tampered artifact"); fs.copyFileSync("/srv/packet/artifact.tar.gz", `${PACKET}/artifact.tar.gz`); unchanged("checksum");
  const stray = path.join(releaseDir(before.app), "docker", "._Dockerfile");
  fs.chmodSync(path.dirname(stray), 0o755); fs.writeFileSync(stray, "metadata");
  refused(owner(), /differs from this release in host-managed files/, "stray file in a host-managed folder");
  fs.unlinkSync(stray); fs.chmodSync(path.dirname(stray), 0o555); unchanged("host scope");
  ok("refused without changes: unsupported app, unsupported updater, a different or unprovisioned trust key, wrong checksum, altered host files");

  const holder = spawn("sleep", ["120"], { stdio: "ignore" });
  fs.mkdirSync("/var/lib/dinodia-os-updater/install.lock.d"); fs.writeFileSync("/var/lib/dinodia-os-updater/install.lock.d/owner", `${holder.pid}\n`);
  refused(owner(), /holds the update lock/, "a live installer holds the lock");
  assert.equal(fs.readFileSync("/var/lib/dinodia-os-updater/install.lock.d/owner", "utf8"), `${holder.pid}\n`, "another installer's lock is left alone");
  holder.kill("SIGKILL"); fs.rmSync("/var/lib/dinodia-os-updater/install.lock.d", { recursive: true }); unchanged("lock held");
  ok("refused while another installer holds the lock, and left that lock alone");

  fs.writeFileSync("/etc/rehearsal/fail-new", "1");
  const failed = owner();
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.match(failed.stderr, new RegExp(`previous updater ${R["209"].releaseId} was restored and restarted`), failed.stderr);
  fs.unlinkSync("/etc/rehearsal/fail-new");
  sh("systemctl", ["reset-failed", "dinodia-os-updater.service"]);
  before.updaterPid = mainPid("dinodia-os-updater.service");
  assert.equal((await status()).trustState, "ready");
  unchanged("failed start");
  ok("a new updater that cannot start: the 2.0.9 updater is restored and running, the app never restarted");

  const storeBefore = JSON.parse(fs.readFileSync(STORE, "utf8"));
  const kept = { policy: digest("/etc/dinodia-os/updater-policy.json"), identity: digest("/etc/dinodia-os/identity/identity.json"), env: digest("/opt/dinodia-os/.env"), releases: fs.readdirSync("/opt/dinodia-os-releases").sort() };
  const both = await Promise.all([ownerAsync(), ownerAsync()]);
  const winners = both.filter((r) => r.code === 0);
  assert.equal(winners.length, 1, both.map((r) => `${r.code}: ${r.output}`).join("\n---\n"));
  assert.match(winners[0].output, new RegExp(`HUB_212_UPDATER_OK ${R["212"].releaseId}`));
  assert.match(both.find((r) => r.code !== 0).output, /nothing changed/);
  console.log(winners[0].output.trim().split("\n").map((line) => `  | ${line}`).join("\n"));
  assert.equal(updaterBuild(), R["212"].releaseId);
  assert.equal(activeBuild(), before.app);
  assert.equal(mainPid("dinodia-os.service"), before.pid, "the app did not restart");
  assert.notEqual(mainPid("dinodia-os-updater.service"), before.updaterPid);
  assert.deepEqual({ policy: digest("/etc/dinodia-os/updater-policy.json"), identity: digest("/etc/dinodia-os/identity/identity.json"), env: digest("/opt/dinodia-os/.env"), releases: fs.readdirSync("/opt/dinodia-os-releases").sort() }, kept);
  // The app keeps running and writing its own Store (it queues an event when the updater's identity
  // changes), so the file as a whole may differ. Name every section that did, and require the household ones unchanged.
  const storeAfter = JSON.parse(fs.readFileSync(STORE, "utf8"));
  const { isDeepStrictEqual } = require("node:util");
  const changed = [...new Set([...Object.keys(storeBefore), ...Object.keys(storeAfter)])].filter((key) => !isDeepStrictEqual(storeBefore[key], storeAfter[key])).sort();
  console.log(`  Store sections that changed while the updater was replaced: ${JSON.stringify(changed)}`);
  assert.deepEqual(changed.filter((key) => !APP_BOOKKEEPING.includes(key)), [], "a household section of the Store changed");
  assert.ok(revoked(), "the household revocation survived");
  assert.deepEqual(fs.readdirSync("/var/lib/dinodia-os-updater/scratch"), []);
  assert.equal(lockHeld(), false);
  assert.equal((await status()).updater.releaseId, R["212"].releaseId);
  ok("two runs at once: exactly one installed the new updater; app process, Store, identity, settings and trust unchanged");
  refused(owner(), /the updater is native-v2/, "a second run");
  ok("running it again changes nothing");

  const s = await offer("212");
  assert.equal(activeBuild(), R["212"].releaseId, JSON.stringify(s));
  assert.equal((await healthy()).buildId, R["212"].releaseId);
  assert.ok(revoked(), "the household revocation survived");
  assert.ok(fs.existsSync(releaseDir(before.app)), "the rollback target is kept");
  ok("the new updater then applied the exact 2.0.12 artifact; the predecessor is kept and the Store data survived");
}

// A Hive worker that answers every request, standing in for a connected account. The real candidate worker
// cannot reach the Hive cloud from this isolated container, so a connected Hub loses readiness on it.
const SYNTHETIC_WORKER = `import json, sys
for line in sys.stdin:
    message = json.loads(line)
    print(json.dumps({"protocolVersion": 1, "id": message["id"], "ok": True, "payload": {}}), flush=True)
`;

/** Configure Hive on the predecessor: its own runtime, as the application installer builds it, and synthetic state. */
async function configureHive({ connected }) {
  const predecessor = releaseDir(activeBuild());
  fs.mkdirSync("/root/wheels/named", { recursive: true });
  sh("tar", ["-xzf", "/srv/work/212.tar.gz", "-C", "/root/wheels", "--wildcards", "*hive-wheelhouse*", "*requirements-hive.lock"]);
  // The artifact stores wheels under short names; restore the real ones, as the new updater does.
  for (const wheel of require("/repo/src/updater/hiveRuntime").readWheelhouse("/root/wheels", "cp313-aarch64").wheels) fs.copyFileSync(wheel.source, `/root/wheels/named/${wheel.name}`);
  sh("systemctl", ["stop", "dinodia-os.service"]);
  fs.chmodSync(predecessor, 0o755);
  sh("python3", ["-m", "venv", `${predecessor}/.venv-hive`]);
  sh(`${predecessor}/.venv-hive/bin/python`, ["-m", "pip", "install", "--no-index", "--find-links", "/root/wheels/named", "--only-binary=:all:", "--require-hashes", "-r", "/root/wheels/requirements-hive.lock"], { stdio: "pipe" });
  sh("chmod", ["-R", "a+rX", `${predecessor}/.venv-hive`]);
  fs.chmodSync(predecessor, 0o555);
  if (connected) {
    const worker = `${predecessor}/src/integrations/hive/python/hive_worker.py`;
    fs.chmodSync(worker, 0o644); fs.writeFileSync(worker, SYNTHETIC_WORKER); fs.chmodSync(worker, 0o444);
  }
  sh("runuser", ["-u", "dinodia", "--", "/usr/bin/node", "-e", `const { Store } = require("/opt/dinodia-os/src/store");const { SecretVault } = require("/opt/dinodia-os/src/secretVault");(async () => {
    await new SecretVault({ dataDir: "/var/lib/dinodia-os" }).set("${VAULT_KEY}", JSON.stringify({ schemaVersion: 1, username: "synthetic@example.invalid", password: "synthetic", tokens: {}, deviceData: [] }));
    const s = new Store("${STORE}");
    s.state.integrations = { ...s.state.integrations, hive: { ...s.state.integrations?.hive, configured: true, enabled: true, status: "${connected ? "connected" : "degraded"}" } };
    await s.persist(); await s.flushPersist();
  })();`]);
  sh("systemctl", ["start", "dinodia-os.service"]);
  await healthy();
  for (let i = 0; i < 60; i += 1) { await observe(); if (hiveWorkers().length) break; await sleep(500); }
  assert.equal(hiveWorkers()[0], `${predecessor}/.venv-hive/bin/python`, "the predecessor's worker runs from its own environment");
  if (connected) assert.equal(JSON.parse(fs.readFileSync(STORE, "utf8")).integrations.hive.status, "connected");
}

/** After the older updater or a failed candidate: the predecessor serves again, with its own runtime. */
async function predecessorRestored(predecessor) {
  assert.equal(activeBuild(), predecessor);
  assert.equal((await healthy()).buildId, predecessor);
  for (let i = 0; i < 60 && !hiveWorkers().length; i += 1) await sleep(500);
  assert.equal(hiveWorkers()[0], `${releaseDir(predecessor)}/.venv-hive/bin/python`, "the predecessor runs its own environment again");
}

async function compat() {
  const hive = mode === "compat-hive";
  const predecessor = R[from].releaseId;
  if (hive) await configureHive({ connected: true });
  const pid = mainPid("dinodia-os.service");
  const s = await offer("212");
  console.log(`  updater after the offer: ${JSON.stringify({ phase: s.phase, result: s.lastAttempt?.result, manualRecovery: s.manualRecovery })}`);
  assert.equal(updaterBuild(), R["209"].releaseId, "the older updater is the one under test");
  if (hive) {
    await predecessorRestored(predecessor);
    printTrace();
    assert.equal(s.phase, "rolled_back", JSON.stringify(s));
    assert.notEqual(mainPid("dinodia-os.service"), pid, "the app was interrupted");
    assert.ok(ran("212"), "the candidate really was started before the rollback");
    ok("older updater + configured Hive: it does not refuse up front; it switches to 2.0.12, finds it unhealthy without a runtime and rolls back");
  } else {
    printTrace();
    assert.equal(activeBuild(), R["212"].releaseId, JSON.stringify(s));
    assert.equal((await healthy()).buildId, R["212"].releaseId);
    assert.ok(fs.existsSync(releaseDir(predecessor)));
    ok(`older 2.0.9 updater applied the exact 2.0.12 artifact from app ${from}`);
  }
  assert.ok(revoked(), "the household revocation survived");
}

/** Put the new root updater on the Hub with the unedited owner script. */
function upgradeUpdater() {
  const result = owner();
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(updaterBuild(), R["212"].releaseId);
}

/** Make the updater's Python probe report a version this release carries no wheels for. */
function unsupportedPython() {
  const real = fs.realpathSync("/usr/bin/python3");
  const venv = `${releaseDir(activeBuild())}/.venv-hive/bin/python3`;
  if (fs.existsSync(venv)) { fs.chmodSync(path.dirname(venv), 0o755); fs.unlinkSync(venv); fs.symlinkSync(real, venv); }
  fs.unlinkSync("/usr/bin/python3");
  fs.writeFileSync("/usr/bin/python3", `#!/bin/sh\ncase "$*" in *sys.implementation*) echo "cpython 3 99 aarch64"; exit 0;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
}

async function newUpdater() {
  const predecessor = R[from].releaseId;
  if (mode === "new-hive-ok") await configureHive({ connected: false });
  if (mode === "new-hive-loss") await configureHive({ connected: true });
  if (mode === "abi-hive") await configureHive({ connected: false });
  upgradeUpdater();
  if (mode.startsWith("abi")) unsupportedPython();
  const pid = mainPid("dinodia-os.service");
  const s = await offer("212");
  console.log(`  updater after the offer: ${JSON.stringify({ phase: s.phase, result: s.lastAttempt?.result, manualRecovery: s.manualRecovery })}`);
  const candidate = releaseDir(R["212"].releaseId);
  if (mode === "new-hive-ok") {
    printTrace();
    assert.equal(activeBuild(), R["212"].releaseId, JSON.stringify(s));
    assert.equal((await healthy()).buildId, R["212"].releaseId);
    assert.equal(hiveWorkers()[0], `${candidate}/.venv-hive/bin/python`, "the candidate's worker runs from the candidate's own environment");
    assert.ok(trace.some((line) => line.includes("worker=212 runtimeReady=true")), "health reported the runtime ready on the candidate");
    assert.equal(fs.statSync(`${candidate}/.venv-hive`).uid, 0, "root owns the runtime");
    assert.notEqual(spawnSync("runuser", ["-u", "dinodia", "--", "test", "-w", `${candidate}/.venv-hive`]).status, 0, "the service account cannot write it");
    sh("runuser", ["-u", "dinodia", "--", `${candidate}/.venv-hive/bin/python`, "-c", "from apyhiveapi import Hive"]);
    ok("new updater + configured Hive: 2.0.12 is active on its own root-owned runtime, checked through probation");
  } else if (mode === "new-hive-loss") {
    await predecessorRestored(predecessor);
    printTrace();
    assert.equal(s.lastAttempt?.result, "rolled_back", JSON.stringify(s));
    assert.match(sh("journalctl", ["-u", "dinodia-os-updater.service", "--no-pager"]), /attempt failed: HIVE_READINESS_FAILED/, "rolled back for Hive readiness, not another check");
    assert.equal(s.phase, "rolled_back");
    assert.ok(ran("212"), "the candidate really was started before the rollback");
    assert.equal(JSON.parse(fs.readFileSync(STORE, "utf8")).integrations.hive.status, "connected", "Hive is connected again on the predecessor");
    ok("new updater + Hive readiness lost on the candidate: rolled back to the predecessor, which runs its own environment and reconnects");
  } else if (mode === "abi") {
    printTrace();
    assert.equal(activeBuild(), R["212"].releaseId, JSON.stringify(s));
    assert.equal((await healthy()).buildId, R["212"].releaseId);
    assert.equal(fs.existsSync(`${candidate}/.venv-hive`), false, "no runtime was built");
    assert.match(sh("journalctl", ["-u", "dinodia-os-updater.service", "--no-pager"]), /release installed without its runtime \(HIVE_RUNTIME_ABI_UNSUPPORTED\)/);
    ok("unsupported Python on a non-Hive Hub: the update installs without a Hive runtime");
  } else {
    assert.equal(s.lastAttempt?.result, "HIVE_RUNTIME_ABI_UNSUPPORTED", JSON.stringify(s));
    assert.equal(activeBuild(), predecessor);
    assert.equal(mainPid("dinodia-os.service"), pid, "refused before the app was stopped");
    assert.equal(fs.existsSync(candidate), false, "the refused release was discarded");
    ok("unsupported Python on a configured Hive Hub: refused before any interruption");
  }
  assert.ok(revoked(), "the household revocation survived");
  assert.ok(fs.existsSync(releaseDir(predecessor)), "the rollback target is kept");
}

// `node --test` also loads files under test/: do nothing unless the rehearsal script asked for a mode.
if (mode) setup().then(mode === "wrapper" ? wrapper : mode.startsWith("compat") ? compat : newUpdater).then(() => console.log("REHEARSAL PASSED"), (error) => {
  console.error(`REHEARSAL FAILED: ${error.message}\n${String(error.stderr || "").slice(-1500)}`);
  console.error(spawnSync("journalctl", ["-u", "dinodia-os-updater.service", "-n", "40", "--no-pager"], { encoding: "utf8" }).stdout);
  process.exit(1);
});
