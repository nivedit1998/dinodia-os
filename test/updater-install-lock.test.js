"use strict";

// The install lock with REAL concurrent processes. On Linux it also covers the /proc start-time check.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { acquireInstallLock, releaseInstallLock } = require("../src/updater/installLock");

const MODULE = path.join(__dirname, "..", "src", "updater", "installLock.js");
const INSTALL_PI = fs.readFileSync(path.join(__dirname, "..", "scripts", "install-pi.sh"), "utf8");

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, lock: path.join(root, "install.lock.d") };
}
function living(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child;
}
const ended = (child) => new Promise((resolve) => child.once("exit", resolve));
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
function legacyLock(lock, owner, boot = null) {
  fs.mkdirSync(lock);
  if (owner !== null) fs.writeFileSync(path.join(lock, "owner"), `${owner}\n`);
  if (boot) fs.writeFileSync(path.join(lock, "boot"), `${boot}\n`);
}
const conflict = { code: "INSTALLER_CONFLICT" };
const leftovers = (root) => fs.readdirSync(root).filter((name) => name !== "install.lock.d" && name.startsWith("install.lock.d"));

test("the lock is exclusive, is never seen without an owner, and release leaves nothing behind", (t) => {
  const { root, lock } = sandbox(t);
  const other = living(t);
  const first = acquireInstallLock(lock, { ownerPid: other.pid });
  assert.equal(fs.lstatSync(lock).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8").trim(), String(other.pid));
  assert.throws(() => acquireInstallLock(lock), conflict);
  assert.equal(releaseInstallLock(lock, first.holder), true);
  assert.deepEqual([fs.existsSync(lock), leftovers(root)], [false, []]);
});

test("a late clean-up cannot release a successor's lock, whether the successor is new or a legacy installer", (t) => {
  const { lock } = sandbox(t);
  const stale = acquireInstallLock(lock, { ownerPid: deadPid() });
  const successor = living(t);
  const second = acquireInstallLock(lock, { ownerPid: successor.pid });
  stale.release();
  assert.equal(fs.readlinkSync(lock), second.holder);
  second.release();
  legacyLock(lock, successor.pid);
  second.release();
  assert.equal(releaseInstallLock(lock, stale.holder), false);
  assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8").trim(), String(successor.pid));
  assert.equal(releaseInstallLock(lock, "../escape"), false);
});

test("an ownerless lock is held until this process has watched it for the grace period, whatever the clock says", (t) => {
  const { lock } = sandbox(t);
  legacyLock(lock, null);
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(lock, old, old); // a clock step or a long-dead installer: neither is proof
  let now = 1_000;
  const options = { graceMs: 60_000, clock: () => now };
  assert.throws(() => acquireInstallLock(lock, options), conflict);
  now += 59_999;
  assert.throws(() => acquireInstallLock(lock, options), conflict);
  assert.equal(fs.existsSync(lock), true);
  now += 1;
  acquireInstallLock(lock, options).release();
  assert.equal(fs.existsSync(lock), false);
});

test("stale locks: an exited owner, an earlier boot and a reused pid are reclaimed; a live owner is not", async (t) => {
  const { lock } = sandbox(t);
  legacyLock(lock, deadPid());
  acquireInstallLock(lock).release();
  const other = living(t);
  legacyLock(lock, other.pid, "boot-now");
  assert.throws(() => acquireInstallLock(lock, { boot: "boot-now" }), conflict);
  acquireInstallLock(lock, { boot: "boot-after" }).release(); // same pid number, but the lock predates this boot
  legacyLock(lock, process.pid); // a legacy lock carrying our own pid was left by a dead process
  acquireInstallLock(lock).release();
  if (process.platform === "linux") {
    acquireInstallLock(lock, { ownerPid: other.pid });
    assert.throws(() => acquireInstallLock(lock), conflict);
    fs.writeFileSync(path.join(lock, "start"), "1\n"); // the same pid, started at another time
    acquireInstallLock(lock).release();
  }
  const held = acquireInstallLock(lock, { ownerPid: other.pid });
  other.kill("SIGKILL");
  await ended(other);
  acquireInstallLock(lock).release();
  held.release();
});

test("a contender killed while breaking a stale lock delays the next one by a single attempt", (t) => {
  const { lock } = sandbox(t);
  legacyLock(lock, deadPid());
  fs.mkdirSync(`${lock}.breaking`);
  fs.writeFileSync(path.join(`${lock}.breaking`, "owner"), `${deadPid()}\n`);
  assert.throws(() => acquireInstallLock(lock), conflict);
  acquireInstallLock(lock).release();
});

// The acquire function of the UNCHANGED manual installer, run by bash against the same path.
function installPiAcquire(lock) {
  const body = INSTALL_PI.match(/^acquire_install_lock\(\) \{\n[\s\S]*?\n\}\n/m)[0];
  const script = `set -Eeuo pipefail\ndie(){ echo "$*" >&2; exit 9; }\ninstall(){ :; }\nINSTALL_LOCK=${JSON.stringify(lock)}\n${body}acquire_install_lock\necho taken`;
  return spawnSync("bash", ["-c", script], { encoding: "utf8" });
}

test("the unchanged manual installer respects a lock made here and can reclaim one whose owner exited", (t) => {
  const { lock } = sandbox(t);
  const mine = acquireInstallLock(lock);
  const refused = installPiAcquire(lock);
  assert.equal(refused.status, 9, refused.stderr);
  assert.match(refused.stderr, /holds the update lock/);
  assert.equal(fs.readlinkSync(lock), mine.holder);
  mine.release();
  acquireInstallLock(lock, { ownerPid: deadPid() });
  assert.equal(installPiAcquire(lock).stdout.trim(), "taken");
  assert.equal(fs.lstatSync(lock).isDirectory(), true);
  acquireInstallLock(lock).release(); // that installer has exited, so its directory is reclaimed in turn
});

test("twelve processes contending from a stale lock never hold it together", async (t) => {
  const { root, lock } = sandbox(t);
  const marker = path.join(root, "inside");
  const worker = `
    const fs = require("node:fs");
    const { acquireInstallLock } = require(${JSON.stringify(MODULE)});
    let entered = 0; const until = Date.now() + 4000;
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    while (entered < 15 && Date.now() < until) {
      let held;
      try { held = acquireInstallLock(${JSON.stringify(lock)}); } catch (error) { if (error.code !== "INSTALLER_CONFLICT") throw error; sleep(1); continue; }
      fs.writeFileSync(${JSON.stringify(marker)}, "", { flag: "wx" }); // throws if anyone else is inside
      sleep(1); fs.unlinkSync(${JSON.stringify(marker)}); entered += 1; held.release();
    }
    process.stdout.write(String(entered));`;
  for (let round = 0; round < 5; round += 1) {
    legacyLock(lock, deadPid());
    const results = await Promise.all(Array.from({ length: 12 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", worker], { stdio: ["ignore", "pipe", "pipe"] });
      let out = ""; let error = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { error += chunk; });
      child.once("close", (code) => resolve({ code, out: Number(out), error }));
    })));
    for (const result of results) assert.equal(result.code, 0, result.error);
    assert.ok(results.reduce((sum, result) => sum + result.out, 0) >= 12, "the lock keeps changing hands");
    assert.equal(fs.existsSync(lock), false);
  }
});

test("a manual installer's staging directory survives pruning while that installer lives", (t) => {
  const { root } = sandbox(t);
  const { planRetention } = require("../src/updater/retention");
  const other = living(t);
  const live = `.staging-native-v2-${"a".repeat(24)}-${other.pid}`;
  const dead = `.staging-native-v2-${"b".repeat(24)}-${deadPid()}`;
  fs.mkdirSync(path.join(root, live)); fs.mkdirSync(path.join(root, dead));
  assert.deepEqual(planRetention({ releaseRoot: root, keepAllReleases: true }).remove.map((entry) => entry.name), [dead]);
});
