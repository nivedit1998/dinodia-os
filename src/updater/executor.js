"use strict";

const crypto = require("node:crypto");
const { planRetention, applyRetention, installerRollbackTarget, RELEASE_NAME: RELEASE_ID } = require("./retention");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { verifyArtifactDigest, verifyReleaseManifest } = require("./releaseManifest");
const { activationDecision } = require("./rolloutPolicy");
const { hiveStateFromStore } = require("./hiveRuntime");

const DEFAULT_LIMITS = Object.freeze({
  manifestBytes: 16 * 1024,
  archiveBytes: 256 * 1024 * 1024,
  expandedBytes: 1024 * 1024 * 1024,
  storeBytes: 64 * 1024 * 1024,
  entries: 100_000,
  healthAttempts: 30,
  healthDelayMs: 2_000,
  // Probation: after the first healthy answer the candidate must stay healthy
  // and un-restarted for this many further checks before it is committed.
  probationChecks: 6,
  probationDelayMs: 10_000,
  clockSkewMs: 5 * 60_000,
  guardedBackups: 2,
  burnedReleases: 32,
  // Maintenance admission (the pre-stop check) is the point of no return for Pause/Stop. It is bounded:
  // if stopping and backing up takes longer than this, nothing is switched and the attempt ends.
  maintenanceBoundMs: 10 * 60_000,
  admissionsPerAttempt: 3,
  // A lock directory without a readable owner is another installer between mkdir and write.
  lockOwnerGraceMs: 60_000,
  // A configured Hive Hub must show a working adapter (and reconnect, if it was connected) to commit.
  hiveReadyAttempts: 18,
  // Staging needs room for the archive, its extraction and the store snapshot. Releases expand
  // roughly 14x; the estimate is bounded by expandedBytes and never below this floor.
  expansionFactor: 16,
  minimumExpandedEstimateBytes: 128 * 1024 * 1024,
});

// Internal phases are richer than the contract the Hub/Platform validate. The
// externally visible phase is always one of the pre-existing contract values.
const EXTERNAL_PHASE = Object.freeze({
  idle: "idle", downloading: "downloading", verifying: "verifying", staged: "staged",
  maintenance: "maintenance", activating: "activating", health_check: "health_check",
  probation: "health_check", rolling_back: "health_check",
  active: "active", failed: "failed", rolled_back: "rolled_back", manual_recovery: "failed",
});
const IN_FLIGHT = Object.freeze(["downloading", "verifying", "maintenance", "activating", "health_check", "probation", "rolling_back"]);

function safeComponent(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(value)
    && !value.includes("..") && value !== ".";
}

function parseOctal(header, start, length) {
  const text = header.subarray(start, start + length).toString("ascii").replace(/\0.*$/, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("The update archive contains an invalid numeric field");
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("The update archive exceeds a safe numeric bound");
  return value;
}

function safeArchivePath(rawName) {
  let name = String(rawName || "");
  if (name.startsWith("./")) name = name.slice(2);
  if (name.endsWith("/")) name = name.slice(0, -1);
  if (!name || name.startsWith("/") || name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) {
    if (rawName === "./" || rawName === ".") return "";
    throw new Error("The update archive contains an unsafe path");
  }
  const parts = name.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) throw new Error("The update archive contains an unsafe path");
  // `.env.example` is a public template that the source fingerprint REQUIRES; every
  // other .env* name and any key/pem file remains forbidden.
  if (parts.some((part) => (/^\.env(?:\.|$)/i.test(part) && part.toLowerCase() !== ".env.example") || /\.(?:key|pem)$/i.test(part))) {
    throw new Error("The update archive contains forbidden environment or private-key material");
  }
  return parts.join("/");
}

function prepareDestination(destination) {
  try {
    const destinationStat = fs.lstatSync(destination);
    if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink() || fs.readdirSync(destination).length !== 0) {
      throw new Error("The private release staging directory must be a new, empty directory");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fs.mkdirSync(destination, { recursive: false, mode: 0o700 });
  }
}

/** Validate one 512-byte USTAR header. Shared by the buffered and streaming extractors. */
function parseTarHeader(header) {
  const expectedChecksum = parseOctal(header, 148, 8);
  let actualChecksum = 0;
  for (let i = 0; i < header.length; i += 1) actualChecksum += i >= 148 && i < 156 ? 32 : header[i];
  if (actualChecksum !== expectedChecksum) throw new Error("The signed release archive has a corrupt header");
  const namePart = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
  const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
  return {
    name: safeArchivePath(prefix ? `${prefix}/${namePart}` : namePart),
    size: parseOctal(header, 124, 12),
    type: String.fromCharCode(header[156] || 48),
    linkName: header.subarray(157, 257).toString("utf8").replace(/\0.*$/, ""),
    modeBits: parseOctal(header, 100, 8) & 0o777,
  };
}

function entryTarget(destination, name) {
  const target = path.join(destination, ...name.split("/"));
  const root = path.resolve(destination);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error("The signed release archive escapes its staging directory");
  return target;
}

function checkLink(entry, target, destination) {
  if (entry.size !== 0 || !entry.linkName || path.isAbsolute(entry.linkName) || entry.linkName.includes("\\") || /[\u0000-\u001f\u007f]/.test(entry.linkName)) {
    throw new Error("The signed release archive contains an unsafe symbolic link");
  }
  const root = path.resolve(destination);
  const resolved = path.resolve(path.dirname(target), entry.linkName);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error("The signed release archive contains an escaping symbolic link");
}

function finishLinks(links, destination) {
  for (const link of links) {
    fs.mkdirSync(path.dirname(link.target), { recursive: true, mode: 0o755 });
    fs.symlinkSync(link.linkName, link.target);
  }
  // realpath on both sides: /tmp is /private/tmp on macOS and may be a link on a Pi image.
  const root = fs.realpathSync(destination);
  for (const link of links) {
    let resolved;
    try { resolved = fs.realpathSync(link.target); } catch { throw new Error("The signed release archive contains a broken symbolic link"); }
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error("The signed release archive contains an escaping symbolic link");
  }
}

/** Extract only bounded USTAR regular files, directories and in-tree symlinks (in-memory form). */
function extractSafeUstarGzip(compressed, destination, limits = DEFAULT_LIMITS) {
  if (!Buffer.isBuffer(compressed) || compressed.length === 0 || compressed.length > limits.archiveBytes) {
    throw new Error("The signed release archive exceeds its compressed size bound");
  }
  const tar = zlib.gunzipSync(compressed, { maxOutputLength: limits.expandedBytes });
  if (tar.length > limits.expandedBytes) throw new Error("The signed release archive exceeds its expanded size bound");
  prepareDestination(destination);
  const seen = new Set();
  const links = [];
  let offset = 0;
  let count = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    count += 1;
    if (count > limits.entries) throw new Error("The signed release archive has too many entries");
    const entry = parseTarHeader(header);
    const dataStart = offset + 512;
    const dataEnd = dataStart + entry.size;
    if (dataEnd > tar.length || !Number.isSafeInteger(dataEnd)) throw new Error("The signed release archive is truncated");
    offset = dataStart + Math.ceil(entry.size / 512) * 512;
    if (!entry.name) continue;
    if (seen.has(entry.name)) throw new Error("The signed release archive contains duplicate paths");
    seen.add(entry.name);
    const target = entryTarget(destination, entry.name);
    if (entry.type === "5") {
      if (entry.size !== 0) throw new Error("The signed release archive contains a malformed directory");
      fs.mkdirSync(target, { recursive: true, mode: 0o755 });
    } else if (entry.type === "0" || entry.type === "\0") {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      const descriptor = fs.openSync(target, "wx", entry.modeBits & 0o111 ? 0o755 : 0o644);
      try { fs.writeFileSync(descriptor, tar.subarray(dataStart, dataEnd)); } finally { fs.closeSync(descriptor); }
    } else if (entry.type === "2") {
      checkLink(entry, target, destination);
      links.push({ target, linkName: entry.linkName });
    } else {
      throw new Error("The signed release archive contains an unsupported link, extension or special file");
    }
  }
  finishLinks(links, destination);
  return { entries: count, expandedBytes: tar.length };
}

/**
 * Streaming form of the same extraction. It holds at most one header plus one
 * 64 KiB chunk in memory, so a 2 GB Pi never buffers the whole expanded tree.
 * Every path/type/link/size check is the same code as the buffered extractor.
 */
async function extractSafeUstarGzipFile(archivePath, destination, limits = DEFAULT_LIMITS) {
  const stat = fs.lstatSync(archivePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > limits.archiveBytes) {
    throw new Error("The signed release archive exceeds its compressed size bound");
  }
  prepareDestination(destination);
  const seen = new Set();
  const links = [];
  let pending = Buffer.alloc(0);
  let expanded = 0;
  let count = 0;
  let current = null; // { fd, remaining, padding }
  let skip = 0;
  let finished = false;
  const closeCurrent = () => { if (current?.fd !== undefined && current.fd !== null) { try { fs.closeSync(current.fd); } catch {} } current = null; };
  const reader = fs.createReadStream(archivePath, { highWaterMark: 64 * 1024 });
  const source = zlib.createGunzip({ chunkSize: 64 * 1024 });
  reader.on("error", (error) => source.destroy(error));
  reader.pipe(source);
  try {
    for await (const chunk of source) {
      expanded += chunk.length;
      if (expanded > limits.expandedBytes) throw new Error("The signed release archive exceeds its expanded size bound");
      if (finished) continue;
      let data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      pending = Buffer.alloc(0);
      while (data.length > 0 && !finished) {
        if (skip > 0) { const take = Math.min(skip, data.length); skip -= take; data = data.subarray(take); continue; }
        if (current) {
          const take = Math.min(current.remaining, data.length);
          if (current.fd !== null && take) fs.writeSync(current.fd, data, 0, take);
          current.remaining -= take;
          data = data.subarray(take);
          if (current.remaining === 0) { skip = current.padding; closeCurrent(); }
          continue;
        }
        if (data.length < 512) { pending = Buffer.from(data); data = data.subarray(data.length); break; }
        const header = data.subarray(0, 512);
        data = data.subarray(512);
        if (header.every((byte) => byte === 0)) { finished = true; break; }
        count += 1;
        if (count > limits.entries) throw new Error("The signed release archive has too many entries");
        const entry = parseTarHeader(header);
        const padding = (512 - (entry.size % 512)) % 512;
        if (!entry.name) { skip = entry.size + padding; continue; }
        if (seen.has(entry.name)) throw new Error("The signed release archive contains duplicate paths");
        seen.add(entry.name);
        const target = entryTarget(destination, entry.name);
        if (entry.type === "5") {
          if (entry.size !== 0) throw new Error("The signed release archive contains a malformed directory");
          fs.mkdirSync(target, { recursive: true, mode: 0o755 });
        } else if (entry.type === "0" || entry.type === "\0") {
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
          const fd = fs.openSync(target, "wx", entry.modeBits & 0o111 ? 0o755 : 0o644);
          if (entry.size === 0) { fs.closeSync(fd); skip = 0; } else current = { fd, remaining: entry.size, padding };
        } else if (entry.type === "2") {
          checkLink(entry, target, destination);
          links.push({ target, linkName: entry.linkName });
          skip = padding;
        } else {
          throw new Error("The signed release archive contains an unsupported link, extension or special file");
        }
      }
    }
    if (current || (!finished && (pending.length > 0 && pending.some((byte) => byte !== 0)))) throw new Error("The signed release archive is truncated");
  } finally { closeCurrent(); reader.destroy(); }
  finishLinks(links, destination);
  return { entries: count, expandedBytes: expanded };
}

function fsyncDirectory(directory) {
  let fd = null;
  try { fd = fs.openSync(directory, fs.constants.O_RDONLY); fs.fsyncSync(fd); } catch {} finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}

function writeJsonAtomically(filePath, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(temporary, "wx", mode);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value)}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, filePath);
  fs.chmodSync(filePath, mode);
  fsyncDirectory(path.dirname(filePath));
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

/** Seal an extracted release for a read-only, non-root runtime before activation. */
function sealReleaseForRuntime(rootPath) {
  const root = fs.realpathSync(rootPath);
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        const resolved = fs.realpathSync(target);
        const relative = path.relative(root, resolved);
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error("The staged release contains a link outside its immutable root");
        }
        continue;
      }
      if (stat.isDirectory()) {
        visit(target);
        fs.chmodSync(target, 0o555);
      } else if (stat.isFile()) {
        if (entry.name === ".env") continue;
        fs.chmodSync(target, (stat.mode & 0o111) === 0 ? 0o444 : 0o555);
      } else {
        throw new Error("The staged release contains a non-regular filesystem entry");
      }
    }
  };
  visit(root);
  fs.chmodSync(root, 0o555);
}

class NativeReleaseExecutor {
  constructor({
    policy,
    releaseRoot,
    currentLink,
    statePath,
    envPath,
    dataFile,
    serviceUser = "dinodia",
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    monotonicNow = () => Number(process.hrtime.bigint() / 1000000n),
    limits = {},
    preflight,
    storePreflight,
    rollbackStoreCheck = async () => ({ ok: true }),
    storeFingerprint = (file) => { try { return sha256File(file); } catch (error) { if (error.code === "ENOENT") return "missing"; throw error; } },
    stabilityCheck = async () => ({ ok: true, restarts: 0 }),
    hubSerial = () => null,
    stopService = async () => {},
    startService = async () => {},
    healthCheck,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    requireManifestVersion = 2,
    authorizeOffline = false,
    onPersist = null,
    updaterReleaseRoot = null,
    updaterCurrentLink = null,
    provisionRuntime = null,
    bootId = () => { try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return null; } },
  } = {}) {
    if (!policy || !releaseRoot || !currentLink || !statePath || !envPath || !dataFile
      || typeof fetchImpl !== "function" || typeof preflight !== "function"
      || typeof storePreflight !== "function" || typeof healthCheck !== "function") {
      throw new TypeError("The native updater requires root-owned policy, paths and guarded health/preflight handlers");
    }
    this.policy = policy;
    // macOS resolves /tmp to /private/tmp. Canonicalize an existing release
    // root so test and recovery containment checks compare like-for-like paths.
    this.releaseRoot = fs.existsSync(releaseRoot) ? fs.realpathSync(path.resolve(releaseRoot)) : path.resolve(releaseRoot);
    this.currentLink = path.resolve(currentLink);
    this.statePath = path.resolve(statePath);
    this.envPath = path.resolve(envPath);
    this.dataFile = path.resolve(dataFile);
    this.serviceUser = serviceUser;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.monotonicNow = monotonicNow;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.preflight = preflight;
    this.storePreflight = storePreflight;
    this.rollbackStoreCheck = rollbackStoreCheck;
    this.storeFingerprint = storeFingerprint;
    this.stabilityCheck = stabilityCheck;
    this.hubSerial = typeof hubSerial === "function" ? hubSerial : () => hubSerial;
    this.stopService = stopService;
    this.startService = startService;
    this.healthCheck = healthCheck;
    this.sleep = sleep;
    this.requireManifestVersion = requireManifestVersion;
    this.authorizeOffline = authorizeOffline === true; // test-only: skip the live-authorization requirement
    this.onPersist = typeof onPersist === "function" ? onPersist : null; // test-only: simulate power loss after a durable write
    // Root-owned updater copies (installed only by the manual installer). Retention keeps the one in use.
    this.updaterReleaseRoot = updaterReleaseRoot ? path.resolve(updaterReleaseRoot) : null;
    this.updaterCurrentLink = updaterCurrentLink ? path.resolve(updaterCurrentLink) : null;
    this.bootId = bootId;
    this.provisionRuntime = typeof provisionRuntime === "function" ? provisionRuntime : null;
    this.lastHealth = null;
    this.busy = false;
    this.recoveryPending = false;
    this.state = this.#readState();
    this.#seedActiveReleaseFromCurrentBuild();
  }

  // ---- durable state -------------------------------------------------------

  #seedActiveReleaseFromCurrentBuild() {
    // Manual installations change the active link without using the OTA state
    // machine. During recovery the link can temporarily point at a candidate.
    if (IN_FLIGHT.includes(this.state.phase) || this.state.manualRecovery) return;
    try {
      const target = this.#activeTarget();
      if (!target) return;
      const build = JSON.parse(fs.readFileSync(path.join(target.resolved, "BUILD.json"), "utf8"));
      if (build.mode !== "native-v2" || !safeComponent(build.buildId)
        || build.buildId !== path.basename(target.resolved)
        || typeof build.packageVersion !== "string") return;
      if (this.state.activeRelease?.releaseId === build.buildId
        && this.state.activeRelease.releaseVersion === build.packageVersion) return;
      this.state = { ...this.state, activeRelease: {
        releaseId: build.buildId,
        releaseVersion: build.packageVersion,
        manifestDigest: null,
      } };
    } catch {}
  }

  #readState() {
    try {
      const state = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      if (state?.version === 1 && Array.isArray(state.usedAttemptIds)) return state;
    } catch {}
    return { version: 1, phase: "idle", usedAttemptIds: [], activeRelease: null, lastAttempt: null };
  }

  #saveState(next) {
    const at = this.now();
    // The clock floor survives reboot, rollback and restarts. It only moves
    // forward, so winding a clock back cannot revive an expired offer.
    this.state = { ...this.state, ...next, clockFloorMs: Math.max(Number(this.state.clockFloorMs || 0), at), updatedAt: new Date(at).toISOString() };
    writeJsonAtomically(this.statePath, this.state, 0o600);
    if (this.onPersist) this.onPersist(this.state.phase, this.state);
  }

  #attempt(attempt, phase, extra = {}) {
    return { ...attempt, phase: EXTERNAL_PHASE[phase] || phase, detail: phase, updatedAt: new Date(this.now()).toISOString(), ...extra };
  }

  status() {
    const attempt = this.state.lastAttempt;
    const phase = this.state.phase || "idle";
    return {
      phase: EXTERNAL_PHASE[phase] || "failed",
      phaseDetail: phase,
      activeReleaseId: this.state.activeRelease?.releaseId || null,
      activeReleaseVersion: this.state.activeRelease?.releaseVersion || null,
      lastAttempt: attempt ? { attemptId: attempt.attemptId, releaseId: attempt.releaseId, phase: EXTERNAL_PHASE[attempt.phase] || attempt.phase, result: attempt.result || null, updatedAt: attempt.updatedAt || null } : null,
      sequenceFloor: Number(this.state.highWatermarkSequence || 0),
      manualRecovery: this.state.manualRecovery === true,
      deferred: this.state.staged ? { releaseId: this.state.staged.releaseId, reason: this.state.staged.reason || null, retryAt: this.state.staged.retryAt || null } : null,
      busy: this.busy,
    };
  }

  // ---- filesystem helpers --------------------------------------------------

  #activeTarget() {
    try {
      const stat = fs.lstatSync(this.currentLink);
      if (stat.isSymbolicLink()) {
        const resolved = fs.realpathSync(this.currentLink);
        const relative = path.relative(this.releaseRoot, resolved);
        if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) throw new Error("The active release symlink escapes its immutable release root");
        return { kind: "symlink", target: fs.readlinkSync(this.currentLink), resolved };
      }
      if (stat.isDirectory()) return { kind: "directory", resolved: this.currentLink };
      throw new Error("The active OS path is neither a release symlink nor a directory");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  #atomicSymlink(target, suffix, beforeRename = () => {}) {
    const temporary = `${this.currentLink}.${suffix}`;
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
    fs.symlinkSync(target, temporary);
    try { beforeRename(); } catch (error) { fs.unlinkSync(temporary); throw error; }
    fs.renameSync(temporary, this.currentLink);
    fsyncDirectory(path.dirname(this.currentLink));
  }

  #switchTo(releasePath, attemptId, beforeRename) {
    this.#atomicSymlink(releasePath, `candidate-${attemptId}`, beforeRename);
  }

  #copyEnvironment(candidateDir, buildId = null) {
    const stat = fs.statSync(this.envPath);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("The existing private OS environment file is unavailable or has unsafe permissions");
    const target = path.join(candidateDir, ".env");
    if (buildId && /^native-v2-[0-9a-f]{24}$/.test(buildId)) {
      // The running app reports DINODIA_BUILD_ID; carry the environment over but stamp the candidate's own
      // signed identity (the manual installer does the same), never the predecessor's.
      const lines = fs.readFileSync(this.envPath, "utf8").split(/\r?\n/).filter((line) => line && !/^DINODIA_BUILD_ID=/.test(line));
      lines.push(`DINODIA_BUILD_ID=${buildId}`);
      fs.writeFileSync(target, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    } else {
      fs.copyFileSync(this.envPath, target, fs.constants.COPYFILE_EXCL);
    }
    try { fs.chownSync(target, stat.uid, stat.gid); }
    catch {
      const copied = fs.statSync(target);
      if (copied.uid !== stat.uid || copied.gid !== stat.gid) {
        fs.unlinkSync(target);
        throw new Error("The existing private environment owner could not be preserved");
      }
    }
    fs.chmodSync(target, stat.mode & 0o777);
  }

  #downloadDir() { return path.join(this.releaseRoot, ".downloads"); }

  /**
   * Cross-process install lock shared with the manual installers (mkdir is atomic in both Node and bash).
   * Stale means PROVABLY dead: the owner pid is gone, or the lock was taken before this boot.
   */
  #acquireLock() {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const lock = path.join(path.dirname(this.statePath), "install.lock.d");
    const conflict = () => Object.assign(new Error("Another installer holds the update lock"), { code: "INSTALLER_CONFLICT" });
    const read = (directory, name) => { try { return fs.readFileSync(path.join(directory, name), "utf8").trim(); } catch { return ""; } };
    const boot = this.bootId();
    const claim = () => {
      fs.mkdirSync(lock, { mode: 0o700 });
      if (boot) fs.writeFileSync(path.join(lock, "boot"), `${boot}\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(lock, "owner"), `${process.pid}\n`, { mode: 0o600 });
    };
    try { claim(); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const ownerText = read(lock, "owner");
      const owner = Number(ownerText);
      const lockBoot = read(lock, "boot");
      if (!(boot && lockBoot && lockBoot !== boot)) {
        if (!Number.isSafeInteger(owner) || owner <= 0) {
          let age = 0;
          try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch {}
          if (age < this.limits.lockOwnerGraceMs) throw conflict();
        } else if (owner !== process.pid) {
          let alive = false;
          try { process.kill(owner, 0); alive = true; } catch (killError) { alive = killError.code === "EPERM"; }
          if (alive) throw conflict();
        }
      }
      // Move the stale lock aside first, and only discard it if it is still the one judged stale.
      const aside = `${lock}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      try { fs.renameSync(lock, aside); } catch (renameError) { if (renameError.code !== "ENOENT") throw renameError; }
      if (fs.existsSync(aside)) {
        if (read(aside, "owner") !== ownerText) { try { fs.renameSync(aside, lock); } catch {} throw conflict(); }
        fs.rmSync(aside, { recursive: true, force: true });
      }
      try { claim(); } catch (claimError) { if (claimError.code === "EEXIST") throw conflict(); throw claimError; }
    }
    return () => { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} };
  }

  // ---- download (resumable, streamed to disk, never buffered whole) ---------

  async #download(payload) {
    const dir = this.#downloadDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const verified = path.join(dir, `${payload.artifactSha256}.tar.gz`);
    const part = path.join(dir, `${payload.artifactSha256}.part`);
    const expectedSize = Number.isSafeInteger(payload.artifactSize) ? payload.artifactSize : null;
    const sizeBound = expectedSize ?? this.limits.archiveBytes;
    if (sizeBound > this.limits.archiveBytes) throw Object.assign(new Error("The signed release artifact exceeds its download bound"), { code: "ARTIFACT_TOO_LARGE" });
    try {
      const existing = fs.lstatSync(verified);
      if (existing.isFile() && sha256File(verified) === payload.artifactSha256) return verified;
      fs.rmSync(verified, { force: true });
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const disk = fs.statfsSync(dir);
    const available = Number(disk.bavail) * Number(disk.bsize);
    if (available < sizeBound * 2 + Number(this.policy.minimumFreeBytes || 64 * 1024 * 1024)) {
      throw Object.assign(new Error("Insufficient free space to download the release"), { code: "INSUFFICIENT_UPDATE_SPACE" });
    }
    let resumeFrom = 0;
    try {
      const partial = fs.lstatSync(part);
      if (partial.isFile() && !partial.isSymbolicLink() && partial.size < sizeBound) resumeFrom = partial.size; else fs.rmSync(part, { force: true });
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.min(120_000, Number(this.policy.downloadTimeoutMs || 60_000)));
    try {
      const headers = { Accept: "application/gzip, application/octet-stream" };
      if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`;
      let response;
      try { response = await this.fetchImpl(payload.artifactUrl, { redirect: "error", signal: abort.signal, headers }); }
      catch (error) {
        // A redirect is a policy violation (the reviewed origin never redirects); any other
        // failure before the first byte is a transient network problem that may be retried.
        const text = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
        throw Object.assign(new Error("The approved signed release artifact could not be fetched"), { code: /redirect/.test(text) ? "ARTIFACT_FETCH_FAILED" : "DOWNLOAD_INTERRUPTED" });
      }
      if (!response?.ok || response.url && new URL(response.url).hostname !== new URL(payload.artifactUrl).hostname) throw Object.assign(new Error("The approved signed release artifact could not be fetched"), { code: "ARTIFACT_FETCH_FAILED" });
      const declared = Number(response.headers?.get?.("content-length") || 0);
      if (declared > sizeBound) throw Object.assign(new Error("The signed release artifact exceeds its download bound"), { code: "ARTIFACT_TOO_LARGE" });
      let append = false;
      if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers?.get?.("content-range") || ""));
        if (!range || Number(range[1]) !== resumeFrom || (expectedSize !== null && Number(range[3]) !== expectedSize)) throw Object.assign(new Error("The artifact origin returned an unexpected byte range"), { code: "ARTIFACT_RANGE_INVALID" });
        append = true;
      } else if (resumeFrom > 0) { fs.rmSync(part, { force: true }); resumeFrom = 0; } // origin ignored Range: restart cleanly
      const fd = fs.openSync(part, append ? "a" : "w", 0o600);
      let written = append ? resumeFrom : 0;
      let failure = null;
      try {
        if (response.body?.getReader) {
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              written += value.byteLength;
              if (written > sizeBound) { await reader.cancel().catch(() => {}); throw Object.assign(new Error("The signed release artifact exceeds its download bound"), { code: "ARTIFACT_TOO_LARGE" }); }
              fs.writeSync(fd, Buffer.from(value));
            }
          } catch (error) { failure = error; }
        } else {
          const value = Buffer.from(await response.arrayBuffer());
          written += value.length;
          if (written > sizeBound) throw Object.assign(new Error("The signed release artifact exceeds its download bound"), { code: "ARTIFACT_TOO_LARGE" });
          fs.writeSync(fd, value);
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (failure) {
        if (failure.code === "ARTIFACT_TOO_LARGE") { fs.rmSync(part, { force: true }); throw failure; }
        throw Object.assign(new Error("The release transfer was interrupted and can resume"), { code: "DOWNLOAD_INTERRUPTED" });
      }
      if (expectedSize !== null && written !== expectedSize) {
        if (written > expectedSize) fs.rmSync(part, { force: true });
        throw Object.assign(new Error("The release transfer is incomplete and can resume"), { code: "DOWNLOAD_INCOMPLETE" });
      }
      if (sha256File(part) !== payload.artifactSha256) {
        fs.rmSync(part, { force: true });
        throw Object.assign(new Error("The downloaded release hash does not match its signed manifest"), { code: "ARTIFACT_HASH_MISMATCH" });
      }
      fs.renameSync(part, verified);
      fsyncDirectory(dir);
      return verified;
    } finally { clearTimeout(timer); }
  }

  // ---- guarded Store backup (never restored automatically) ------------------

  #backupStore(attemptId) {
    const backupRoot = path.join(path.dirname(this.statePath), "store-backups");
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    const target = path.join(backupRoot, `${attemptId}.json`);
    let sourceStat;
    try { sourceStat = fs.lstatSync(this.dataFile); } catch (error) {
      if (error.code === "ENOENT") return { kind: "missing", target: null };
      throw error;
    }
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size > this.limits.storeBytes) {
      throw new Error("The durable OS store cannot be snapshotted safely");
    }
    fs.copyFileSync(this.dataFile, target, fs.constants.COPYFILE_EXCL);
    if (process.getuid?.() === 0) fs.chownSync(target, 0, 0);
    fs.chmodSync(target, 0o600);
    return { kind: "file", target, sha256: sha256File(target), size: sourceStat.size, takenAt: new Date(this.now()).toISOString() };
  }

  #retireOldBackups(keep) {
    const root = path.join(path.dirname(this.statePath), "store-backups");
    try {
      const entries = fs.readdirSync(root).filter((name) => name.endsWith(".json")).map((name) => ({ name, at: fs.statSync(path.join(root, name)).mtimeMs })).sort((a, b) => b.at - a.at);
      for (const stale of entries.slice(this.limits.guardedBackups)) { if (!keep.includes(path.join(root, stale.name))) fs.unlinkSync(path.join(root, stale.name)); }
    } catch {}
  }

  // ---- health --------------------------------------------------------------

  async #health(expectedBuildId, attempts = this.limits.healthAttempts) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await this.healthCheck(expectedBuildId);
      this.lastHealth = result;
      if (result?.ok === true && result.mode === "native-v2" && result.buildId === expectedBuildId) return true;
      if (attempt + 1 < attempts) await this.sleep(this.limits.healthDelayMs);
    }
    return false;
  }

  /** The candidate must stay healthy and un-restarted through the probation window. */
  async #probation(expectedBuildId, attempt) {
    const baseline = await this.stabilityCheck(expectedBuildId, null);
    if (baseline?.ok !== true) return false;
    for (let check = 0; check < this.limits.probationChecks; check += 1) {
      this.#saveState({ phase: "probation", lastAttempt: this.#attempt(attempt, "probation", { probation: { check: check + 1, of: this.limits.probationChecks } }) });
      await this.sleep(this.limits.probationDelayMs);
      if (!await this.#health(expectedBuildId, 2)) return false;
      const stable = await this.stabilityCheck(expectedBuildId, baseline);
      if (stable?.ok !== true || stable.restarts !== baseline.restarts) return false;
    }
    return true;
  }

  /**
   * Hive cloud sign-in is outside an update's control, so a Hub that was not connected before only has to
   * show a running adapter. A Hub that was connected must connect again, on evidence from this process.
   */
  async #hiveReady(expectedBuildId, hive) {
    if (hive?.configured !== true) return true;
    for (let attempt = 0; attempt < this.limits.hiveReadyAttempts; attempt += 1) {
      if (await this.#health(expectedBuildId, 1)) {
        const seen = this.lastHealth?.hive;
        if (seen?.runtimeReady === true && (hive.connectedBefore !== true || (seen.status === "connected" && seen.polledSinceStart === true))) return true;
      }
      if (attempt + 1 < this.limits.hiveReadyAttempts) await this.sleep(this.limits.probationDelayMs);
    }
    return false;
  }

  // ---- application rollback: switches code only, NEVER the household Store ---

  async #rollbackApplication(previous, attemptId, expectedPreviousBuildId, attempt) {
    this.#saveState({ phase: "rolling_back", lastAttempt: this.#attempt(attempt, "rolling_back") });
    await this.stopService();
    const before = this.storeFingerprint(this.dataFile);
    const previousPath = previous?.kind === "symlink" ? previous.resolved : null;
    if (previous?.kind === "symlink" || previous?.kind === "directory") {
      const compat = await this.rollbackStoreCheck({ previousReleasePath: previous.kind === "directory" ? this.state.legacyPath : previousPath, dataFile: this.dataFile });
      if (compat?.ok !== true) {
        // The predecessor cannot read what the candidate left behind. Restoring
        // an old Store would erase newer household writes, so recover FORWARD:
        // keep the candidate and its Store, restart, and report manual recovery.
        this.#saveState({ phase: "manual_recovery", manualRecovery: true, lastAttempt: this.#attempt(attempt, "manual_recovery", { result: "rollback_blocked_store_incompatible" }) });
        try { await this.startService(); } catch {}
        return { ok: false, blocked: true };
      }
    }
    if (previous?.kind === "symlink") this.#atomicSymlink(previous.target, `rollback-${attemptId}`);
    else if (previous?.kind === "directory") {
      try { fs.unlinkSync(this.currentLink); } catch (error) { if (error.code !== "ENOENT") throw error; }
      const legacy = this.state.legacyPath;
      if (!legacy || !fs.existsSync(legacy)) throw new Error("The prior directory layout cannot be restored");
      fs.renameSync(legacy, this.currentLink);
    } else throw new Error("There is no verified previous OS release to restore");
    if (this.storeFingerprint(this.dataFile) !== before) throw new Error("The household store changed while the application was being rolled back");
    await this.startService();
    if (expectedPreviousBuildId && !await this.#health(expectedPreviousBuildId)) throw new Error("The previous OS release failed its recovery health gate");
    return { ok: true, blocked: false };
  }

  /**
   * The running release's ACTUAL immediate rollback target, for retention only.
   *  1. The predecessor the updater recorded when it COMMITTED the running release
   *     (`retainedRollback`, written only on commit and bound to that release id). It is ignored once
   *     anything else is running, for example after a manual install.
   *  2. Otherwise the manual installer's newest previous-* link (install-pi.sh moves the old
   *     /opt/dinodia-os link there, so it names the release that was running before it).
   *  3. Otherwise unknown (null): callers must then keep every release directory.
   * `previousBuildId` is NOT used: each attempt overwrites it at maintenance (after a rollback it names
   * the running release), and a manual install leaves it stale.
   */
  #rollbackTargetId(activeId) {
    const recorded = this.state.retainedRollback;
    if (recorded && recorded.activeReleaseId === activeId && RELEASE_ID.test(String(recorded.rollbackReleaseId || ""))
      && recorded.rollbackReleaseId !== activeId && this.#isReleaseDir(recorded.rollbackReleaseId)) return recorded.rollbackReleaseId;
    // This updater switched to the running release but never recorded its commit (an interrupted attempt,
    // or state written by an older updater). The installer's links are older than that switch: never use them.
    if (this.state.candidateBuildId === activeId) {
      const previous = String(this.state.previousBuildId || "");
      return RELEASE_ID.test(previous) && previous !== activeId && this.#isReleaseDir(previous) ? previous : null;
    }
    return installerRollbackTarget(this.releaseRoot, activeId);
  }

  #isReleaseDir(id) {
    try {
      const target = path.join(this.releaseRoot, id);
      const info = fs.lstatSync(target);
      return info.isDirectory() && !info.isSymbolicLink();
    } catch { return false; }
  }

  /**
   * Retention (owner decision 4 Dec 2026): keep the running release and ONE previous release, plus a
   * staged candidate while it is pending. Removes only updater-managed software (see retention.js);
   * never the Store, identity, configuration or store backups. Best effort: it never affects an install.
   */
  #pruneReleases({ extraKeep = [], keepDownloadDigest = null } = {}) {
    try {
      const active = this.#activeTarget();
      if (!active || active.kind !== "symlink") return []; // legacy/unknown layout: never prune
      const activeId = path.basename(active.resolved);
      const rollbackId = this.#rollbackTargetId(activeId);
      const keep = [activeId, rollbackId, this.state.staged?.releaseId, ...extraKeep].filter(Boolean);
      let updaterKeep = [];
      if (this.updaterReleaseRoot && this.updaterCurrentLink) {
        try { updaterKeep = [path.basename(fs.realpathSync(this.updaterCurrentLink))]; } catch { updaterKeep = []; }
      }
      // Never guess: if the rollback target cannot be identified, no release directory is removed.
      const plan = planRetention({ releaseRoot: this.releaseRoot, keep, keepAllReleases: !rollbackId,
        updaterReleaseRoot: updaterKeep.length ? this.updaterReleaseRoot : null, updaterKeep: [...updaterKeep, ...keep] });
      const removed = applyRetention(plan);
      this.#pruneDownloads(keepDownloadDigest);
      return removed;
    } catch { return []; }
  }

  /** Temporary packages: remove cached downloads other than the one for `keepDigest`. */
  #pruneDownloads(keepDigest) {
    try {
      const dir = this.#downloadDir();
      for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        if (keepDigest && name.startsWith(`${keepDigest}.`)) continue;
        const target = path.join(dir, name);
        const info = fs.lstatSync(target);
        if (info.isFile() && !info.isSymbolicLink()) fs.rmSync(target, { force: true });
      }
    } catch {}
  }

  #freeBytes() {
    const disk = fs.statfsSync(this.releaseRoot);
    return Number(disk.bavail) * Number(disk.bsize);
  }

  /** Bytes needed to download, extract and snapshot a release safely before anything is written. */
  #stagingBytesNeeded(payload) {
    const archive = Number.isSafeInteger(payload.artifactSize) ? payload.artifactSize : this.limits.archiveBytes;
    const expanded = Math.min(this.limits.expandedBytes, Math.max(archive * this.limits.expansionFactor, this.limits.minimumExpandedEstimateBytes));
    let store = 0;
    try { store = fs.lstatSync(this.dataFile).size; } catch {}
    return archive * 2 + expanded + store + Number(this.policy.minimumFreeBytes || 64 * 1024 * 1024);
  }

  #burnRelease(releaseId) {
    const burned = [...(this.state.burnedReleaseIds || []).filter((id) => id !== releaseId), releaseId].slice(-this.limits.burnedReleases);
    return burned;
  }

  // ---- public operation -----------------------------------------------------

  /**
   * Stage (download, verify, extract, preflight) and, when the signed window and a
   * live activation deadline allow it, activate. The authenticated poll delivers an
   * absolute deadline alongside this exact signed envelope; without it
   * a verified release is only staged and reported as deferred.
   */
  async execute(envelope, { authorization = "none" } = {}) {
    if (this.busy) return { ok: false, code: "UPDATE_ALREADY_RUNNING", status: this.status() };
    if (this.recoveryPending || this.needsRecovery()) {
      let recovered = null;
      try { recovered = await this.recoverInterruptedAttempt(); } catch { recovered = null; }
      if (!recovered?.ok || recovered.pending) return { ok: false, code: recovered?.pending ? "INSTALLER_CONFLICT" : "RECOVERY_PENDING", status: this.status() };
      if (this.busy) return { ok: false, code: "UPDATE_ALREADY_RUNNING", status: this.status() };
    }
    if (IN_FLIGHT.includes(this.state.phase)) return { ok: false, code: "UPDATE_ALREADY_RUNNING", status: this.status() };
    // Every durable write and deletion below happens under the shared install lock. A held lock changes
    // nothing and consumes nothing: the next poll simply offers the same release again.
    let releaseLock = null;
    try { releaseLock = this.#acquireLock(); }
    catch (error) { return { ok: false, code: error.code === "INSTALLER_CONFLICT" ? "INSTALLER_CONFLICT" : "UPDATE_FAILED", status: this.status() }; }
    this.busy = true;
    let stagePath = null;
    let payload = null;
    let attemptId = null;
    let attempt = null;
    let releasePath = null;
    try {
      if (this.policy.enabled !== true) throw Object.assign(new Error("The release trust policy is not provisioned"), { code: "UPDATER_DISABLED" });
      let envelopeBytes;
      try { envelopeBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8"); }
      catch { throw Object.assign(new Error("The signed release manifest is malformed"), { code: "MANIFEST_SHAPE_INVALID" }); }
      if (envelopeBytes > this.limits.manifestBytes) throw Object.assign(new Error("The signed release manifest exceeds its size bound"), { code: "MANIFEST_TOO_LARGE" });
      const now = this.now();
      if (now + this.limits.clockSkewMs < Number(this.state.clockFloorMs || 0)) throw Object.assign(new Error("The trusted clock moved backwards"), { code: "CLOCK_ROLLED_BACK" });
      const verified = verifyReleaseManifest(envelope, this.policy, {
        now, activeRelease: this.state.activeRelease, usedAttemptIds: this.state.usedAttemptIds, requireVersion: this.requireManifestVersion,
        hubSerial: this.hubSerial(), sequenceFloor: Number(this.state.highWatermarkSequence || 0), burnedReleaseIds: this.state.burnedReleaseIds || [],
      });
      if (!verified.ok) {
        const supersedable = this.state.staged && ["MANIFEST_EXPIRED_OR_UNBOUNDED"].includes(verified.code);
        if (supersedable) this.#discardStaged();
        return { ok: false, code: verified.code, status: this.status() };
      }
      if (verified.idempotent) return { ok: true, idempotent: true, status: this.status() };
      payload = verified.payload;
      attemptId = payload.attemptId;
      if (!safeComponent(payload.releaseId)) throw Object.assign(new Error("The release identity is invalid"), { code: "RELEASE_ID_INVALID" });
      const previous = this.#activeTarget();
      if (!previous) throw Object.assign(new Error("No current release exists to recover"), { code: "PREVIOUS_RELEASE_UNAVAILABLE" });
      if (previous.kind !== "symlink") return { ok: false, code: "OTA_PREDECESSOR_LAYOUT_UNSUPPORTED", status: this.status() };
      releasePath = path.join(this.releaseRoot, payload.releaseId);
      // Platform rejects an attempt whose reported phase moves backwards or leaves a terminal
      // phase. A retried transfer is therefore reported under a fresh, derived attempt id
      // ("<id>-r1"), while replay protection keeps using the signed base attempt id.
      const prior = this.state.lastAttempt;
      const retries = prior && prior.baseAttemptId === attemptId ? Number(prior.retries || 0) + (prior.phase === "failed" ? 1 : 0) : 0;
      attempt = { attemptId: retries ? `${attemptId}-r${retries}` : attemptId, baseAttemptId: attemptId, retries, releaseId: payload.releaseId, phase: "downloading", updatedAt: new Date(now).toISOString() };

      const staged = this.state.staged;
      const alreadyStaged = staged?.attemptId === attemptId
        && staged.manifestDigest === verified.manifestDigest && fs.existsSync(releasePath);
      if (alreadyStaged) {
        // Resume a previously staged release: nothing is downloaded or re-extracted.
      } else {
        if (staged) this.#discardStaged();
        if (fs.existsSync(releasePath)) throw Object.assign(new Error("Release directories are immutable and cannot be replaced"), { code: "RELEASE_ALREADY_EXISTS" });
        fs.mkdirSync(this.releaseRoot, { recursive: true, mode: 0o755 });
        // Check free space BEFORE staging. Retention first frees old managed software (never the
        // running release or its rollback target); if there is still not enough room, defer without
        // consuming the signed attempt so the next poll can try again.
        const needed = this.#stagingBytesNeeded(payload);
        if (this.#freeBytes() < needed) this.#pruneReleases({ keepDownloadDigest: payload.artifactSha256 });
        if (this.#freeBytes() < needed) {
          this.#saveState({ lastAttempt: this.#attempt(attempt, "downloading", { result: "deferred_insufficient_space" }) });
          return { ok: true, idempotent: false, deferred: true, reason: "insufficient_space", status: this.status() };
        }
        this.#saveState({ phase: "downloading", lastAttempt: attempt, legacyPath: null, staged: null });
        const archive = await this.#download(payload);
        this.#saveState({ phase: "verifying", lastAttempt: this.#attempt(attempt, "verifying") });
        stagePath = fs.mkdtempSync(path.join(this.releaseRoot, `.stage-${payload.releaseId}-`));
        await extractSafeUstarGzipFile(archive, stagePath, this.limits);
        fs.rmSync(archive, { force: true }); // verified bytes are now extracted; keep the disk bounded
        this.#copyEnvironment(stagePath, payload.releaseId);
        const candidateBuildId = await this.preflight(stagePath, payload, { previousReleasePath: previous.resolved });
        if (candidateBuildId !== payload.releaseId) throw Object.assign(new Error("The staged source fingerprint does not match its signed release identity"), { code: "BUILD_ID_MISMATCH" });
        // nativeOnly: the candidate just passed the native-only install preflight. Without this marker the manual installer
        // classifies an OTA-installed release as an unsafe rollback target and would leave the app stopped if it failed.
        const buildRecord = { buildId: candidateBuildId, packageVersion: payload.releaseVersion, mode: "native-v2", nativeOnly: true, storeSchemaVersion: payload.storeSchemaVersion, sequence: payload.sequence ?? null };
        fs.writeFileSync(path.join(stagePath, "BUILD.json"), `${JSON.stringify(buildRecord)}\n`, { mode: 0o644, flag: "wx" });
        sealReleaseForRuntime(stagePath);
        await this.storePreflight(stagePath, payload, { previousReleasePath: previous.resolved });
        // Recorded before the rename: a crash while the runtime is built leaves a directory recovery removes.
        this.#saveState({ provisioningReleaseId: payload.releaseId });
        fs.renameSync(stagePath, releasePath);
        stagePath = null;
        fsyncDirectory(this.releaseRoot);
        if (this.provisionRuntime) await this.provisionRuntime(releasePath, payload);
        this.#saveState({ phase: "staged", provisioningReleaseId: null, lastAttempt: this.#attempt(attempt, "staged"),
          staged: { attemptId, releaseId: payload.releaseId, manifestDigest: verified.manifestDigest, sequence: payload.sequence ?? null, reason: null, retryAt: null } });
      }

      const decision = payload.activation
        ? activationDecision({ now: this.now(), activation: payload.activation, hubSerial: this.hubSerial(), attemptId, expiresAt: Date.parse(payload.expiresAt) })
        : { allowed: true, reason: "open", retryAt: null };
      // An offer obtained before download cannot authorize the later switch.
      const leaseClock = this.monotonicNow();
      const live = this.authorizeOffline || (alreadyStaged && Number.isSafeInteger(authorization) && authorization > leaseClock && authorization <= leaseClock + 20_000);
      if (!decision.allowed || !live) {
        const reason = !decision.allowed ? decision.reason : "awaiting_current_authorization";
        this.#saveState({ phase: "staged", staged: { ...this.state.staged, reason, retryAt: decision.retryAt ? new Date(decision.retryAt).toISOString() : null },
          lastAttempt: this.#attempt(attempt, "staged", { result: `deferred_${reason}` }) });
        return { ok: true, idempotent: false, deferred: true, reason, status: this.status() };
      }
      return await this.#activate({ payload, verified, previous, attempt, releasePath, authorization });
    } catch (error) {
      if (error?.simulatedPowerLoss === true) throw error;
      this.#discardPartialRelease();
      if (!attemptId || !payload) {
        this.#saveState({ phase: "failed", lastAttempt: { attemptId: null, releaseId: null, phase: "failed", result: error.code || "UPDATE_FAILED", updatedAt: new Date(this.now()).toISOString() } });
      } else {
        const resumable = ["DOWNLOAD_INTERRUPTED", "DOWNLOAD_INCOMPLETE"].includes(error.code);
        const existing = this.state.usedAttemptIds.filter((entry) => typeof entry === "string" || Date.parse(entry.expiresAt) > this.now());
        // A transfer that can resume must not consume the attempt, otherwise the
        // same signed offer could never finish after an interruption.
        const used = resumable ? existing : [...existing.filter((entry) => (typeof entry === "string" ? entry : entry.attemptId) !== attemptId), { attemptId, expiresAt: payload.expiresAt }];
        this.#saveState({ phase: "failed", usedAttemptIds: used, staged: null,
          lastAttempt: { attemptId: attempt?.attemptId ?? attemptId, baseAttemptId: attemptId, retries: attempt?.retries ?? 0, releaseId: payload.releaseId, phase: "failed", result: error.code || "failed", updatedAt: new Date(this.now()).toISOString() } });
      }
      return { ok: false, code: error.code || "UPDATE_FAILED", status: this.status() };
    } finally {
      // A stage may already be sealed read-only; a failure to remove it must not replace the real error.
      if (stagePath) { try { this.#unseal(stagePath); fs.rmSync(stagePath, { recursive: true, force: true }); } catch {} }
      if (releaseLock) releaseLock();
      this.busy = false;
    }
  }

  #removeFailedCandidate(releaseId) {
    try {
      if (!safeComponent(releaseId)) return;
      const active = this.#activeTarget();
      if (!active || path.basename(active.resolved) === releaseId) return;
      const plan = planRetention({ releaseRoot: this.releaseRoot, keep: [] });
      applyRetention({ remove: plan.remove.filter((entry) => (entry.kind === "release" && entry.name === releaseId) || entry.kind === "stage") });
    } catch {}
  }

  /** A release whose runtime never finished provisioning is not installable: remove it. */
  #discardPartialRelease() {
    const id = this.state.provisioningReleaseId;
    if (!id) return;
    const linked = (() => { try { return path.basename(this.#activeTarget()?.resolved || ""); } catch { return id; } })();
    if (RELEASE_ID.test(String(id)) || safeComponent(id)) {
      if (id !== linked && id !== this.state.activeRelease?.releaseId && this.#isReleaseDir(id)) {
        try { const root = path.join(this.releaseRoot, id); this.#unseal(root); fs.rmSync(root, { recursive: true, force: true }); } catch {}
      }
    }
    this.#saveState({ provisioningReleaseId: null });
  }

  #discardStaged() {
    const staged = this.state.staged;
    if (staged?.releaseId && safeComponent(staged.releaseId)) {
      const target = path.join(this.releaseRoot, staged.releaseId);
      const active = this.state.activeRelease?.releaseId;
      const linked = (() => { try { return path.basename(this.#activeTarget()?.resolved || ""); } catch { return staged.releaseId; } })();
      if (staged.releaseId !== active && staged.releaseId !== linked && fs.existsSync(target)) {
        try {
          const root = fs.realpathSync(target);
          if (root === path.join(this.releaseRoot, staged.releaseId)) { this.#unseal(root); fs.rmSync(root, { recursive: true, force: true }); }
        } catch {}
      }
    }
    this.#saveState({ staged: null });
  }

  #unseal(root) {
    const visit = (directory) => {
      fs.chmodSync(directory, 0o700);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(target);
      }
    };
    visit(root);
  }

  async #activate({ payload, verified, previous, attempt, releasePath, authorization }) {
    const attemptId = payload.attemptId;
    const previousBuildId = path.basename(previous.resolved);
    let switched = false;
    let serviceStopped = false;
    const { staged, highWatermarkSequence, burnedReleaseIds } = this.state;
    const admissions = Number(this.state.admissions?.[attemptId] || 0);
    let admittedAt = null;
    // Written durably before the app is stopped: everything needed to finish or undo this activation.
    const intent = {
      releaseId: payload.releaseId, releaseVersion: payload.releaseVersion, manifestDigest: verified.manifestDigest,
      attemptId, reportedAttemptId: attempt.attemptId, retries: attempt.retries || 0, sequence: payload.sequence ?? null,
      expiresAt: payload.expiresAt, previousReleaseId: previousBuildId, previousReleaseVersion: this.state.activeRelease?.releaseVersion ?? null,
      hive: hiveStateFromStore(this.dataFile),
    };
    // The Platform's activation lease (a short window from the poll that carried the approval) only guards the
    // decision to START: once the app is stopped, aborting only costs another restart cycle, and a stop can take
    // longer than the lease (it took 15-70 s on the Pi against a 20 s lease, causing 83 retries on 7 Dec 2026).
    // After the stop only the signed expiry and the activation window still apply.
    const checkDeadline = ({ lease = true } = {}) => {
      const now = this.now();
      const windowOpen = !payload.activation || activationDecision({
        now, activation: payload.activation, hubSerial: this.hubSerial(), attemptId,
        expiresAt: Date.parse(payload.expiresAt),
      }).allowed;
      if ((lease && !this.authorizeOffline && this.monotonicNow() >= authorization)
        || now >= Date.parse(payload.expiresAt) || !windowOpen) {
        throw Object.assign(new Error("Activation approval expired before switching"), { code: "ACTIVATION_LEASE_EXPIRED" });
      }
    };
    try {
      if (this.now() >= Date.parse(payload.expiresAt)) throw Object.assign(new Error("The signed authorization expired before activation"), { code: "AUTHORIZATION_EXPIRED" });
      const disk = fs.statfsSync(this.releaseRoot);
      const availableBytes = Number(disk.bavail) * Number(disk.bsize);
      let storeBytes = 0;
      try {
        const storeStat = fs.lstatSync(this.dataFile);
        if (!storeStat.isFile() || storeStat.isSymbolicLink() || storeStat.size > this.limits.storeBytes) {
          throw Object.assign(new Error("The durable OS store cannot be snapshotted safely"), { code: "STORE_BACKUP_UNSAFE" });
        }
        storeBytes = storeStat.size;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      const requiredFreeBytes = Number(this.policy.minimumFreeBytes || 64 * 1024 * 1024) + storeBytes;
      if (!Number.isSafeInteger(availableBytes) || !Number.isSafeInteger(requiredFreeBytes) || availableBytes < requiredFreeBytes) {
        throw Object.assign(new Error("Insufficient free space for a recoverable release activation"), { code: "INSUFFICIENT_UPDATE_SPACE" });
      }
      if (admissions >= this.limits.admissionsPerAttempt) {
        throw Object.assign(new Error("This attempt has already stopped the Hub as often as it may"), { code: "ACTIVATION_ADMISSIONS_EXHAUSTED" });
      }
      checkDeadline(); // full check (including the lease) immediately before the app is stopped: the point of no return
      admittedAt = this.monotonicNow();
      this.#saveState({ phase: "maintenance", intent, admissions: { [attemptId]: admissions + 1 }, previousTarget: previous, previousBuildId, candidateBuildId: payload.releaseId, legacyPath: null, storeBackup: null,
        lastAttempt: this.#attempt(attempt, "maintenance") });
      // Mark the stop as begun BEFORE awaiting it: a stop that times out or errors may still complete
      // (systemd keeps stopping the unit), and every failure after this point must restart the app.
      serviceStopped = true;
      try { await this.stopService(); } catch (stopError) {
        if (stopError?.simulatedPowerLoss === true) throw stopError;
        throw Object.assign(new Error("The Hub service did not stop cleanly"), { code: "SERVICE_STOP_FAILED" });
      }
      const storeBackup = this.#backupStore(`${attemptId}-${crypto.randomUUID()}`);
      this.#saveState({ storeBackup, lastAttempt: this.#attempt(attempt, "maintenance") });
      const checkMaintenanceBound = () => {
        if (this.monotonicNow() - admittedAt > this.limits.maintenanceBoundMs) {
          throw Object.assign(new Error("Maintenance took longer than allowed"), { code: "MAINTENANCE_BOUND_EXCEEDED" });
        }
      };
      checkMaintenanceBound();
      checkDeadline({ lease: false });
      // Crossing the irreversible boundary: record intent (and burn the sequence
      // number) durably BEFORE the link moves, so a crash anywhere afterwards is
      // recoverable and a replay of this or any older release is refused.
      this.#saveState({ phase: "activating", highWatermarkSequence: Math.max(Number(this.state.highWatermarkSequence || 0), Number(payload.sequence || 0)),
        burnedReleaseIds: this.#burnRelease(payload.releaseId), staged: null,
        lastAttempt: this.#attempt(attempt, "activating") });
      this.#switchTo(releasePath, attemptId, () => { checkMaintenanceBound(); checkDeadline({ lease: false }); });
      switched = true;
      await this.startService();
      this.#saveState({ phase: "health_check", lastAttempt: this.#attempt(attempt, "health_check") });
      if (!await this.#health(payload.releaseId)) throw Object.assign(new Error("The candidate failed its bounded expected-build health checks"), { code: "CANDIDATE_HEALTH_FAILED" });
      if (!await this.#probation(payload.releaseId, attempt)) throw Object.assign(new Error("The candidate was unstable during probation"), { code: "CANDIDATE_PROBATION_FAILED" });
      if (!await this.#hiveReady(payload.releaseId, intent.hive)) throw Object.assign(new Error("Hive did not become ready on the candidate"), { code: "HIVE_READINESS_FAILED" });
      this.#commitActivation(intent, { previousTarget: previous, attempt, result: "activated" });
      return { ok: true, idempotent: false, status: this.status() };
    } catch (error) {
      if (error?.simulatedPowerLoss === true) throw error;
      let recoveryError = null;
      let blocked = false;
      if (switched) {
        try {
          const result = await this.#rollbackApplication(previous, attemptId, previousBuildId, attempt);
          blocked = result.blocked === true;
        } catch (rollbackError) { if (rollbackError?.simulatedPowerLoss === true) throw rollbackError; recoveryError = rollbackError; }
      } else if (serviceStopped) {
        try {
          await this.startService();
          if (!await this.#health(previousBuildId)) throw new Error("The existing OS release failed its recovery health gate");
        } catch (rollbackError) { if (rollbackError?.simulatedPowerLoss === true) throw rollbackError; recoveryError = rollbackError; }
      }
      if (!switched && !recoveryError && error.code === "ACTIVATION_LEASE_EXPIRED") {
        const reason = "awaiting_current_authorization";
        const retries = attempt.retries + 1;
        const deferredAttempt = { ...attempt, retries, attemptId: `${attemptId}-r${retries}` };
        this.#saveState({ phase: "staged", staged: { ...staged, reason }, highWatermarkSequence, burnedReleaseIds, storeBackup: null, intent: null,
          lastAttempt: this.#attempt(deferredAttempt, "staged", { result: `deferred_${reason}` }) });
        this.#retireOldBackups([]);
        return { ok: true, deferred: true, reason, status: this.status() };
      }
      const existing = this.state.usedAttemptIds.filter((entry) => typeof entry === "string" || Date.parse(entry.expiresAt) > this.now());
      const used = [...existing.filter((entry) => (typeof entry === "string" ? entry : entry.attemptId) !== attemptId), { attemptId, expiresAt: payload.expiresAt }];
      const result = recoveryError ? "recovery_failed" : blocked ? "rollback_blocked_store_incompatible" : switched ? "rolled_back" : error.code || "failed";
      const phase = recoveryError ? "failed" : blocked ? "manual_recovery" : switched ? "rolled_back" : "failed";
      // A blocked rollback leaves the candidate running on its Store: record what actually runs and keep
      // the predecessor as its rollback target.
      const runningCandidate = blocked ? { activeRelease: { releaseId: intent.releaseId, releaseVersion: intent.releaseVersion, manifestDigest: intent.manifestDigest },
        retainedRollback: { activeReleaseId: intent.releaseId, rollbackReleaseId: intent.previousReleaseId } } : {};
      this.#saveState({ phase, usedAttemptIds: used, staged: null, ...(recoveryError ? {} : { intent: null }), ...runningCandidate,
        lastAttempt: { attemptId: attempt.attemptId, baseAttemptId: attemptId, retries: attempt.retries || 0, releaseId: payload.releaseId, phase: EXTERNAL_PHASE[phase], detail: phase, result, updatedAt: new Date(this.now()).toISOString() } });
      // Reconcile before cleaning: only after a confirmed return to the predecessor is the failed,
      // burned candidate (never reusable) removed. Nothing else is pruned after a failure.
      if (phase === "rolled_back") this.#removeFailedCandidate(payload.releaseId);
      return { ok: false, code: recoveryError ? "ROLLBACK_FAILED" : blocked ? "ROLLBACK_BLOCKED" : error.code || "UPDATE_FAILED", status: this.status() };
    }
  }

  // ---- commit: the ONE success path, used by normal and recovered activation ----

  #usedWith(attemptId, expiresAt) {
    const live = this.state.usedAttemptIds.filter((entry) => typeof entry === "string" || Date.parse(entry.expiresAt) > this.now());
    return [...live.filter((entry) => (typeof entry === "string" ? entry : entry.attemptId) !== attemptId), { attemptId, expiresAt }];
  }

  #commitActivation(intent, { previousTarget, attempt, result }) {
    const storeBackup = this.state.storeBackup;
    this.#saveState({
      phase: "active",
      activeRelease: { releaseId: intent.releaseId, releaseVersion: intent.releaseVersion, manifestDigest: intent.manifestDigest },
      usedAttemptIds: this.#usedWith(intent.attemptId, intent.expiresAt),
      previousTarget, previousBuildId: intent.previousReleaseId, candidateBuildId: intent.releaseId, manualRecovery: false, intent: null, admissions: {},
      retainedRollback: { activeReleaseId: intent.releaseId, rollbackReleaseId: intent.previousReleaseId },
      lastAttempt: this.#attempt(attempt, "active", { result }),
    });
    this.#retireOldBackups([storeBackup?.target].filter(Boolean));
    this.#pruneReleases();
  }

  // ---- restart / power-loss recovery ---------------------------------------
  //
  // Which record is authoritative at each crash boundary:
  //   maintenance saved (link not moved)   the link: the predecessor runs. Staged release is kept.
  //   activating saved, link moved or not  the link says WHAT runs; the durable intent says WHO it is.
  //   health_check / probation             same; the candidate is judged on fresh evidence.
  //   rolling_back                         the link; the rollback is finished.
  //   active saved                         the state file.

  needsRecovery() {
    const phase = this.state.phase;
    return ["downloading", "verifying", "maintenance", "activating", "health_check", "probation", "rolling_back"].includes(phase)
      || (phase === "staged" && !this.state.staged);
  }

  /** Recovery changes nothing unless it holds the shared install lock; while another installer does, it is pending. */
  async recoverInterruptedAttempt() {
    if (this.busy) return { ok: true, recovered: false, pending: true };
    if (!this.needsRecovery()) { this.recoveryPending = false; return { ok: true, recovered: false }; }
    let releaseLock;
    try { releaseLock = this.#acquireLock(); }
    catch (error) {
      if (error.code !== "INSTALLER_CONFLICT") throw error;
      this.recoveryPending = true;
      return { ok: true, recovered: false, pending: true, code: error.code };
    }
    this.busy = true;
    try {
      const result = await this.#recover();
      this.recoveryPending = false;
      return result;
    } finally { this.busy = false; releaseLock(); }
  }

  #interrupted(phase, result, extra = {}) {
    this.#saveState({ phase, ...extra, lastAttempt: { ...this.state.lastAttempt, phase: EXTERNAL_PHASE[phase] || phase, detail: phase, result, updatedAt: new Date(this.now()).toISOString() } });
  }

  /** State written by an updater that did not record an intent: rebuild what it did record. */
  #recoveryIntent() {
    if (this.state.intent) return this.state.intent;
    const last = this.state.lastAttempt || {};
    const releaseId = this.state.candidateBuildId || last.releaseId || null;
    return {
      releaseId, releaseVersion: releaseId ? this.#versionOf(path.join(this.releaseRoot, releaseId)) : null, manifestDigest: null,
      attemptId: last.baseAttemptId || last.attemptId || crypto.randomUUID(), reportedAttemptId: last.attemptId || null, retries: last.retries || 0,
      sequence: null, expiresAt: new Date(this.now() + 72 * 60 * 60 * 1000).toISOString(),
      previousReleaseId: this.state.previousBuildId || null, previousReleaseVersion: null,
    };
  }

  async #recover() {
    const phase = this.state.phase;
    if (["downloading", "verifying"].includes(phase)) {
      const plan = planRetention({ releaseRoot: this.releaseRoot, keepAllReleases: true });
      applyRetention({ remove: plan.remove.filter((entry) => entry.kind === "stage") });
      this.#discardPartialRelease();
      this.#interrupted("failed", "interrupted_before_activation");
      return { ok: true, recovered: true };
    }
    if (phase === "staged") {
      this.#interrupted("failed", "interrupted_before_activation");
      return { ok: true, recovered: true };
    }
    const intent = this.#recoveryIntent();
    const previous = this.state.previousTarget;
    const attempt = { attemptId: intent.reportedAttemptId || intent.attemptId, baseAttemptId: intent.attemptId, retries: intent.retries, releaseId: intent.releaseId };
    const manual = (result, extra = {}) => {
      this.#interrupted("manual_recovery", result, { manualRecovery: true, ...extra });
      return { ok: true, recovered: false, manualRecovery: true };
    };
    const consumed = () => ({ usedAttemptIds: this.#usedWith(intent.attemptId, intent.expiresAt), staged: null, intent: null });
    try {
      const target = this.#activeTarget();
      if (!target || target.kind !== "symlink") return manual("manual_recovery_required");
      const runningId = path.basename(target.resolved);
      if (intent.previousReleaseId && runningId === intent.previousReleaseId) {
        // The link never moved (or was already moved back): bring the predecessor up on the untouched Store.
        await this.startService();
        if (!await this.#health(intent.previousReleaseId)) return manual("manual_recovery_required");
        if (phase === "maintenance") this.#interrupted("failed", "interrupted_attempt_restored", { intent: null });
        else {
          this.#interrupted("rolled_back", "interrupted_attempt_restored", consumed());
          this.#removeFailedCandidate(intent.releaseId);
        }
        return { ok: true, recovered: true };
      }
      if (intent.releaseId && runningId === intent.releaseId) {
        if (phase !== "rolling_back") {
          // Crash after the switch but before success was recorded: judge the candidate on evidence.
          await this.startService();
          if (await this.#health(intent.releaseId) && await this.#probation(intent.releaseId, attempt) && await this.#hiveReady(intent.releaseId, intent.hive)) {
            this.#commitActivation(intent, { previousTarget: previous, attempt, result: "activated_after_interruption" });
            return { ok: true, recovered: true };
          }
        }
        if (!previous || !intent.previousReleaseId || !this.#isReleaseDir(intent.previousReleaseId)) return manual("manual_recovery_required");
        const result = await this.#rollbackApplication(previous, intent.attemptId, intent.previousReleaseId, attempt);
        if (result.blocked) {
          return manual("rollback_blocked_store_incompatible", {
            activeRelease: { releaseId: intent.releaseId, releaseVersion: intent.releaseVersion, manifestDigest: intent.manifestDigest },
            retainedRollback: { activeReleaseId: intent.releaseId, rollbackReleaseId: intent.previousReleaseId }, ...consumed(),
          });
        }
        this.#interrupted("rolled_back", "interrupted_attempt_restored", consumed());
        this.#removeFailedCandidate(intent.releaseId);
        return { ok: true, recovered: true };
      }
      // Something else is selected (a manual install after the interruption). Accept it only if it proves healthy.
      await this.startService();
      const version = this.#versionOf(target.resolved);
      if (!version || !await this.#health(runningId)) return manual("manual_recovery_required");
      this.#interrupted("failed", "superseded_by_manual_install", { activeRelease: { releaseId: runningId, releaseVersion: version, manifestDigest: null }, ...consumed() });
      return { ok: true, recovered: true };
    } catch (error) {
      if (error?.simulatedPowerLoss === true) throw error;
      return manual("interrupted_recovery_failed");
    }
  }

  #versionOf(releaseDir) {
    try { return String(JSON.parse(fs.readFileSync(path.join(releaseDir, "BUILD.json"), "utf8")).packageVersion || ""); } catch { return ""; }
  }
}

module.exports = {
  NativeReleaseExecutor, extractSafeUstarGzip, extractSafeUstarGzipFile, safeArchivePath, sealReleaseForRuntime,
  sha256File, writeJsonAtomically, DEFAULT_LIMITS, EXTERNAL_PHASE,
};
