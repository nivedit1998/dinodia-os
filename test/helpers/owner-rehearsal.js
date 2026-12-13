"use strict";
// Runs INSIDE a throwaway systemd container named din-home-001. Real 2.0.9 updater and app under real
// systemd, provisioned disposable trust, the unedited owner script, and the exact 2.0.12 artifact.
//   usage: node owner-rehearsal.js <wrapper|compat> <209|2011> [hive]
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { execFileSync, spawnSync, spawn } = require("node:child_process");

const [mode, from, hive] = process.argv.slice(2);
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
/** Deliver a signed offer as the app does: the first delivery stages, a fresh lease then activates. */
async function offer(name) {
  const envelope = JSON.parse(fs.readFileSync(`/srv/work/manifest-${name}.json`, "utf8"));
  const deadline = Date.now() + 600_000;
  let delivered = 0;
  while (Date.now() < deadline) {
    const s = await status();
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
  ok("refused without changes: unsupported app, unsupported updater, a different or unprovisioned trust key, wrong checksum");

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

async function compat() {
  const predecessor = R[from].releaseId;
  if (hive) {
    // A configured Hive Hub has its own runtime beside the predecessor, as the application installer built it.
    fs.mkdirSync("/root/wheels");
    sh("tar", ["-xzf", "/srv/work/212.tar.gz", "-C", "/root/wheels", "--wildcards", "*hive-wheelhouse*", "*requirements-hive.lock"]);
    // The artifact stores wheels under short names; restore the real ones, as the new updater does.
    const house = "/root/wheels/named";
    fs.mkdirSync(house);
    for (const wheel of require("/repo/src/updater/hiveRuntime").readWheelhouse("/root/wheels", "cp313-aarch64").wheels) fs.copyFileSync(wheel.source, `${house}/${wheel.name}`);
    fs.chmodSync(releaseDir(predecessor), 0o755);
    sh("python3", ["-m", "venv", `${releaseDir(predecessor)}/.venv-hive`]);
    sh(`${releaseDir(predecessor)}/.venv-hive/bin/python`, ["-m", "pip", "install", "--no-index", "--find-links", house, "--only-binary=:all:", "--require-hashes", "-r", "/root/wheels/requirements-hive.lock"], { stdio: "pipe" });
    sh("chmod", ["-R", "a+rX", `${releaseDir(predecessor)}/.venv-hive`]);
    fs.chmodSync(releaseDir(predecessor), 0o555);
    sh("systemctl", ["stop", "dinodia-os.service"]);
    const store = JSON.parse(fs.readFileSync(STORE, "utf8"));
    store.integrations = { ...store.integrations, hive: { ...store.integrations?.hive, configured: true } };
    fs.writeFileSync(STORE, JSON.stringify(store));
    sh("systemctl", ["start", "dinodia-os.service"]);
    console.log(`  predecessor health with Hive configured: ${JSON.stringify(await healthy())}`);
  }
  const s = await offer("212");
  console.log(`  updater after the offer: ${JSON.stringify({ phase: s.phase, result: s.lastAttempt?.result, manualRecovery: s.manualRecovery })}`);
  assert.equal(updaterBuild(), R["209"].releaseId, "the older updater is the one under test");
  if (hive) {
    assert.equal(activeBuild(), predecessor, "the older updater must return to the predecessor");
    assert.equal(s.phase, "rolled_back", JSON.stringify(s));
    await healthy();
    assert.ok(fs.existsSync(`${releaseDir(predecessor)}/.venv-hive/bin/python`), "the predecessor's runtime is intact");
    ok("older updater + configured Hive: 2.0.12 has no runtime, is rejected and rolled back to the working predecessor");
  } else {
    assert.equal(activeBuild(), R["212"].releaseId, JSON.stringify(s));
    assert.equal((await healthy()).buildId, R["212"].releaseId);
    assert.ok(fs.existsSync(releaseDir(predecessor)));
    ok(`older 2.0.9 updater applied the exact 2.0.12 artifact from app ${from}`);
  }
  assert.ok(revoked(), "the household revocation survived");
}

// `node --test` also loads files under test/: do nothing unless the rehearsal script asked for a mode.
if (mode) setup().then(mode === "wrapper" ? wrapper : compat).then(() => console.log("REHEARSAL PASSED"), (error) => {
  console.error(`REHEARSAL FAILED: ${error.message}\n${String(error.stderr || "").slice(-1500)}`);
  console.error(spawnSync("journalctl", ["-u", "dinodia-os-updater.service", "-n", "40", "--no-pager"], { encoding: "utf8" }).stdout);
  process.exit(1);
});
