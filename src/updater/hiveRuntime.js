"use strict";

// The Hive adapter needs a release-local Python environment (.venv-hive). An OTA release carries the
// pinned wheels inside its signed artifact; this module builds the environment OFFLINE, at the release's
// final path, as the service account, before anything is switched. Nothing is copied from a predecessor
// and nothing is moved afterwards (venv scripts contain absolute paths).
//
// Layout inside a release:  hive-wheelhouse/<target>/manifest.json + short-named wheel files
// (wheel names exceed the archive format's 100-character limit, so the manifest keeps the real names).

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

/** spawnSync's result shape without blocking the updater: its status socket must keep answering. */
function runAsync(command, args, { timeout = 60_000, maxBuffer = 1024 * 1024, input, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true }); }
    catch (error) { return resolve({ status: null, stdout: "", stderr: "", error }); }
    let stdout = ""; let failure = null; let done = false;
    const kill = (reason) => { failure = failure || new Error(reason); try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } };
    const timer = setTimeout(() => kill("timed out"), timeout);
    const finish = (status, error) => { if (done) return; done = true; clearTimeout(timer); resolve({ status, stdout, stderr: "", error: error || failure || undefined }); };
    child.stdout.on("data", (chunk) => { stdout += chunk; if (stdout.length > maxBuffer) kill("output limit"); });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code));
    child.stdin.end(input || "");
  });
}

const WHEELHOUSE_DIR = "hive-wheelhouse";
const LOCK_FILE = "requirements-hive.lock";
const VENV_DIR = ".venv-hive";
const WHEEL_NAME = /^[A-Za-z0-9_.+-]{1,200}\.whl$/;
const STORED_NAME = /^w\d{1,3}\.whl$/;
const MAX_WHEELS = 100;
const MAX_WHEELHOUSE_BYTES = 200 * 1024 * 1024;

const fail = (code, message) => { throw Object.assign(new Error(message || code), { code }); };
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function lockHashes(lockText) {
  return new Set([...String(lockText).matchAll(/--hash=sha256:([a-f0-9]{64})/g)].map((match) => match[1]));
}

/** The wheel target of an interpreter, e.g. cp313-aarch64. */
function detectTarget({ python = "python3", run = spawnSync } = {}) {
  const probe = run(python, ["-c", "import sys,platform;print(sys.implementation.name, sys.version_info[0], sys.version_info[1], platform.machine())"],
    { encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C" } });
  const match = /^cpython (\d) (\d{1,2}) ([A-Za-z0-9_]{1,16})\s*$/.exec(probe?.stdout || "");
  if (probe?.error || probe?.status !== 0 || !match) fail("HIVE_PYTHON_UNAVAILABLE", "A supported Python interpreter is not available");
  return `cp${match[1]}${match[2]}-${match[3] === "arm64" ? "aarch64" : match[3]}`;
}

/** Check the packaged wheels against their manifest AND the reviewed lockfile. */
function readWheelhouse(releaseDir, target) {
  const root = path.join(releaseDir, WHEELHOUSE_DIR);
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) fail("HIVE_WHEELHOUSE_MISSING", "The release does not carry the Hive wheels");
  const directory = path.join(root, target);
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) fail("HIVE_RUNTIME_ABI_UNSUPPORTED", `The release carries no Hive wheels for ${target}`);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8")); } catch { fail("HIVE_WHEELHOUSE_INVALID", "The wheel manifest is unreadable"); }
  const lock = fs.readFileSync(path.join(releaseDir, LOCK_FILE), "utf8");
  if (manifest?.schema !== 1 || manifest.target !== target || manifest.requirementsSha256 !== sha256(Buffer.from(lock))
    || !Array.isArray(manifest.wheels) || manifest.wheels.length < 1 || manifest.wheels.length > MAX_WHEELS) fail("HIVE_WHEELHOUSE_INVALID", "The wheel manifest does not match this release");
  const allowed = lockHashes(lock);
  let bytes = 0;
  const wheels = manifest.wheels.map((wheel) => {
    if (!STORED_NAME.test(String(wheel?.file)) || !WHEEL_NAME.test(String(wheel?.name)) || !allowed.has(wheel?.sha256)) fail("HIVE_WHEELHOUSE_INVALID", "A wheel is not in the reviewed lockfile");
    const source = path.join(directory, wheel.file);
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_WHEELHOUSE_BYTES) fail("HIVE_WHEELHOUSE_INVALID", "A packaged wheel is missing");
    if (sha256(fs.readFileSync(source)) !== wheel.sha256) fail("HIVE_WHEELHOUSE_INVALID", "A packaged wheel does not match its recorded digest");
    bytes += stat.size;
    return { ...wheel, source, size: stat.size };
  });
  if (bytes > MAX_WHEELHOUSE_BYTES) fail("HIVE_WHEELHOUSE_INVALID", "The wheelhouse exceeds its size bound");
  const names = new Set(wheels.map((wheel) => wheel.file));
  for (const name of fs.readdirSync(directory)) if (name !== "manifest.json" && !names.has(name)) fail("HIVE_WHEELHOUSE_INVALID", "The wheelhouse contains an unlisted file");
  return { directory, wheels, bytes };
}

function accountIds(serviceUser, run) {
  const id = (flag) => run("/usr/bin/id", [flag, serviceUser], { encoding: "utf8", timeout: 5_000, env: { PATH: "/usr/bin:/bin", LANG: "C" } });
  const uid = id("-u"); const gid = id("-g");
  if (uid.status !== 0 || gid.status !== 0) fail("HIVE_ACCOUNT_UNAVAILABLE", "The service account is unavailable");
  return { uid: Number(uid.stdout.trim()), gid: Number(gid.stdout.trim()) };
}

/** Take a finished environment away from the service account: root-owned and read-only. Links are left alone. */
function sealEnvironment(directory, asRoot) {
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isSymbolicLink()) { if (asRoot) fs.lchownSync(target, 0, 0); continue; }
      if (entry.isDirectory()) visit(target);
      else {
        if (asRoot) fs.chownSync(target, 0, 0);
        fs.chmodSync(target, fs.statSync(target).mode & 0o111 ? 0o555 : 0o444);
      }
    }
    if (asRoot) fs.chownSync(current, 0, 0);
    fs.chmodSync(current, 0o555);
  };
  visit(directory);
}

/**
 * Build <releaseDir>/.venv-hive from the packaged wheels and prove the adapter starts. `releaseDir` must
 * be the release's final path. Throws a coded error; the caller discards the release on any failure.
 */
async function provisionHiveRuntime({
  releaseDir, scratchRoot, serviceUser = "dinodia", runAsServiceUser = process.getuid?.() === 0, python = "/usr/bin/python3",
  minimumFreeBytes = 128 * 1024 * 1024, freeBytes = (dir) => { const disk = fs.statfsSync(dir); return Number(disk.bavail) * Number(disk.bsize); },
  run = runAsync, probe = spawnSync, timeoutMs = 10 * 60_000,
}) {
  if (!fs.existsSync(path.join(releaseDir, LOCK_FILE))) return { provisioned: false };
  const target = detectTarget({ python, run: probe });
  const wheelhouse = readWheelhouse(releaseDir, target);
  // Wheels unpack to several times their size; keep a margin for the Store snapshot and logs.
  if (freeBytes(releaseDir) < wheelhouse.bytes * 6 + minimumFreeBytes) fail("INSUFFICIENT_UPDATE_SPACE", "Not enough space for the Hive runtime");
  const owner = runAsServiceUser ? accountIds(serviceUser, probe) : null;
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o711 });
  const scratch = fs.mkdtempSync(path.join(scratchRoot, "hive-runtime-"));
  const venv = path.join(releaseDir, VENV_DIR);
  const releaseMode = fs.statSync(releaseDir).mode & 0o7777;
  const asService = (command, args, options = {}) => {
    const settings = { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1" } };
    return runAsServiceUser ? run("/usr/sbin/runuser", ["-u", serviceUser, "--", command, ...args], settings) : run(command, args, settings);
  };
  const ok = (result) => !result?.error && result?.status === 0;
  try {
    const wheels = path.join(scratch, "wheels");
    fs.mkdirSync(wheels, { mode: 0o755 });
    for (const wheel of wheelhouse.wheels) { fs.copyFileSync(wheel.source, path.join(wheels, wheel.name)); fs.chmodSync(path.join(wheels, wheel.name), 0o444); }
    if (owner) { fs.chownSync(scratch, owner.uid, owner.gid); fs.chmodSync(scratch, 0o700); }
    fs.chmodSync(releaseDir, 0o755);
    fs.mkdirSync(venv, { mode: 0o755 });
    if (owner) fs.chownSync(venv, owner.uid, owner.gid);
    fs.chmodSync(releaseDir, releaseMode);
    if (!ok(await asService(python, ["-m", "venv", venv]))) fail("HIVE_RUNTIME_PROVISION_FAILED", "The Python environment could not be created");
    const interpreter = path.join(venv, "bin", "python");
    if (!ok(await asService(interpreter, ["-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir", "--no-index", "--find-links", wheels,
      "--only-binary=:all:", "--require-hashes", "-r", path.join(releaseDir, LOCK_FILE)]))) fail("HIVE_RUNTIME_PROVISION_FAILED", "The pinned Hive packages could not be installed");
    if (!ok(await asService(interpreter, ["-c", "from apyhiveapi import Hive"]))) fail("HIVE_RUNTIME_SMOKE_FAILED", "The Hive library does not import");
    const worker = path.join(releaseDir, "src", "integrations", "hive", "python", "hive_worker.py");
    const smoke = await asService(interpreter, [worker], { input: `${JSON.stringify({ protocolVersion: 1, id: "smoke", operation: "initialize", payload: {} })}\n`, timeout: 30_000 });
    let answered = false;
    try { const reply = JSON.parse(String(smoke.stdout || "").split("\n")[0]); answered = reply.id === "smoke" && reply.ok === true; } catch {}
    if (!ok(smoke) || !answered) fail("HIVE_RUNTIME_SMOKE_FAILED", "The Hive adapter did not answer");
    sealEnvironment(venv, Boolean(owner));
    // The wheels have served their purpose; keep the installed release small.
    fs.chmodSync(releaseDir, 0o755);
    const house = path.join(releaseDir, WHEELHOUSE_DIR);
    const unseal = (current) => { fs.chmodSync(current, 0o700); for (const entry of fs.readdirSync(current, { withFileTypes: true })) if (entry.isDirectory()) unseal(path.join(current, entry.name)); };
    unseal(house);
    fs.rmSync(house, { recursive: true, force: true });
    return { provisioned: true, target };
  } finally {
    try { fs.chmodSync(releaseDir, releaseMode); } catch {}
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** What the household Store says about Hive, read before the app is stopped. */
function hiveStateFromStore(dataFile) {
  try {
    const hive = JSON.parse(fs.readFileSync(dataFile, "utf8"))?.integrations?.hive;
    return { configured: hive?.configured === true && hive.enabled !== false, connectedBefore: hive?.status === "connected" };
  } catch { return { configured: false, connectedBefore: false }; }
}

module.exports = { provisionHiveRuntime, readWheelhouse, detectTarget, lockHashes, hiveStateFromStore, sealEnvironment, WHEELHOUSE_DIR, LOCK_FILE, VENV_DIR };
