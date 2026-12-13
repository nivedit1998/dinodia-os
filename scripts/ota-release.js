#!/usr/bin/env node
"use strict";

/**
 * Dinodia Hub OTA release workstation tool (runs on the owner's Mac).
 *
 *   prepare   build a deterministic, immutable release artifact from a clean source tree
 *   sign      sign a reviewed manifest (test key file, or an external/hardware signer command)
 *   verify    independently re-verify manifest, artifact bytes and archive safety
 *   publish   upload artifact first, verify uploaded bytes, THEN publish the manifest record
 *   status    show the append-only, hash-chained release ledger
 *
 * Every mutating command is a dry run unless --execute is given. Production
 * publication is intentionally refused in this candidate (see docs/ota/ gates):
 * it needs the reviewed trust/hosting decision, an approved signer and a
 * matching approval record. No private key is ever read except through the
 * explicit --signer option, and keys are never copied anywhere.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { readWheelhouse, WHEELHOUSE_DIR, LOCK_FILE } = require("../src/updater/hiveRuntime");
const { TARGETS: HIVE_TARGETS } = require("./hive-wheelhouse");
const { canonicalJson, strictUtc, verifyReleaseManifest, verifyArtifactDigest, V2_ROLLBACK_POLICY, V2_STORE_COMPATIBILITY, APPROVED_MAX_MANIFEST_LIFETIME_MS } = require("../src/updater/releaseManifest");
const { safeArchivePath, extractSafeUstarGzipFile, sha256File } = require("../src/updater/executor");
const { packageSourceFingerprint, hostScopeDigest } = require("../src/updater/service");
const { NATIVE_AUTOMATION_STORE_VERSION } = require("../src/automations/constants");

const INCLUDE_ROOTS = ["src", "public", "scripts", "docker", "systemd", "docs", "hive-wheelhouse"];
const INCLUDE_FILES = ["Dockerfile", "docker-compose.yml", "package.json", "package-lock.json", ".env.example", "requirements-hive.in", "requirements-hive.lock", "THIRD_PARTY_NOTICES.md"];
const LEDGER_NAME = "ledger.jsonl";
const TEST_KEY_PREFIX = "TEST-";
const DEFAULT_WINDOW = "Europe/London@01:00-04:00";

class ToolError extends Error {}
const fail = (message) => { throw new ToolError(message); };

// ---- deterministic USTAR/gzip writer ---------------------------------------------------------------

function ustarHeader({ name, size = 0, type = "0", linkName = "", mode = 0o644 }) {
  const header = Buffer.alloc(512, 0);
  let prefix = "";
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) fail(`path too long for USTAR: ${name.slice(0, 60)}…`);
    prefix = name.slice(0, cut); base = name.slice(cut + 1);
  }
  const put = (offset, length, value) => { const buf = Buffer.from(String(value)); if (buf.length > length) fail(`tar field overflow for ${name}`); buf.copy(header, offset); };
  const octal = (value, width) => value.toString(8).padStart(width - 1, "0") + "\0";
  put(0, 100, base); put(100, 8, octal(mode, 8)); put(108, 8, octal(0, 8)); put(116, 8, octal(0, 8));
  put(124, 12, octal(size, 12)); put(136, 12, octal(0, 12)); // fixed mtime 0: reproducible bytes
  header.fill(32, 148, 156);
  put(156, 1, type); if (linkName) put(157, 100, linkName);
  put(257, 6, "ustar\0"); put(263, 2, "00"); if (prefix) put(345, 155, prefix);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

function collect(sourceDir, relative, out, forbidden) {
  const absolute = path.join(sourceDir, relative);
  const stat = fs.lstatSync(absolute);
  const clean = safeNameOrForbidden(relative, forbidden);
  if (!clean) return;
  if (stat.isDirectory()) {
    out.push({ name: `${relative}/`, type: "5", mode: 0o755 });
    for (const name of fs.readdirSync(absolute).sort()) collect(sourceDir, path.posix.join(relative, name), out, forbidden);
  } else if (stat.isSymbolicLink()) {
    out.push({ name: relative, type: "2", linkName: fs.readlinkSync(absolute), mode: 0o777 });
  } else if (stat.isFile()) {
    out.push({ name: relative, type: "0", file: absolute, size: stat.size, mode: stat.mode & 0o111 ? 0o755 : 0o644 });
  } else fail(`unsupported filesystem entry: ${relative}`);
}

function safeNameOrForbidden(relative, forbidden) {
  try { safeArchivePath(relative); return true; } catch (error) { forbidden.push(`${relative}: ${error.message}`); return false; }
}

/** Production dependency directories exactly as pinned by package-lock.json (no registry access). */
function productionModulePaths(sourceDir, { verifyInstalled = false, tolerate = false } = {}) {
  const lock = JSON.parse(fs.readFileSync(path.join(sourceDir, "package-lock.json"), "utf8"));
  const paths = [];
  const mismatches = [];
  const modules = verifyInstalled ? fs.realpathSync(path.join(sourceDir, "node_modules")) : null;
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!key.startsWith("node_modules/") || meta.dev === true) continue;
    paths.push(key);
    if (verifyInstalled) {
      // The tree we ship must be exactly what the reviewed lockfile pins (supply chain): a stale or
      // hand-edited node_modules would otherwise be signed as if it were the reviewed dependency set.
      try {
        const installed = JSON.parse(fs.readFileSync(path.join(modules, key.slice("node_modules/".length), "package.json"), "utf8"));
        if (installed.version !== meta.version) mismatches.push(`${key}: installed ${installed.version} but the lockfile pins ${meta.version}`);
      } catch { mismatches.push(`${key}: not installed or unreadable`); }
    }
  }
  if (mismatches.length && !tolerate) fail(`node_modules does not match package-lock.json (run \`npm ci --omit=dev\` in a clean checkout):\n  ${mismatches.slice(0, 10).join("\n  ")}`);
  paths.sort();
  paths.mismatches = mismatches;
  return paths;
}

function buildArtifact(sourceDir, { allowUnverifiedModules = false } = {}) {
  const forbidden = [];
  const entries = [];
  for (const root of INCLUDE_ROOTS) if (fs.existsSync(path.join(sourceDir, root))) collect(sourceDir, root, entries, forbidden);
  for (const file of INCLUDE_FILES) if (fs.existsSync(path.join(sourceDir, file))) collect(sourceDir, file, entries, forbidden);
  const modules = path.join(sourceDir, "node_modules");
  if (!fs.existsSync(modules)) fail("node_modules is missing: OTA artifacts ship prebuilt production dependencies (no installs on the Pi)");
  const realModules = fs.realpathSync(modules);
  entries.push({ name: "node_modules/", type: "5", mode: 0o755 });
  const seen = new Set();
  const modulePaths = productionModulePaths(sourceDir, { verifyInstalled: true, tolerate: allowUnverifiedModules });
  const modulesVerified = modulePaths.mismatches.length === 0;
  for (const modulePath of modulePaths) {
    const rel = modulePath;
    const abs = path.join(realModules, rel.slice("node_modules/".length));
    if (!fs.existsSync(abs)) fail(`locked production dependency is not installed: ${rel}`);
    // Parent directories (scoped names) first, in stable order.
    const parts = rel.split("/");
    for (let i = 2; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join("/");
      if (!seen.has(parent) && parent !== "node_modules") { seen.add(parent); entries.push({ name: `${parent}/`, type: "5", mode: 0o755 }); }
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    const nested = [];
    const stat = fs.lstatSync(abs);
    if (!stat.isDirectory()) fail(`dependency is not a directory: ${rel}`);
    collectModule(abs, rel, nested, forbidden);
    entries.push(...nested);
  }
  if (forbidden.length) fail(`refusing to build: archive would contain forbidden material (the Hub would reject the whole release):\n  ${forbidden.slice(0, 20).join("\n  ")}`);
  const unique = new Map();
  for (const entry of entries) unique.set(entry.name, entry);
  const ordered = [...unique.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chunks = [];
  let expanded = 0;
  for (const entry of ordered) {
    const header = ustarHeader(entry);
    chunks.push(header); expanded += 512;
    if (entry.type === "0") {
      const data = fs.readFileSync(entry.file);
      if (data.length !== entry.size) fail(`file changed while archiving: ${entry.name}`);
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad, 0));
      expanded += data.length + pad;
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  const bytes = zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
  return { bytes, entries: ordered.length, expandedBytes: expanded + 1024, modulesVerified };
}

function collectModule(absolute, relative, out, forbidden) {
  const stat = fs.lstatSync(absolute);
  if (!safeNameOrForbidden(relative, forbidden)) return;
  if (stat.isDirectory()) {
    if (path.basename(absolute) === "node_modules") return; // nested copies are listed separately by the lockfile
    out.push({ name: `${relative}/`, type: "5", mode: 0o755 });
    for (const name of fs.readdirSync(absolute).sort()) collectModule(path.join(absolute, name), path.posix.join(relative, name), out, forbidden);
  } else if (stat.isSymbolicLink()) {
    out.push({ name: relative, type: "2", linkName: fs.readlinkSync(absolute), mode: 0o777 });
  } else if (stat.isFile()) {
    out.push({ name: relative, type: "0", file: absolute, size: stat.size, mode: stat.mode & 0o111 ? 0o755 : 0o644 });
  }
}

// ---- helpers ---------------------------------------------------------------------------------------

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { _: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg.startsWith("--")) { options._.push(arg); continue; }
    const key = arg.slice(2);
    if (["execute", "allow-dirty", "allow-unverified-modules", "json", "external-approved"].includes(key)) { options[key] = true; continue; }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`--${key} needs a value`);
    index += 1;
    if (["hub", "allowed-host"].includes(key)) (options[key] ||= []).push(value); else options[key] = value;
  }
  return { command, options };
}

const need = (options, name) => options[name] ?? fail(`--${name} is required`);
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeNew = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data, { flag: "wx", mode: 0o644 }); };

function ledgerAppend(dir, entry) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, LEDGER_NAME);
  let previous = "0".repeat(64);
  if (fs.existsSync(file)) {
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    if (lines.length) previous = JSON.parse(lines.at(-1)).hash;
  }
  const body = { at: new Date().toISOString(), actor: os.userInfo().username, ...entry, previous };
  const record = { ...body, hash: sha256(canonicalJson(body)) };
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o644 });
  return record;
}

function ledgerRead(dir) {
  const file = path.join(dir, LEDGER_NAME);
  if (!fs.existsSync(file)) return { entries: [], intact: true };
  let previous = "0".repeat(64);
  let intact = true;
  const entries = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  for (const entry of entries) {
    const { hash, ...body } = entry;
    if (entry.previous !== previous || sha256(canonicalJson(body)) !== hash) intact = false;
    previous = hash;
  }
  return { entries, intact };
}

function loadPublicKey(file) {
  const text = fs.readFileSync(file, "utf8");
  if (text.includes("PRIVATE KEY")) fail("a public key file is required here; a private key was supplied");
  const key = crypto.createPublicKey(text);
  if (key.asymmetricKeyType !== "ed25519") fail("release trust requires an Ed25519 public key");
  return key;
}

/** The Hive wheels a release carries, verified against its lockfile; null when it carries none. */
function packagedHiveRuntime(sourceDir) {
  if (!fs.existsSync(path.join(sourceDir, LOCK_FILE)) || !fs.existsSync(path.join(sourceDir, WHEELHOUSE_DIR))) return null;
  const targets = Object.keys(HIVE_TARGETS);
  for (const name of fs.readdirSync(path.join(sourceDir, WHEELHOUSE_DIR))) if (!targets.includes(name)) fail(`unexpected entry in ${WHEELHOUSE_DIR}: ${name}`);
  try {
    return { targets: targets.map((target) => { const house = readWheelhouse(sourceDir, target); return { target, wheels: house.wheels.length, bytes: house.bytes }; }) };
  } catch (error) { return fail(`Hive wheelhouse is not usable: ${error.code || error.message}`); }
}

// ---- commands --------------------------------------------------------------------------------------

function keygenTest(options) {
  const out = need(options, "out");
  const keyId = `${TEST_KEY_PREFIX}${crypto.randomBytes(4).toString("hex")}`;
  if (!options["execute"]) return { dryRun: true, wouldCreate: [`${out}/${keyId}.private.pem`, `${out}/${keyId}.public.pem`], note: "disposable TEST key only; never trust it on a real Hub" };
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(out, `${keyId}.private.pem`), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  fs.writeFileSync(path.join(out, `${keyId}.public.pem`), publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644, flag: "wx" });
  return { keyId, publicKey: path.join(out, `${keyId}.public.pem`), fingerprint: sha256(publicKey.export({ type: "spki", format: "der" })), testKey: true };
}

function prepare(options) {
  const source = path.resolve(need(options, "source"));
  const out = path.resolve(need(options, "out"));
  const version = need(options, "version");
  const sequence = Number(need(options, "sequence"));
  const commit = need(options, "source-commit");
  if (!Number.isSafeInteger(sequence) || sequence < 1) fail("--sequence must be a positive integer");
  if (!/^[a-f0-9]{40}$/.test(commit)) fail("--source-commit must be a full 40-character commit id");
  const pkg = readJson(path.join(source, "package.json"));
  if (pkg.version !== version) fail(`package.json version ${pkg.version} does not match --version ${version}`);
  if (!options["allow-dirty"]) {
    const head = spawnSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" });
    const dirty = spawnSync("git", ["-C", source, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" });
    if (head.status !== 0 || head.stdout.trim() !== commit) fail("the source tree HEAD is not the stated --source-commit");
    if (dirty.stdout.trim()) fail("the source tree has uncommitted changes; build releases only from a clean, committed tree");
  }
  const releaseId = packageSourceFingerprint(source);
  const hiveRuntime = packagedHiveRuntime(source);
  const { bytes, entries, expandedBytes, modulesVerified } = buildArtifact(source, { allowUnverifiedModules: options["allow-unverified-modules"] === true });
  const digest = sha256(bytes);
  const record = {
    schema: "dinodia.ota.release-record.v1", releaseId, releaseVersion: version, sequence, sourceCommit: commit,
    artifactSha256: digest, artifactSize: bytes.length, entries, expandedBytes, modulesVerified, hiveRuntime,
    storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, hostScopeDigest: hostScopeDigest(source),
    minimumPredecessorVersion: options["predecessor-min"] || null, maximumPredecessorVersion: options["predecessor-max"] || null,
  };
  if (!options.execute) return { dryRun: true, record };
  const artifactPath = path.join(out, "artifact.tar.gz");
  writeNew(artifactPath, bytes);
  writeNew(path.join(out, "release-record.json"), `${JSON.stringify(record, null, 2)}\n`);
  writeNew(path.join(out, "SHA256SUMS"), `${digest}  artifact.tar.gz\n`);
  ledgerAppend(out, { event: "PREPARED", releaseId, releaseVersion: version, sequence, artifactSha256: digest, sourceCommit: commit });
  return { artifactPath, record };
}

function externalSign(command, bytes) {
  // `external:["/abs/path/prog","arg",...]` (JSON, safe for paths with spaces) or a plain space-separated command.
  let parts;
  if (command.startsWith("[")) {
    try { parts = JSON.parse(command); } catch { fail("--signer external:[...] must be a JSON array of strings"); }
    if (!Array.isArray(parts) || !parts.length || parts.some((part) => typeof part !== "string")) fail("--signer external:[...] must be a JSON array of strings");
  } else parts = command.split(" ").filter(Boolean);
  const [binary, ...args] = parts;
  // stdin carries the exact canonical bytes; stdout is the signature only; the token's PIN and touch
  // prompts use the terminal directly, so stderr is passed through to the operator.
  const result = spawnSync(binary, args, { input: bytes, stdio: ["pipe", "pipe", "inherit"], encoding: "utf8", timeout: 180_000, maxBuffer: 4096,
    env: { PATH: process.env.PATH, LANG: "C", HOME: process.env.HOME || "" } });
  if (result.error || result.status !== 0) fail("the external signer failed or was cancelled");
  const signature = String(result.stdout || "").trim();
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) fail("the external signer did not return one raw 64-byte Ed25519 signature (base64url)");
  return signature;
}

const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MIN_REMAINING_MS = 60 * 60 * 1000;

function approvedHostOption(options) {
  const host = need(options, "approved-host");
  if (typeof host !== "string" || !HOST_PATTERN.test(host) || !/[a-z]/.test(host.split(".").at(-1))) fail("--approved-host must be the exact lowercase release hostname approved for this Hub trust policy (no scheme, port or path)");
  return host;
}

/**
 * Checks applied to EVERY draft before it is shown or signed: a new draft, a reused draft and the
 * draft loaded by --execute. The draft file is plain JSON on disk, so it is never trusted as-is.
 */
function checkDraft(payload, { keyId, approvedHost, now }) {
  if (!payload || typeof payload !== "object") fail("the reviewed draft is not a manifest payload");
  if (payload.signingKeyId !== keyId) fail("--key-id differs from the reviewed draft");
  if (!strictUtc(payload.releasedAt) || !strictUtc(payload.expiresAt) || !strictUtc(payload.activation?.notBefore)) fail("the draft's releasedAt, expiresAt and activation.notBefore must be exact UTC timestamps");
  const releasedAt = Date.parse(payload.releasedAt); const expiresAt = Date.parse(payload.expiresAt); const notBefore = Date.parse(payload.activation.notBefore);
  const lifetime = expiresAt - releasedAt;
  if (!(lifetime > 0)) fail("the draft's offer lifetime must be positive (expiresAt after releasedAt)");
  if (lifetime > APPROVED_MAX_MANIFEST_LIFETIME_MS) fail(`the draft's offer lifetime is ${(lifetime / 3600_000).toFixed(2)} h; the approved maximum is 72 h`);
  if (releasedAt > now + 5 * 60 * 1000) fail("the draft's releasedAt is in the future");
  if (expiresAt - now < MIN_REMAINING_MS) fail("the reviewed draft expires within an hour; prepare a new attempt id and review it again");
  if (notBefore < releasedAt || notBefore >= expiresAt) fail("the draft's activation.notBefore must fall inside its validity");
  let url;
  try { url = new URL(payload.artifactUrl); } catch { fail("the draft's artifactUrl is not a valid URL"); }
  const expectedTail = `/${payload.artifactSha256}.tar.gz`;
  if (url.protocol !== "https:" || url.hostname !== approvedHost || url.port || url.username || url.password || url.search || url.hash
    || !url.pathname.endsWith(expectedTail) || url.pathname.includes("\\") || url.pathname.split("/").some((part) => part === "." || part === "..")
    || url.href !== payload.artifactUrl) {
    fail(`the artifact URL ${JSON.stringify(payload.artifactUrl)} is not an exact https://${approvedHost}/…${expectedTail} URL on the approved release host`);
  }
  return { lifetime, url: url.href };
}

function sign(options) {
  const outDir = path.resolve(need(options, "out"));
  const attemptId = need(options, "attempt-id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(attemptId)) fail("--attempt-id must be 1-96 letters, digits, dot, dash or underscore");
  const draftPath = path.join(outDir, `draft.${attemptId}.json`);
  const keyId = need(options, "key-id");
  const signer = need(options, "signer");
  const publicKey = loadPublicKey(need(options, "public-key"));
  const approvedHost = approvedHostOption(options);
  if (!keyId.startsWith(TEST_KEY_PREFIX) && !options["external-approved"] && signer.startsWith("file:")) fail("a file-based signer is allowed only for TEST- keys; production signing must use an external/hardware signer");
  let payload;
  if (!options.execute) {
    // DRY RUN: build the exact payload once and freeze it as a draft. The approver reviews this
    // summary; --execute later signs THESE bytes (never a re-built payload with new timestamps).
    const record = readJson(need(options, "release-record"));
    if (record.modulesVerified !== true && !keyId.startsWith(TEST_KEY_PREFIX)) fail("this release was prepared from a node_modules tree that does not match package-lock.json; only TEST keys may sign it");
    if (!record.hiveRuntime && !keyId.startsWith(TEST_KEY_PREFIX)) fail("this release carries no Hive wheelhouse (run scripts/hive-wheelhouse.js before prepare); only TEST keys may sign it");
    const hubs = options.hub || fail("--hub SERIAL is required (explicit allowlist; no wildcard cohorts)");
    if (new Set(hubs).size !== hubs.length) fail("each --hub may appear once");
    // A wave of more than one Hub needs the approver to state its exact size (D29 pilot: one Hub).
    const approvedWave = options["approve-wave-size"] === undefined ? 1 : Number(options["approve-wave-size"]);
    if (!Number.isSafeInteger(approvedWave) || approvedWave < 1 || approvedWave > 100) fail("--approve-wave-size must be 1-100");
    if (hubs.length !== approvedWave) fail(`this wave lists ${hubs.length} Hub(s); pass --approve-wave-size ${hubs.length} to confirm (the D29 pilot targets exactly one Hub)`);
    const hoursText = String(options["expires-in-hours"] ?? "24");
    const hours = /^\d{1,2}(\.\d{1,2})?$/.test(hoursText) ? Number(hoursText) : NaN;
    if (!(hours >= 2 && hours * 3600_000 <= APPROVED_MAX_MANIFEST_LIFETIME_MS)) fail("--expires-in-hours must be a number of hours between 2 and 72 (D29: 24 by default, 72 at most)");
    const windowSpec = options.window || DEFAULT_WINDOW;
    const window = windowSpec === "none" ? null : (() => {
      const match = /^([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)@(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(windowSpec);
      if (!match) fail("--window must look like Europe/London@01:00-04:00 or none");
      return { timeZone: match[1], startMinute: Number(match[2]) * 60 + Number(match[3]), endMinute: Number(match[4]) * 60 + Number(match[5]) };
    })();
    const now = Date.now();
    const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
    const base = need(options, "artifact-base-url").replace(/\/$/, "");
    const releasedMs = Math.floor((now - 60_000) / 1000) * 1000;
    payload = {
      version: 2, releaseId: record.releaseId, releaseVersion: record.releaseVersion, channel: "stable", targetArch: "aarch64",
      minimumApiVersion: 2, apiVersion: 2, minimumStoreSchemaVersion: record.storeSchemaVersion, storeSchemaVersion: record.storeSchemaVersion,
      artifactUrl: `${base}/${record.artifactSha256}.tar.gz`, artifactSha256: record.artifactSha256, artifactSize: record.artifactSize,
      signingKeyId: keyId, releasedAt: iso(releasedMs), expiresAt: iso(releasedMs + Math.round(hours * 3600) * 1000),
      rollbackPolicy: V2_ROLLBACK_POLICY, attemptId,
      sequence: record.sequence, sourceCommit: record.sourceCommit, targetHubSerials: hubs,
      minimumPredecessorVersion: need(options, "predecessor-min"), maximumPredecessorVersion: need(options, "predecessor-max"),
      storeWriteCompatibility: V2_STORE_COMPATIBILITY,
      activation: { notBefore: options["not-before"] || iso(now), jitterSeconds: Number(options["jitter-seconds"] || 0), window },
    };
    // Re-running the dry run for the same attempt shows the frozen draft again, but only if nothing
    // except its timestamps would change; any other difference needs a new attempt id.
    // The lifetime and any explicit --not-before are part of what was reviewed, so they must match too.
    checkDraft(payload, { keyId, approvedHost, now });
    if (fs.existsSync(draftPath)) {
      if (fs.existsSync(path.join(outDir, `manifest.${attemptId}.json`))) fail(`attempt ${attemptId} is already signed; use a new --attempt-id`);
      const existing = readJson(draftPath);
      const strip = (value) => canonicalJson({ ...value, releasedAt: null, expiresAt: null, activation: { ...value.activation, notBefore: null },
        lifetimeMs: Date.parse(value.expiresAt) - Date.parse(value.releasedAt) });
      if (strip(existing) !== strip(payload)) fail(`a different draft already exists for attempt ${attemptId}; use a new --attempt-id`);
      if (options["not-before"] && existing.activation?.notBefore !== options["not-before"]) fail(`a different draft already exists for attempt ${attemptId}; use a new --attempt-id`);
      payload = existing;
    } else writeNew(draftPath, `${JSON.stringify(payload, null, 2)}\n`);
  } else {
    try { payload = readJson(draftPath); } catch { fail(`no reviewed draft at ${draftPath}: run the same sign command WITHOUT --execute first`); }
  }
  // Re-checked here for every path, including --execute: a draft edited on disk after review is refused.
  const checked = checkDraft(payload, { keyId, approvedHost, now: Date.now() });
  const canonical = Buffer.from(canonicalJson(payload), "utf8");
  const manifestDigest = sha256(canonical);
  const window = payload.activation?.window;
  const hhmm = (minutes) => `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  // What the approver must see before anything is signed: exact Hubs, release and window.
  const approvalSummary = {
    targetHubs: payload.targetHubSerials, waveSize: payload.targetHubSerials.length, releaseId: payload.releaseId, releaseVersion: payload.releaseVersion, sequence: payload.sequence,
    sourceCommit: payload.sourceCommit, artifactUrl: checked.url, approvedArtifactHost: approvedHost, artifactSha256: payload.artifactSha256, artifactSize: payload.artifactSize,
    installWindow: window ? `${window.timeZone} ${hhmm(window.startMinute)}-${hhmm(window.endMinute)}` : "ANY TIME (no window)",
    notBefore: payload.activation.notBefore, offerValidFrom: payload.releasedAt, offerValidUntil: payload.expiresAt, offerLifetimeHours: Math.round(checked.lifetime / 36_000) / 100, signingKeyId: keyId, manifestDigest,
  };
  if (!options.execute) return { dryRun: true, draft: draftPath, approvalSummary, next: "re-run the same command with --execute --confirm-manifest-digest <manifestDigest above>; touch the token when asked" };
  if (options["confirm-manifest-digest"] !== manifestDigest) fail("--confirm-manifest-digest must equal the manifestDigest shown by the dry run (a manifest is signed only after its exact Hubs, release and window were shown)");
  let signature;
  if (signer.startsWith("file:")) {
    const privateKey = crypto.createPrivateKey(fs.readFileSync(signer.slice(5), "utf8"));
    signature = crypto.sign(null, canonical, privateKey).toString("base64url");
  } else if (signer.startsWith("external:")) signature = externalSign(signer.slice(9), canonical);
  else fail("--signer must be file:PATH (test keys) or external:COMMAND");
  if (!crypto.verify(null, canonical, publicKey, Buffer.from(signature, "base64url"))) fail("the produced signature does not verify against the stated public key");
  const manifest = { payload, signature };
  writeNew(path.join(outDir, `manifest.${attemptId}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  ledgerAppend(outDir, { event: "SIGNED", releaseId: payload.releaseId, attemptId, manifestDigest, signingKeyId: keyId, targetHubSerials: payload.targetHubSerials, testKey: keyId.startsWith(TEST_KEY_PREFIX) });
  return { manifestPath: path.join(outDir, `manifest.${attemptId}.json`), manifestDigest, approvalSummary };
}

/** Independent re-check of a built artifact's dependency tree against the lockfile inside it. */
function checkPackagedDependencies(extractedDir) {
  const lock = readJson(path.join(extractedDir, "package-lock.json"));
  const expected = new Map();
  for (const [key, meta] of Object.entries(lock.packages || {})) if (key.startsWith("node_modules/") && meta.dev !== true) expected.set(key, meta.version);
  const found = new Map();
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name); const here = `${rel}/${name}`;
      if (name === "node_modules" || (name.startsWith("@") && fs.statSync(abs).isDirectory() && !fs.existsSync(path.join(abs, "package.json")))) { walk(abs, here); continue; }
      if (rel.endsWith("node_modules") || rel.split("/").at(-1).startsWith("@")) {
        if (fs.existsSync(path.join(abs, "package.json"))) { found.set(here, readJson(path.join(abs, "package.json")).version); const nested = path.join(abs, "node_modules"); if (fs.existsSync(nested)) walk(nested, `${here}/node_modules`); }
      }
    }
  };
  walk(path.join(extractedDir, "node_modules"), "node_modules");
  const problems = [];
  for (const [key, version] of expected) if (found.get(key) !== version) problems.push(`${key}: packaged ${found.get(key) ?? "MISSING"} but the lockfile pins ${version}`);
  for (const key of found.keys()) if (!expected.has(key)) problems.push(`${key}: packaged but not a locked production dependency`);
  return { packages: expected.size, problems };
}

async function verify(options) {
  const manifest = readJson(need(options, "manifest"));
  const artifactPath = need(options, "artifact");
  const publicKey = loadPublicKey(need(options, "public-key"));
  const hub = need(options, "hub-serial");
  const policy = {
    enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION,
    signingKeyId: manifest.payload?.signingKeyId, releaseSigningPublicKey: publicKey, allowedArtifactHosts: options["allowed-host"] || fail("--allowed-host is required"),
    maxManifestLifetimeMs: APPROVED_MAX_MANIFEST_LIFETIME_MS,
  };
  const verified = verifyReleaseManifest(manifest, policy, {
    now: Date.now(), requireVersion: 2, hubSerial: hub, sequenceFloor: 0,
    activeRelease: { releaseId: "predecessor", releaseVersion: options["predecessor-version"] || manifest.payload?.minimumPredecessorVersion, manifestDigest: null },
  });
  if (!verified.ok) fail(`manifest verification failed: ${verified.code}`);
  const bytes = fs.readFileSync(artifactPath);
  if (!verifyArtifactDigest(bytes, manifest.payload.artifactSha256) || bytes.length !== manifest.payload.artifactSize) fail("artifact bytes do not match the signed digest and size");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-ota-verify-"));
  let verifiedDependencies = 0;
  let hiveRuntime = null;
  try {
    const extracted = path.join(tmp, "x");
    await extractSafeUstarGzipFile(artifactPath, extracted);
    const rebuilt = packageSourceFingerprint(extracted);
    if (rebuilt !== manifest.payload.releaseId) fail("the artifact's source fingerprint does not match the signed release identity");
    const pkg = readJson(path.join(extracted, "package.json"));
    if (pkg.version !== manifest.payload.releaseVersion) fail("package.json version does not match the signed release version");
    const dependencies = checkPackagedDependencies(extracted);
    if (dependencies.problems.length) fail(`packaged dependencies do not match the lockfile:\n  ${dependencies.problems.slice(0, 10).join("\n  ")}`);
    verifiedDependencies = dependencies.packages;
    hiveRuntime = packagedHiveRuntime(extracted);
    if (!hiveRuntime && !String(manifest.payload.signingKeyId).startsWith(TEST_KEY_PREFIX)) fail("the artifact carries no Hive wheelhouse");
    if (options["predecessor-source"] && hostScopeDigest(extracted) !== hostScopeDigest(path.resolve(options["predecessor-source"]))) fail("host-scope files differ from the predecessor: not OTA-eligible");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const result = { ok: true, manifestDigest: verified.manifestDigest, artifactSha256: manifest.payload.artifactSha256, releaseId: manifest.payload.releaseId, sequence: manifest.payload.sequence, hubs: manifest.payload.targetHubSerials, packagedDependenciesVerified: verifiedDependencies, hiveRuntime };
  if (options.ledger) ledgerAppend(path.resolve(options.ledger), { event: "VERIFIED", releaseId: result.releaseId, attemptId: manifest.payload.attemptId, manifestDigest: result.manifestDigest, artifactSha256: result.artifactSha256 });
  return result;
}

async function publishR2(options, manifest, bytes, digest) {
  const target = need(options, "target");
  const live = options.env === "production";
  if (live && process.env.OTA_PRODUCTION_PUBLISH_APPROVED !== manifest.payload.artifactSha256) fail("live publication needs the owner's explicit approval for THIS digest: set OTA_PRODUCTION_PUBLISH_APPROVED=<artifactSha256> only after gate 3 is approved");
  const loopback = options.env === "disposable-s3";
  const urlPath = new URL(manifest.payload.artifactUrl).pathname;
  if (!urlPath.endsWith(`/${digest}.tar.gz`)) fail("the signed artifact URL is not digest-addressed");
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const plan = { blob: `blobs/${digest}.tar.gz`, record: `manifests/${manifest.payload.releaseId}.${manifest.payload.attemptId}.json` };
  if (!options.execute) return { dryRun: true, ...plan, target: target.replace(/@.*/, "@<endpoint>") };
  const s3 = require("./ota-s3");
  const common = { target, credentials: s3.credentialsFromEnv(), allowInsecureLoopback: loopback };
  const blob = await s3.putImmutable({ ...common, key: plan.blob, bytes, contentType: "application/gzip", cacheControl: "public, max-age=31536000, immutable" });
  const record = await s3.putImmutable({ ...common, key: plan.record, bytes: manifestBytes, contentType: "application/json", cacheControl: "no-store" });
  if (options.ledger) ledgerAppend(path.resolve(options.ledger), { event: "PUBLISHED", releaseId: manifest.payload.releaseId, attemptId: manifest.payload.attemptId, artifactSha256: digest, target: options.env });
  return { published: true, blob, record, blobKey: plan.blob, recordKey: plan.record };
}

function publish(options) {
  const env = need(options, "env");
  if (!["disposable", "disposable-s3", "production"].includes(env)) fail("--env must be disposable, disposable-s3 or production");
  const target = need(options, "target");
  if (target.startsWith("r2:")) {
    const manifest = readJson(need(options, "manifest"));
    const bytes = fs.readFileSync(need(options, "artifact"));
    const digest = sha256(bytes);
    if (digest !== manifest.payload.artifactSha256) fail("artifact digest differs from the signed manifest: approval and artifact must bind to the same digest");
    return publishR2(options, manifest, bytes, digest);
  }
  if (env !== "disposable") fail("Production publication is gated: only an r2: target with explicit per-digest owner approval can publish live");
  if (!target.startsWith("dir:")) fail("unsupported target");
  const root = path.resolve(target.slice(4));
  const manifestFile = need(options, "manifest");
  const manifest = readJson(manifestFile);
  const artifactPath = need(options, "artifact");
  const bytes = fs.readFileSync(artifactPath);
  const digest = sha256(bytes);
  if (digest !== manifest.payload.artifactSha256) fail("artifact digest differs from the signed manifest: approval and artifact must bind to the same digest");
  const urlPath = new URL(manifest.payload.artifactUrl).pathname;
  if (!urlPath.endsWith(`/${digest}.tar.gz`)) fail("the signed artifact URL is not digest-addressed");
  const blob = path.join(root, "blobs", `${digest}.tar.gz`);
  const record = path.join(root, "manifests", `${manifest.payload.releaseId}.${manifest.payload.attemptId}.json`);
  const plan = { blob, record, uploadNeeded: !fs.existsSync(blob), manifestNeeded: !fs.existsSync(record) };
  if (!options.execute) return { dryRun: true, ...plan };
  if (fs.existsSync(blob)) {
    if (sha256File(blob) !== digest) fail("an object already exists at this digest with different bytes; refusing to replace it");
  } else {
    fs.mkdirSync(path.dirname(blob), { recursive: true });
    const temporary = `${blob}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o644 });
    fs.renameSync(temporary, blob);
  }
  if (sha256File(blob) !== digest) fail("uploaded bytes failed read-back verification; the release record was NOT published");
  if (fs.existsSync(record)) {
    if (sha256(fs.readFileSync(record)) !== sha256(fs.readFileSync(manifestFile))) fail("a different release record already exists for this attempt; refusing to replace it");
  } else {
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.copyFileSync(manifestFile, record, fs.constants.COPYFILE_EXCL);
  }
  if (options.ledger) ledgerAppend(path.resolve(options.ledger), { event: "PUBLISHED", releaseId: manifest.payload.releaseId, attemptId: manifest.payload.attemptId, artifactSha256: digest, target: "disposable" });
  return { published: true, ...plan, uploadNeeded: false, manifestNeeded: false };
}

function status(options) {
  const { entries, intact } = ledgerRead(path.resolve(need(options, "ledger")));
  const releases = new Map();
  for (const entry of entries) {
    const key = `${entry.releaseId}${entry.attemptId ? `#${entry.attemptId}` : ""}`;
    releases.set(key, { ...(releases.get(key) || {}), releaseId: entry.releaseId, attemptId: entry.attemptId || releases.get(key)?.attemptId, last: entry.event, at: entry.at, actor: entry.actor, hubs: entry.targetHubSerials || releases.get(key)?.hubs, artifactSha256: entry.artifactSha256 || releases.get(key)?.artifactSha256 });
  }
  return { ledgerIntact: intact, entries: entries.length, releases: [...releases.values()] };
}

async function main(argv) {
  const { command, options } = parseArgs(argv);
  const commands = { "keygen-test": keygenTest, prepare, sign, verify, publish, status };
  if (!commands[command]) fail("usage: ota-release.js keygen-test|prepare|sign|verify|publish|status [options]  (mutations are dry runs unless --execute)");
  return commands[command](options);
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => { process.stdout.write(`${JSON.stringify(result, null, 2)}\n`); },
    (error) => { process.stderr.write(`ota-release stopped safely: ${error.message}\n`); process.exitCode = error instanceof ToolError ? 2 : 1; });
}

module.exports = { main, parseArgs, checkPackagedDependencies, buildArtifact, ledgerRead, ledgerAppend, productionModulePaths, TEST_KEY_PREFIX };
