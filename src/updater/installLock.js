"use strict";

// The one install lock, shared by the OTA updater, its recovery, and the updater installer.
//
// The lock path is a SYMLINK to a private holder directory that already contains its owner, boot and process
// start time. symlink(2) is exclusive and atomic, so a lock made here is never seen without an owner and never
// replaces another. It stays compatible with the installers that came before:
//   * their `mkdir` fails while the path exists, and they read `<lock>/owner` through the link;
//   * a lock THEY hold is a real directory, which is judged by the same rules below.
// scripts/install-pi.sh still uses the older mkdir protocol (changing it would make a release ineligible for
// OTA from current Hubs), which is why ownerless directories are treated with suspicion, not removed on sight.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const OWNERLESS_GRACE_MS = 60_000;
/** When this process first saw each ownerless lock. Monotonic, so a clock step cannot age one. */
const ownerlessSince = new Map();

const conflict = () => Object.assign(new Error("Another installer holds the update lock"), { code: "INSTALLER_CONFLICT" });
const monotonic = () => Number(process.hrtime.bigint() / 1_000_000n);
const read = (directory, name) => { try { return fs.readFileSync(path.join(directory, name), "utf8").trim(); } catch { return ""; } };

function currentBootId() {
  try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return null; }
}

/** Kernel start time of a process, which tells a reused pid from the original. Null where unavailable. */
function startTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function inspect(lock) {
  let stat;
  try { stat = fs.lstatSync(lock); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  let link = "";
  if (stat.isSymbolicLink()) { try { link = fs.readlinkSync(lock); } catch { return null; } }
  const owner = Number(read(lock, "owner"));
  return { symlink: stat.isSymbolicLink(), link, identity: `${stat.dev}:${stat.ino}:${link}:${owner || 0}`,
    owner: Number.isSafeInteger(owner) && owner > 0 ? owner : null, boot: read(lock, "boot"), start: read(lock, "start") };
}

/** Stale means PROVABLY dead. Anything ambiguous is held. */
function isStale(lock, info, { boot, ownerPid, graceMs, clock }) {
  if (boot && info.boot && info.boot !== boot) return true; // taken before this boot
  if (info.owner === null) {
    const seen = ownerlessSince.get(lock);
    if (!seen || seen.identity !== info.identity) { ownerlessSince.set(lock, { identity: info.identity, at: clock() }); return false; }
    return clock() - seen.at >= graceMs;
  }
  // A lock without a start time carrying our own pid was left by a dead process whose pid we now have.
  if (info.owner === ownerPid && !info.start) return true;
  if (!alive(info.owner)) return true;
  const started = info.start ? startTime(info.owner) : null;
  return Boolean(started && started !== info.start);
}

function remove(lock, info) {
  if (info.symlink) {
    try { fs.unlinkSync(lock); } catch (error) { if (error.code !== "ENOENT") throw error; }
    // Only a holder directory of ours is ever removed through a link.
    if (path.basename(info.link) === info.link && info.link.startsWith(`${path.basename(lock)}.holder-`)) {
      fs.rmSync(path.join(path.dirname(lock), info.link), { recursive: true, force: true });
    }
  } else fs.rmSync(lock, { recursive: true, force: true });
}

/** Removing a stale lock is itself exclusive, and it is judged again inside that exclusion. */
function breakStale(lock, stale, options) {
  const breaker = `${lock}.breaking`;
  try { fs.mkdirSync(breaker, { mode: 0o700 }); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const info = inspect(breaker);
    // Left by a killed contender: clear it, and let the NEXT attempt break the lock.
    if (info && isStale(breaker, info, options)) fs.rmSync(breaker, { recursive: true, force: true });
    throw conflict();
  }
  try {
    fs.writeFileSync(path.join(breaker, "owner"), `${options.ownerPid}\n`, { mode: 0o600 });
    const now = inspect(lock);
    if (now && now.identity === stale.identity) remove(lock, now);
  } finally { fs.rmSync(breaker, { recursive: true, force: true }); }
}

function pruneHolders(lock) {
  const root = path.dirname(lock);
  const current = inspect(lock)?.link;
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(`${path.basename(lock)}.holder-`) || name === current) continue;
    const owner = Number(name.slice(`${path.basename(lock)}.holder-`.length).split("-")[0]);
    if (Number.isSafeInteger(owner) && owner > 0 && !alive(owner)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

/** Release only if the lock still points at this holder, so a late clean-up cannot free a successor's lock. */
function releaseInstallLock(lock, holder) {
  if (path.basename(holder) !== holder || !holder.startsWith(`${path.basename(lock)}.holder-`)) return false;
  let owned = false;
  try { owned = fs.readlinkSync(lock) === holder; } catch {}
  if (owned) fs.unlinkSync(lock);
  fs.rmSync(path.join(path.dirname(lock), holder), { recursive: true, force: true });
  return owned;
}

/** Take the lock or throw INSTALLER_CONFLICT. Nothing but a provably stale lock is ever changed. */
function acquireInstallLock(lock, { boot = currentBootId(), ownerPid = process.pid, graceMs = OWNERLESS_GRACE_MS, clock = monotonic } = {}) {
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  const holder = `${path.basename(lock)}.holder-${ownerPid}-${crypto.randomBytes(8).toString("hex")}`;
  const directory = path.join(path.dirname(lock), holder);
  fs.mkdirSync(directory, { mode: 0o700 });
  let held = false;
  try {
    fs.writeFileSync(path.join(directory, "owner"), `${ownerPid}\n`, { mode: 0o600 });
    if (boot) fs.writeFileSync(path.join(directory, "boot"), `${boot}\n`, { mode: 0o600 });
    const started = startTime(ownerPid);
    if (started) fs.writeFileSync(path.join(directory, "start"), `${started}\n`, { mode: 0o600 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { fs.symlinkSync(holder, lock); held = true; break; } catch (error) { if (error.code !== "EEXIST") throw error; }
      const info = inspect(lock);
      if (!info) continue;
      if (!isStale(lock, info, { boot, ownerPid, graceMs, clock })) throw conflict();
      breakStale(lock, info, { boot, ownerPid, graceMs, clock });
    }
    if (!held) throw conflict();
  } finally { if (!held) fs.rmSync(directory, { recursive: true, force: true }); }
  ownerlessSince.delete(lock);
  try { pruneHolders(lock); } catch {}
  return { holder, release: () => { try { releaseInstallLock(lock, holder); } catch {} } };
}

module.exports = { acquireInstallLock, releaseInstallLock, OWNERLESS_GRACE_MS };

// For the shell installer: `acquire <lock> <owner pid>` prints the holder name; `release <lock> <holder>`.
if (require.main === module) {
  const [operation, lock, value] = process.argv.slice(2);
  try {
    if (operation === "acquire" && lock && /^\d+$/.test(value || "")) process.stdout.write(`${acquireInstallLock(lock, { ownerPid: Number(value) }).holder}\n`);
    else if (operation === "release" && lock && value) releaseInstallLock(lock, value);
    else process.exit(64);
  } catch (error) { process.exit(error.code === "INSTALLER_CONFLICT" ? 75 : 1); }
}
