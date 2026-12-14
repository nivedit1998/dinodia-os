"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { NativeReleaseExecutor, sha256File } = require("./executor");
const { NATIVE_AUTOMATION_STORE_VERSION } = require("../automations/constants");
const { APPROVED_MAX_MANIFEST_LIFETIME_MS } = require("./releaseManifest");
const { provisionHiveRuntime } = require("./hiveRuntime");

const POLICY_PATH = "/etc/dinodia-os/updater-policy.json";
const SOCKET_PATH = "/run/dinodia-os-updater/control.sock";
const CURRENT_LINK = "/opt/dinodia-os";
const RELEASE_ROOT = "/opt/dinodia-os-releases";
const ENV_PATH = "/opt/dinodia-os/.env";
const IDENTITY_PATH = "/etc/dinodia-os/identity";
const STATE_PATH = "/var/lib/dinodia-os-updater/state.json";
const MAX_REQUEST_BYTES = 16 * 1024;
const UPDATER_RELEASE_ROOT = "/usr/lib/dinodia-os-updater/releases";
const UPDATER_RELEASE_ID = /^native-v2-[a-f0-9]{24}$/;

/**
 * The immutable updater release THIS process was started from, fixed at startup from the real path
 * of its own code (`current` is a symlink that a manual install moves). The manual installer uses it
 * to prove the restarted process runs the exact new updater release, not a stale predecessor.
 */
function runningUpdaterRelease(file = __filename, releaseRoot = UPDATER_RELEASE_ROOT) {
  try {
    const releaseDir = path.dirname(path.dirname(path.dirname(fs.realpathSync(file))));
    const releaseId = path.basename(releaseDir);
    if (path.dirname(releaseDir) !== releaseRoot || !UPDATER_RELEASE_ID.test(releaseId)) return null;
    return releaseId;
  } catch { return null; }
}

function disabledPolicy() {
  return {
    enabled: false, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2,
    storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, signingKeyId: "", releaseSigningPublicKey: "",
    allowedArtifactHosts: [], maxManifestLifetimeMs: APPROVED_MAX_MANIFEST_LIFETIME_MS,
    downloadTimeoutMs: 60_000, minimumFreeBytes: 64 * 1024 * 1024,
  };
}

function loadRootPolicy(policyPath = POLICY_PATH, { expectedOwnerUid = 0 } = {}) {
  try {
    const parent = fs.lstatSync(path.dirname(policyPath));
    const stat = fs.lstatSync(policyPath);
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== expectedOwnerUid
      || (parent.mode & 0o022) !== 0 || !stat.isFile() || stat.isSymbolicLink()
      || stat.uid !== expectedOwnerUid || (stat.mode & 0o077) !== 0) return disabledPolicy();
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    const allowed = new Set(["enabled", "approvedChannel", "targetArch", "apiVersion", "storeSchemaVersion", "signingKeyId", "releaseSigningPublicKey", "allowedArtifactHosts", "maxManifestLifetimeMs", "downloadTimeoutMs", "minimumFreeBytes"]);
    if (!policy || typeof policy !== "object" || Array.isArray(policy) || Object.keys(policy).some((key) => !allowed.has(key))) return disabledPolicy();
    if (policy.enabled !== true) return disabledPolicy();
    if (policy.approvedChannel !== "stable" || policy.targetArch !== "aarch64"
      || policy.apiVersion !== 2 || policy.storeSchemaVersion !== NATIVE_AUTOMATION_STORE_VERSION
      || typeof policy.signingKeyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policy.signingKeyId)
      || typeof policy.releaseSigningPublicKey !== "string" || !Array.isArray(policy.allowedArtifactHosts)
      || policy.allowedArtifactHosts.length === 0
      || policy.allowedArtifactHosts.some((host) => typeof host !== "string" || host !== host.toLowerCase() || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host))) return disabledPolicy();
    const key = crypto.createPublicKey(policy.releaseSigningPublicKey);
    if (key.asymmetricKeyType !== "ed25519") return disabledPolicy();
    for (const [name, minimum, maximum] of [["maxManifestLifetimeMs", 60_000, APPROVED_MAX_MANIFEST_LIFETIME_MS], ["downloadTimeoutMs", 1_000, 120_000], ["minimumFreeBytes", 64 * 1024 * 1024, 4 * 1024 * 1024 * 1024]]) {
      const value = policy[name];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) return disabledPolicy();
    }
    return { ...disabledPolicy(), ...policy };
  } catch {
    return disabledPolicy();
  }
}

function parseProductionEnv(filePath) {
  const values = new Map();
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new Error("unsafe environment file");
    values.set(match[1], match[2]);
  }
  return values;
}

function packageSourceFingerprint(sourceDir) {
  const files = [];
  const roots = ["src", "public", "scripts", "docker", "systemd", "docs"];
  for (const root of roots) {
    const rootPath = path.join(sourceDir, root);
    if (!fs.existsSync(rootPath)) continue;
    const visit = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory() && entry.name === "__pycache__") continue;
        if (entry.isFile() && entry.name.endsWith(".pyc")) continue;
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(absolute);
        else if (entry.isFile() || entry.isSymbolicLink()) files.push(path.relative(sourceDir, absolute));
      }
    };
    visit(rootPath);
  }
  files.push("Dockerfile", "docker-compose.yml", "package.json", "package-lock.json", ".env.example", "requirements-hive.in", "requirements-hive.lock", "THIRD_PARTY_NOTICES.md");
  const hash = crypto.createHash("sha256");
  for (const relative of [...new Set(files)].sort((a, b) => a.localeCompare(b))) {
    const filePath = path.join(sourceDir, relative);
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("candidate file inventory is invalid");
    const link = fs.lstatSync(filePath).isSymbolicLink();
    hash.update(relative).update("\0").update(link ? fs.readlinkSync(filePath) : fs.readFileSync(filePath)).update("\0");
  }
  return `native-v2-${hash.digest("hex").slice(0, 24)}`;
}

// OTA replaces only the Node application tree. Anything that is applied to the
// host or to the Hive/Docker runtime by the root installer is out of OTA scope,
// so a candidate must not differ from its predecessor in those files.
const HOST_SCOPE_PATHS = ["requirements-hive.in", "requirements-hive.lock", "Dockerfile", "docker-compose.yml", "docker", "systemd/dinodia-os.service", "systemd/dinodia-identityd.service", "systemd/dinodia-os-backup.service", "systemd/dinodia-os-backup.timer", "systemd/dinodia-setup-discovery-sync.service", "systemd/dinodia-setup-discovery-sync.timer", "scripts/install-pi.sh"];

function hostScopeDigest(releaseDir) {
  const hash = crypto.createHash("sha256");
  const visit = (relative) => {
    const absolute = path.join(releaseDir, relative);
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) { hash.update(`${relative}\0absent\0`); return; }
    if (stat.isDirectory()) { for (const name of fs.readdirSync(absolute).sort()) visit(path.posix.join(relative, name)); return; }
    hash.update(`${relative}\0`).update(stat.isSymbolicLink() ? fs.readlinkSync(absolute) : fs.readFileSync(absolute)).update("\0");
  };
  for (const relative of HOST_SCOPE_PATHS) visit(relative);
  return hash.digest("hex");
}

// Every refusal carries a fixed code: the Hub reports it, so a failed update says which check stopped it.
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

function preflightCandidate(sourceDir, payload, { identityPath = IDENTITY_PATH, previousReleasePath = null } = {}) {
  const values = parseProductionEnv(path.join(sourceDir, ".env"));
  if (values.get("NODE_ENV") !== "production" || String(values.get("DINODIA_PLATFORM_API_URL") || "").replace(/\/$/, "") !== "https://dinodia-platform-v2.vercel.app") refuse("CANDIDATE_ORIGIN_INCOMPATIBLE", "candidate production origin is incompatible");
  for (const forbidden of ["DINODIA_ADMIN_TOKEN", "DINODIA_HA_TOKEN", "DINODIA_PLATFORM_TOKEN", "DINODIA_PLATFORM_BOOTSTRAP_SECRET", "DINODIA_HA_PORT", "DINODIA_HUB_AGENT_PORT", "DINODIA_HA_HOST", "DINODIA_PLATFORM_HEARTBEAT_URL", "DINODIA_STATE_CHANGE_URL", "DINODIA_STATE_CHANGE_SECRET", "DINODIA_HA_USERNAME", "STAGE1_INTERNAL_OPERATOR_DAY_SESSION"]) if (values.has(forbidden)) refuse("CANDIDATE_FORBIDDEN_AUTHORITY", "candidate has forbidden compatibility authority");
  for (const required of ["DINODIA_APP_PUBLIC_KEYS", "DINODIA_OPERATOR_PUBLIC_KEY", "DINODIA_MANUFACTURING_ROOT_PUBLIC_KEYS"]) if (!String(values.get(required) || "").trim()) refuse("CANDIDATE_AUTH_INCOMPLETE", "candidate authentication configuration is incomplete");
  const packageJson = JSON.parse(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8"));
  if (!packageJson.version || packageJson.version === "0.5.0") refuse("CANDIDATE_VERSION_INVALID", "candidate package version is invalid");
  const dependencies = { ...(packageJson.dependencies || {}), ...(packageJson.optionalDependencies || {}) };
  const modulesRoot = path.join(sourceDir, "node_modules");
  if (!fs.statSync(modulesRoot, { throwIfNoEntry: false })?.isDirectory()) refuse("CANDIDATE_DEPENDENCIES_MISSING", "signed artifact is missing prebuilt runtime dependencies");
  for (const dependency of Object.keys(dependencies)) if (!fs.statSync(path.join(modulesRoot, dependency), { throwIfNoEntry: false })?.isDirectory()) refuse("CANDIDATE_DEPENDENCIES_MISSING", "signed artifact is missing a declared runtime dependency");
  const identity = JSON.parse(fs.readFileSync(path.join(identityPath, "identity.json"), "utf8"));
  if (!identity.serial || !Number.isInteger(Number(identity.generation)) || Number(identity.generation) < 1) refuse("HUB_IDENTITY_INCOMPLETE", "enrolled identity is incomplete");
  const buildId = packageSourceFingerprint(sourceDir);
  if (previousReleasePath && hostScopeDigest(sourceDir) !== hostScopeDigest(previousReleasePath)) {
    refuse("HOST_SCOPE_CHANGED", "candidate changes host-scope files that an OTA application update cannot apply");
  }
  if (buildId !== payload.releaseId || !Number.isSafeInteger(payload.minimumStoreSchemaVersion)
    || payload.minimumStoreSchemaVersion < 1 || payload.storeSchemaVersion !== NATIVE_AUTOMATION_STORE_VERSION
    || payload.minimumStoreSchemaVersion > NATIVE_AUTOMATION_STORE_VERSION) {
    refuse("CANDIDATE_IDENTITY_MISMATCH", "candidate build or store schema identity is incompatible");
  }
  return buildId;
}

const STORE_PREFLIGHT_SCRIPT = String.raw`
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const [candidateDir, storePath, expectedVersion, minimumVersion] = process.argv.slice(1);
(async () => {
  const source = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : null;
  const sourceVersion = source == null ? Number(expectedVersion) : Number(source.version);
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < Number(minimumVersion) || sourceVersion > Number(expectedVersion)) {
    throw new Error("STORE_SOURCE_VERSION_UNSUPPORTED");
  }
  const { Store } = require(path.join(candidateDir, "src", "store.js"));
  const store = new Store(storePath);
  if (Number(store.state?.version) !== Number(expectedVersion)) throw new Error("STORE_TARGET_VERSION_UNSUPPORTED");
  const before = source && {
    identitySerial: source.identity?.serial || "",
    setupState: source.setup?.state || "",
    areas: Object.keys(source.areas || {}).sort(),
    devices: Object.keys(source.devices || {}).sort(),
    aliases: Object.keys(source.aliases || {}).sort(),
  };
  await store.persist();
  const after = JSON.parse(fs.readFileSync(storePath, "utf8"));
  if (Number(after.version) !== Number(expectedVersion)) throw new Error("STORE_PERSISTED_VERSION_UNSUPPORTED");
  if (before && (before.identitySerial !== (after.identity?.serial || "")
    || before.setupState !== (after.setup?.state || "")
    || JSON.stringify(before.areas) !== JSON.stringify(Object.keys(after.areas || {}).sort())
    || JSON.stringify(before.devices) !== JSON.stringify(Object.keys(after.devices || {}).sort())
    || JSON.stringify(before.aliases) !== JSON.stringify(Object.keys(after.aliases || {}).sort()))) {
    throw new Error("STORE_CORE_DATA_CHANGED_DURING_PREFLIGHT");
  }
  process.stdout.write(JSON.stringify({ ok: true, version: after.version }));
})().catch((error) => { process.stderr.write(String(error && (error.code || error.message) || "FAILED").toUpperCase().replace(/[^A-Z0-9_]+/g, "_").slice(0, 60)); process.exitCode = 1; });
`;

// Proves the PREDECESSOR can read and re-persist a Store written by the
// candidate without losing a single recorded value. This is the gate that lets
// an application rollback leave the newest household data in place.
const PREDECESSOR_LOAD_SCRIPT = String.raw`
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const [releaseDir, storePath] = process.argv.slice(1);
const IGNORED = new Set(["updatedAt", "persistedAt", "lastPersistedAt"]);
function missing(before, after, trail, out) {
  if (out.length > 0) return;
  if (before === null || typeof before !== "object") {
    if (JSON.stringify(before) !== JSON.stringify(after)) out.push(trail);
    return;
  }
  if (after === null || typeof after !== "object" || Array.isArray(before) !== Array.isArray(after)) { out.push(trail); return; }
  for (const key of Object.keys(before)) {
    if (IGNORED.has(key)) continue;
    if (!(key in after)) { out.push(trail + "/" + key); return; }
    missing(before[key], after[key], trail + "/" + key, out);
    if (out.length > 0) return;
  }
}
(async () => {
  const before = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const { Store } = require(path.join(releaseDir, "src", "store.js"));
  const { NATIVE_AUTOMATION_STORE_VERSION } = require(path.join(releaseDir, "src", "automations", "constants.js"));
  if (!Number.isSafeInteger(Number(before.version)) || Number(before.version) > Number(NATIVE_AUTOMATION_STORE_VERSION)) throw new Error("PREDECESSOR_STORE_VERSION_UNSUPPORTED");
  const store = new Store(storePath);
  await store.persist();
  const after = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const lost = [];
  missing(before, after, "", lost);
  if (lost.length > 0) throw new Error("PREDECESSOR_WOULD_LOSE_DATA");
  process.stdout.write(JSON.stringify({ ok: true, version: Number(after.version) }));
})().catch((error) => { process.stderr.write(String(error && (error.code || error.message) || "PREDECESSOR_LOAD_FAILED").toUpperCase().replace(/[^A-Z0-9_]+/g, "_").slice(0, 60)); process.exitCode = 1; });
`;

// The Store reads (and must find) files that sit next to dinodia.json, above all the deletion security
// ledger: once a Home has recorded a deletion, a Store opened WITHOUT its ledger refuses to load
// (area_delete_ledger_missing). A disposable copy must therefore carry these companions too.
const STORE_COMPANION_SUFFIXES = Object.freeze([".deletion-ledger.json", ".alive.json", ".initialized", ".restore-pending", ".previous"]);
function copyStoreCompanions(storeFile, copyPath, owner = null) {
  for (const suffix of STORE_COMPANION_SUFFIXES) {
    const from = `${storeFile}${suffix}`;
    const stat = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) throw Object.assign(new Error("A Store companion file cannot be copied safely"), { code: "STORE_COMPANION_UNSAFE" });
    const to = `${copyPath}${suffix}`;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    if (owner) { fs.chownSync(to, owner.uid, owner.gid); fs.chmodSync(to, 0o600); }
  }
}
function childFailureCode(prefix, result) {
  const detail = String(result?.stderr || "").trim();
  if (result?.error) return `${prefix}_SPAWN_FAILED`;
  if (/^runuser:/m.test(detail)) return `${prefix}_RUNUSER_FAILED`;
  const code = /^[A-Z0-9_]{1,60}$/.test(detail) ? detail : "FAILED";
  return `${prefix}_${code}`.slice(0, 96);
}

function runAsOs(args, { scratch, runAsServiceUser, serviceUser, timeoutMs }) {
  return runAsServiceUser
    ? spawnSync("/usr/sbin/runuser", ["-u", serviceUser, "--", process.execPath, ...args], {
      encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin", HOME: scratch, LANG: "C" },
    })
    : spawnSync(process.execPath, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: scratch, LANG: "C" } });
}

/**
 * Copy the real Store, let the predecessor load+persist the copy, and require
 * that nothing the Store recorded is lost. Used both before activation (against
 * the candidate-written copy) and again at rollback time (against the live Store).
 */
function checkPredecessorLoadsStore({ previousReleasePath, storeFile, scratchRoot, serviceUser = "dinodia", runAsServiceUser = process.getuid?.() === 0, timeoutMs = 20_000 }) {
  if (!previousReleasePath || !path.isAbsolute(previousReleasePath)) return { ok: false };
  const sourceStat = fs.lstatSync(storeFile, { throwIfNoEntry: false });
  if (!sourceStat) return { ok: true, version: null };
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size > 64 * 1024 * 1024) return { ok: false };
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o711 });
  const scratch = fs.mkdtempSync(path.join(scratchRoot, "predecessor-store-"));
  const copyPath = path.join(scratch, "dinodia.json");
  try {
    fs.copyFileSync(storeFile, copyPath, fs.constants.COPYFILE_EXCL);
    let owner = null;
    if (runAsServiceUser) {
      const account = spawnSync("/usr/bin/id", ["-u", serviceUser], { encoding: "utf8", timeout: 2_000, env: { PATH: "/usr/bin:/bin", LANG: "C" } });
      const group = spawnSync("/usr/bin/id", ["-g", serviceUser], { encoding: "utf8", timeout: 2_000, env: { PATH: "/usr/bin:/bin", LANG: "C" } });
      if (account.status !== 0 || group.status !== 0) return { ok: false, code: "PREDECESSOR_ACCOUNT_UNAVAILABLE" };
      owner = { uid: Number(account.stdout.trim()), gid: Number(group.stdout.trim()) };
      fs.chownSync(scratch, owner.uid, owner.gid); fs.chmodSync(scratch, 0o700);
      fs.chownSync(copyPath, owner.uid, owner.gid); fs.chmodSync(copyPath, 0o600);
    }
    try { copyStoreCompanions(storeFile, copyPath, owner); } catch (error) { return { ok: false, code: error.code || "STORE_COMPANION_UNSAFE" }; }
    const result = runAsOs(["-e", PREDECESSOR_LOAD_SCRIPT, path.resolve(previousReleasePath), copyPath], { scratch, runAsServiceUser, serviceUser, timeoutMs });
    if (result.error || result.status !== 0 || !/^\{"ok":true,"version":\d+\}$/.test(result.stdout || "")) return { ok: false, code: childFailureCode("PREDECESSOR_CHECK", result) };
    return { ok: true, version: JSON.parse(result.stdout).version };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

/** Run the candidate Store migration against a disposable copy as the OS user. */
function preflightStoreCopy(candidateDir, dataFile, payload, {
  serviceUser = "dinodia", scratchRoot = path.join(path.dirname(dataFile), ".updater-preflight"),
  runAsServiceUser = process.getuid?.() === 0, timeoutMs = 20_000, previousReleasePath = null,
} = {}) {
  if (!path.isAbsolute(dataFile) || !Number.isSafeInteger(payload?.storeSchemaVersion)
    || !Number.isSafeInteger(payload?.minimumStoreSchemaVersion)) throw new Error("candidate store preflight inputs are invalid");
  const sourceStat = (() => {
    try { return fs.lstatSync(dataFile); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  })();
  if (sourceStat && (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size > 64 * 1024 * 1024)) {
    throw new Error("The durable OS store cannot be copied for compatibility preflight");
  }
  const source = sourceStat ? JSON.parse(fs.readFileSync(dataFile, "utf8")) : null;
  if (source && (!Number.isSafeInteger(Number(source.version))
    || Number(source.version) < payload.minimumStoreSchemaVersion
    || Number(source.version) > payload.storeSchemaVersion)) throw new Error("The current OS store is outside the signed compatibility range");
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o711 });
  const scratchRootStat = fs.lstatSync(scratchRoot);
  if (!scratchRootStat.isDirectory() || scratchRootStat.isSymbolicLink()
    || process.getuid?.() === 0 && scratchRootStat.uid !== 0
    || (scratchRootStat.mode & 0o022) !== 0) throw new Error("The disposable updater preflight directory is not protected");
  if (process.getuid?.() === 0) fs.chmodSync(scratchRoot, 0o711);
  const scratch = fs.mkdtempSync(path.join(scratchRoot, "candidate-store-"));
  const copyPath = path.join(scratch, "dinodia.json");
  try {
    if (sourceStat) fs.copyFileSync(dataFile, copyPath, fs.constants.COPYFILE_EXCL);
    let owner = null;
    if (runAsServiceUser) {
      const account = spawnSync("/usr/bin/id", ["-u", serviceUser], { encoding: "utf8", timeout: 2_000, env: { PATH: "/usr/bin:/bin", LANG: "C" } });
      const group = spawnSync("/usr/bin/id", ["-g", serviceUser], { encoding: "utf8", timeout: 2_000, env: { PATH: "/usr/bin:/bin", LANG: "C" } });
      if (account.status !== 0 || group.status !== 0) throw Object.assign(new Error("The OS service account is unavailable for store preflight"), { code: "STORE_PREFLIGHT_ACCOUNT_UNAVAILABLE" });
      owner = { uid: Number(account.stdout.trim()), gid: Number(group.stdout.trim()) };
      fs.chownSync(scratch, owner.uid, owner.gid); fs.chmodSync(scratch, 0o700);
      if (sourceStat) { fs.chownSync(copyPath, owner.uid, owner.gid); fs.chmodSync(copyPath, 0o600); }
    }
    if (sourceStat) copyStoreCompanions(dataFile, copyPath, owner);
    const args = ["-e", STORE_PREFLIGHT_SCRIPT, path.resolve(candidateDir), copyPath,
      String(payload.storeSchemaVersion), String(payload.minimumStoreSchemaVersion)];
    const result = runAsServiceUser
      ? spawnSync("/usr/sbin/runuser", ["-u", serviceUser, "--", process.execPath, ...args], {
        encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024,
        env: { PATH: "/usr/bin:/bin", HOME: scratch, LANG: "C" },
      })
      : spawnSync(process.execPath, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024,
        env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: scratch, LANG: "C" } });
    if (result.error || result.status !== 0 || !/^\{"ok":true,"version":\d+\}$/.test(result.stdout || "")) {
      throw Object.assign(new Error("Candidate store-schema compatibility preflight failed"), { code: childFailureCode("STORE_PREFLIGHT", result) });
    }
    if (previousReleasePath) {
      // The candidate has now persisted the copy. The predecessor must still read it
      // and lose nothing, otherwise the first OTA release could not be rolled back
      // without erasing household data.
      const back = checkPredecessorLoadsStore({ previousReleasePath, storeFile: copyPath, scratchRoot: path.join(scratch, "predecessor"), serviceUser, runAsServiceUser, timeoutMs });
      if (back.ok !== true) throw Object.assign(new Error("The predecessor cannot safely read the candidate's Store: rollback would not preserve household data"), { code: back.code || "PREDECESSOR_CHECK_FAILED" });
    }
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function requestMatches(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if (input.operation === "status") return Object.keys(input).length === 1;
  const keys = Object.keys(input).sort().join("\n");
  if (input.operation !== "apply" || (keys !== "envelope\noperation" && keys !== "authorization\nenvelope\noperation")) return false;
  if (Object.hasOwn(input, "authorization") && input.authorization !== "stage" && !Number.isSafeInteger(input.authorization)) return false;
  return Object.hasOwn(input, "envelope") && input.envelope && typeof input.envelope === "object"
    && !Array.isArray(input.envelope) && Object.keys(input.envelope).sort().join("\n") === "payload\nsignature";
}

function createUpdaterControlServer({ socketPath = SOCKET_PATH, executor, groupId = null, maxRequestBytes = MAX_REQUEST_BYTES, updaterReleaseId = null } = {}) {
  const updater = Object.freeze({ releaseId: typeof updaterReleaseId === "string" && UPDATER_RELEASE_ID.test(updaterReleaseId) ? updaterReleaseId : null, pid: process.pid });
  if (!executor || typeof executor.execute !== "function" || typeof executor.status !== "function") throw new TypeError("The updater control socket requires a fixed executor");
  const server = net.createServer((socket) => {
    socket.setTimeout(5_000, () => socket.destroy());
    let data = Buffer.alloc(0);
    let replied = false;
    const reply = (value) => {
      if (replied) return;
      replied = true;
      socket.end(`${JSON.stringify(value)}\n`);
    };
    socket.on("data", (chunk) => {
      if (replied) return socket.destroy();
      data = Buffer.concat([data, chunk]);
      if (data.length > maxRequestBytes) return reply({ ok: false, code: "REQUEST_TOO_LARGE" });
      const newline = data.indexOf(10);
      if (newline < 0) return;
      if (data.subarray(newline + 1).some((byte) => ![9, 10, 13, 32].includes(byte))) return reply({ ok: false, code: "INVALID_REQUEST" });
      let input;
      try { input = JSON.parse(data.subarray(0, newline).toString("utf8")); } catch { return reply({ ok: false, code: "INVALID_REQUEST" }); }
      if (!requestMatches(input)) return reply({ ok: false, code: "INVALID_REQUEST" });
      if (input.operation === "status") return reply({ ok: true, status: {
        ...executor.status(), trustState: executor.policy.enabled === true ? "ready" : "unprovisioned", updater,
      } });
      void executor.execute(input.envelope, { authorization: input.authorization }).then(reply, () => reply({ ok: false, code: "UPDATE_FAILED" }));
    });
    socket.on("error", () => {});
  });
  return server;
}

function fixedCommand(binary, args, { timeout = 15_000 } = {}) {
  const result = spawnSync(binary, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: "/root", LANG: "C" } });
  if (result.error || result.status !== 0) throw new Error("fixed updater service operation failed");
  return result.stdout || "";
}

function getDinodiaGroupId() {
  for (const line of fs.readFileSync("/etc/group", "utf8").split(/\r?\n/)) {
    const fields = line.split(":");
    if (fields[0] === "dinodia") return Number(fields[2]);
  }
  throw new Error("The Dinodia service group is unavailable");
}

function scheduleRecoveryRetry(executor, delayMs = 15_000) {
  const timer = setTimeout(async () => {
    let result = null;
    try { result = await executor.recoverInterruptedAttempt(); } catch {}
    if (!result || result.pending) scheduleRecoveryRetry(executor, delayMs);
  }, delayMs);
  return timer;
}

async function main() {
  if (process.getuid?.() !== 0) throw new Error("updater must run as root");
  const updaterReleaseId = runningUpdaterRelease();
  const policy = loadRootPolicy();
  const active = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(fs.realpathSync(CURRENT_LINK), "BUILD.json"), "utf8")); } catch { return null; }
  })();
  if (active?.mode !== "native-v2") throw new Error("the current Native V2 release identity is unavailable");
  const osEnvironment = parseProductionEnv(ENV_PATH);
  const dataDir = path.resolve(osEnvironment.get("DINODIA_DATA_DIR") || "/var/lib/dinodia-os");
  const dataFile = path.join(dataDir, "dinodia.json");
  const executor = new NativeReleaseExecutor({
    policy, releaseRoot: RELEASE_ROOT, currentLink: CURRENT_LINK, statePath: STATE_PATH, envPath: ENV_PATH, dataFile,
    updaterReleaseRoot: "/usr/lib/dinodia-os-updater/releases", updaterCurrentLink: "/usr/lib/dinodia-os-updater/current",
    serviceUser: "dinodia",
    preflight: (candidateDir, payload, context = {}) => preflightCandidate(candidateDir, payload, { previousReleasePath: context.previousReleasePath }),
    storePreflight: (candidateDir, payload, context = {}) => preflightStoreCopy(candidateDir, dataFile, payload, { serviceUser: "dinodia", previousReleasePath: context.previousReleasePath }),
    rollbackStoreCheck: async ({ previousReleasePath, dataFile: liveStore }) => checkPredecessorLoadsStore({
      previousReleasePath, storeFile: liveStore, scratchRoot: path.join(path.dirname(dataFile), ".updater-preflight"), serviceUser: "dinodia",
    }),
    provisionRuntime: async (releasePath, payload, { required } = {}) => {
      // Scratch is beside the updater's own state: the service account must not be able to reach it.
      const result = await provisionHiveRuntime({ releaseDir: releasePath, serviceUser: "dinodia", scratchRoot: path.join(path.dirname(STATE_PATH), "scratch"), required });
      if (result.reason) console.warn(`[updater] this Hub does not use Hive; release installed without its runtime (${result.reason})`);
    },
    hubSerial: () => {
      try { return String(JSON.parse(fs.readFileSync(path.join(IDENTITY_PATH, "identity.json"), "utf8")).serial || "") || null; } catch { return null; }
    },
    stabilityCheck: async () => {
      const out = fixedCommand("/bin/systemctl", ["show", "dinodia-os.service", "-p", "ActiveState", "-p", "SubState", "-p", "NRestarts"]);
      const values = Object.fromEntries(out.split("\n").filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
      return { ok: values.ActiveState === "active" && values.SubState === "running", restarts: Number(values.NRestarts || 0) };
    },
    // systemd allows the Hub up to TimeoutStopSec (90 s default) to exit; the Hub needs ~20 s. Wait longer than that.
    stopService: async () => fixedCommand("/bin/systemctl", ["stop", "dinodia-os.service"], { timeout: 120_000 }),
    startService: async () => fixedCommand("/bin/systemctl", ["start", "dinodia-os.service"], { timeout: 60_000 }),
    healthCheck: async (expectedBuildId) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2_000);
      try {
        const response = await fetch("http://127.0.0.1:8123/api/health", { signal: controller.signal, redirect: "error" });
        const body = await response.json();
        if (!response.ok || body.ok !== true || typeof body.version !== "string"
          || Number(body.storeSchemaVersion) !== policy.storeSchemaVersion || !body.integrations || typeof body.integrations !== "object") return { ok: false };
        const build = JSON.parse(fs.readFileSync(path.join(fs.realpathSync(CURRENT_LINK), "BUILD.json"), "utf8"));
        if (build.mode !== "native-v2" || build.buildId !== expectedBuildId
          || Number(build.storeSchemaVersion ?? body.storeSchemaVersion) !== policy.storeSchemaVersion) return { ok: false };
        return { ok: true, mode: "native-v2", buildId: build.buildId, hive: body.integrations.hive || null };
      } catch { return { ok: false }; }
      finally { clearTimeout(timeout); }
    },
  });
  // While a manual installer holds the lock, recovery changes nothing: serve status and retry.
  const recovered = await executor.recoverInterruptedAttempt();
  if (!recovered.ok) throw new Error("interrupted updater attempt could not be safely restored");
  if (recovered.pending) scheduleRecoveryRetry(executor);
  fs.mkdirSync(path.dirname(SOCKET_PATH), { recursive: true, mode: 0o755 });
  try {
    const stat = fs.lstatSync(SOCKET_PATH);
    if (!stat.isSocket()) throw new Error("refusing to replace a non-socket updater control path");
    const probe = net.createConnection(SOCKET_PATH);
    const alreadyActive = await new Promise((resolve) => {
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", () => resolve(false));
    });
    if (alreadyActive) throw new Error("another updater control service is already active");
    fs.unlinkSync(SOCKET_PATH);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const server = createUpdaterControlServer({ socketPath: SOCKET_PATH, executor, groupId: getDinodiaGroupId(), updaterReleaseId });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(SOCKET_PATH, resolve); });
  try {
    fs.chmodSync(SOCKET_PATH, 0o660);
    fs.chownSync(SOCKET_PATH, 0, getDinodiaGroupId());
  } catch {
    await new Promise((resolve) => server.close(resolve));
    try { fs.unlinkSync(SOCKET_PATH); } catch {}
    throw new Error("the updater control socket permissions are unavailable");
  }
  const stop = () => server.close(() => { try { fs.unlinkSync(SOCKET_PATH); } catch {} });
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (require.main === module) main().catch(() => { process.stderr.write("Dinodia updater service failed closed\n"); process.exitCode = 1; });

module.exports = { scheduleRecoveryRetry, runningUpdaterRelease, loadRootPolicy, packageSourceFingerprint, preflightCandidate, preflightStoreCopy, checkPredecessorLoadsStore, hostScopeDigest, HOST_SCOPE_PATHS, requestMatches, createUpdaterControlServer, disabledPolicy, MAX_REQUEST_BYTES };
