"use strict";

// Real python3, real venv and real offline pip install, with a tiny stand-in wheel for apyhiveapi and a
// stand-in worker. The real locked wheels on the Hub's OS are exercised by the ARM64 container harness.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { provisionHiveRuntime, detectTarget, hiveStateFromStore, verifyEnvironment } = require("../src/updater/hiveRuntime");
const { layOut } = require("../scripts/hive-wheelhouse");

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const python = spawnSync("python3", ["-c", "import ensurepip, venv, sys; print(sys.executable)"], { encoding: "utf8" });
const skip = python.status !== 0 ? "python3 with venv and ensurepip is unavailable" : false;
const PYTHON = String(python.stdout || "").trim();

const WHEEL_SCRIPT = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("apyhiveapi/__init__.py", "class Hive: pass\\n")
    z.writestr("apyhiveapi-1.0.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: apyhiveapi\\nVersion: 1.0.0\\n")
    z.writestr("apyhiveapi-1.0.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
    z.writestr("apyhiveapi-1.0.0.dist-info/RECORD", "")
`;
const WORKER = `import sys, json\nfrom apyhiveapi import Hive\nfor line in sys.stdin:\n    m = json.loads(line)\n    print(json.dumps({"protocolVersion": 1, "id": m["id"], "ok": True, "payload": {}}))\n`;

function remove(root) {
  if (!fs.existsSync(root)) return;
  const info = fs.lstatSync(root);
  if (info.isDirectory()) { fs.chmodSync(root, 0o700); for (const name of fs.readdirSync(root)) remove(path.join(root, name)); }
  fs.rmSync(root, { recursive: true, force: true });
}

function release(t, { worker = WORKER, target = detectTarget({ python: PYTHON }) } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-hive-runtime-"));
  t.after(() => remove(root));
  const releaseDir = path.join(root, "release");
  const download = path.join(root, "download");
  fs.mkdirSync(path.join(releaseDir, "src", "integrations", "hive", "python"), { recursive: true });
  fs.mkdirSync(download);
  fs.writeFileSync(path.join(releaseDir, "src", "integrations", "hive", "python", "hive_worker.py"), worker);
  const wheel = path.join(download, "apyhiveapi-1.0.0-py3-none-any.whl");
  assert.equal(spawnSync(PYTHON, ["-c", WHEEL_SCRIPT, wheel]).status, 0);
  fs.writeFileSync(path.join(releaseDir, "requirements-hive.lock"), `apyhiveapi==1.0.0 \\\n    --hash=sha256:${sha256(fs.readFileSync(wheel))}\n`);
  layOut(releaseDir, target, download);
  fs.chmodSync(releaseDir, 0o555); // releases are sealed before the runtime is built
  const provision = (extra = {}) => provisionHiveRuntime({ releaseDir, scratchRoot: path.join(root, "scratch"), runAsServiceUser: false, python: PYTHON, minimumFreeBytes: 1024, ...extra });
  return { root, releaseDir, target, provision };
}
const unsealed = (dir) => { fs.chmodSync(dir, 0o755); return dir; };
const code = (expected) => ({ code: expected });

test("the runtime is built offline at the release's final path, answers as an adapter, and is sealed", { skip }, async (t) => {
  const r = release(t);
  assert.deepEqual(await r.provision(), { provisioned: true, target: r.target });
  const interpreter = path.join(r.releaseDir, ".venv-hive", "bin", "python");
  assert.equal(spawnSync(interpreter, ["-c", "import apyhiveapi, sys; print(sys.prefix)"], { encoding: "utf8" }).stdout.trim(), fs.realpathSync(path.join(r.releaseDir, ".venv-hive")));
  assert.equal(fs.statSync(path.join(r.releaseDir, ".venv-hive")).mode & 0o222, 0, "read-only");
  assert.equal(fs.statSync(r.releaseDir).mode & 0o777, 0o555, "the release stays sealed");
  assert.equal(fs.existsSync(path.join(r.releaseDir, "hive-wheelhouse")), false);
  assert.deepEqual(fs.readdirSync(path.join(r.root, "scratch")), []);
});

test("missing, mismatched, unlisted or wrong-ABI wheels reject the release with a reason", { skip }, async (t) => {
  const missing = release(t);
  unsealed(missing.releaseDir); fs.rmSync(path.join(missing.releaseDir, "hive-wheelhouse"), { recursive: true });
  await assert.rejects(async () => missing.provision(), code("HIVE_WHEELHOUSE_MISSING"));
  const abi = release(t, { target: "cp27-mips" });
  await assert.rejects(async () => abi.provision(), code("HIVE_RUNTIME_ABI_UNSUPPORTED"));
  const altered = release(t);
  fs.appendFileSync(path.join(altered.releaseDir, "hive-wheelhouse", altered.target, "w00.whl"), "x");
  await assert.rejects(async () => altered.provision(), code("HIVE_WHEELHOUSE_INVALID"));
  const extra = release(t);
  fs.writeFileSync(path.join(extra.releaseDir, "hive-wheelhouse", extra.target, "w99.whl"), "x");
  await assert.rejects(async () => extra.provision(), code("HIVE_WHEELHOUSE_INVALID"));
  const relocked = release(t);
  unsealed(relocked.releaseDir); fs.appendFileSync(path.join(relocked.releaseDir, "requirements-hive.lock"), "# changed\n");
  await assert.rejects(async () => relocked.provision(), code("HIVE_WHEELHOUSE_INVALID"));
  for (const r of [missing, abi, altered, extra, relocked]) assert.equal(fs.existsSync(path.join(r.releaseDir, ".venv-hive")), false);
  await assert.rejects(async () => release(t).provision({ python: "/nonexistent/python3" }), code("HIVE_PYTHON_UNAVAILABLE"));
});

test("not enough space, an interrupted install and a dead adapter are all reported and leave no scratch", { skip }, async (t) => {
  const full = release(t);
  await assert.rejects(async () => full.provision({ freeBytes: () => 10 }), code("INSUFFICIENT_UPDATE_SPACE"));
  const cut = release(t);
  const run = (command, args, options) => (args.includes("pip") ? { status: null, error: new Error("killed") } : spawnSync(command, args, options));
  await assert.rejects(async () => cut.provision({ run }), code("HIVE_RUNTIME_PROVISION_FAILED"));
  assert.deepEqual(fs.readdirSync(path.join(cut.root, "scratch")), []);
  assert.equal(fs.statSync(cut.releaseDir).mode & 0o777, 0o555);
  const dead = release(t, { worker: "import sys\nsys.exit(1)\n" });
  await assert.rejects(async () => dead.provision(), code("HIVE_RUNTIME_SMOKE_FAILED"));
});

test("a release without the Hive lockfile needs no runtime; the Store says whether a Hub uses Hive", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-hive-state-"));
  t.after(() => remove(root));
  assert.deepEqual(await provisionHiveRuntime({ releaseDir: root, scratchRoot: path.join(root, "s") }), { provisioned: false });
  const store = path.join(root, "dinodia.json");
  assert.deepEqual(hiveStateFromStore(store), { configured: false, connectedBefore: false });
  fs.writeFileSync(store, JSON.stringify({ integrations: { hive: { configured: true, enabled: true, status: "connected" } } }));
  assert.deepEqual(hiveStateFromStore(store), { configured: true, connectedBefore: true });
});

test("a Hub that does not use Hive takes the release without a runtime it cannot build; one that does is refused", { skip }, async (t) => {
  const cut = (command, args, options) => (args.includes("pip") ? { status: null, error: new Error("killed") } : spawnSync(command, args, options));
  for (const [label, make, extra, reason] of [
    ["unsupported ABI", () => release(t, { target: "cp27-mips" }), {}, "HIVE_RUNTIME_ABI_UNSUPPORTED"],
    ["no Python", () => release(t), { python: "/nonexistent/python3" }, "HIVE_PYTHON_UNAVAILABLE"],
    ["bad wheel", () => { const r = release(t); fs.appendFileSync(path.join(r.releaseDir, "hive-wheelhouse", r.target, "w00.whl"), "x"); return r; }, {}, "HIVE_WHEELHOUSE_INVALID"],
    ["no space", () => release(t), { freeBytes: () => 10 }, "INSUFFICIENT_UPDATE_SPACE"],
    ["interrupted install", () => release(t), { run: cut }, "HIVE_RUNTIME_PROVISION_FAILED"],
    ["dead adapter", () => release(t, { worker: "import sys\nsys.exit(1)\n" }), {}, "HIVE_RUNTIME_SMOKE_FAILED"],
  ]) {
    const optional = make();
    assert.deepEqual(await optional.provision({ ...extra, required: false }), { provisioned: false, reason }, label);
    assert.equal(fs.existsSync(path.join(optional.releaseDir, ".venv-hive")), false, label);
    assert.equal(fs.existsSync(path.join(optional.releaseDir, "hive-wheelhouse")), false, label);
    assert.equal(fs.statSync(optional.releaseDir).mode & 0o777, 0o555, label);
    await assert.rejects(async () => make().provision({ ...extra, required: true }), code(reason), label);
  }
  const good = release(t);
  assert.equal((await good.provision({ required: false })).provisioned, true, "and it gets the runtime when it can, ready for later enrolment");
});

test("the service account is used only to run the sealed result, never while it is being written", { skip }, async (t) => {
  const r = release(t);
  const seen = [];
  const run = (command, args, options) => {
    const venv = path.join(r.releaseDir, ".venv-hive");
    const asService = command === "/usr/sbin/runuser";
    seen.push({ asService, args: asService ? args.slice(3) : [command, ...args], sealed: fs.existsSync(venv) && (fs.statSync(venv).mode & 0o222) === 0 });
    return asService ? spawnSync(args[3], args.slice(4), options) : spawnSync(command, args, options);
  };
  // runAsServiceUser needs root for ownership, so only the command routing is checked here.
  await r.provision({ run, runAsServiceUser: false });
  assert.deepEqual(seen.map((step) => step.sealed), [false, false, true, true]);
  assert.ok(seen.slice(0, 2).every((step) => step.args.includes("-I")), "building is isolated from the environment");
});

test("the final check refuses links out of the tree, shared files and writable entries", { skip }, async (t) => {
  const r = release(t);
  await r.provision();
  const venv = path.join(r.releaseDir, ".venv-hive");
  const check = () => verifyEnvironment(venv, { interpreter: PYTHON, asRoot: false });
  check();
  const bin = path.join(venv, "bin");
  const outside = path.join(r.root, "outside"); fs.writeFileSync(outside, "1", { mode: 0o444 });
  const tamper = (make, undo) => { fs.chmodSync(bin, 0o755); make(); fs.chmodSync(bin, 0o555); assert.throws(check, code("HIVE_RUNTIME_UNSAFE")); fs.chmodSync(bin, 0o755); undo(); fs.chmodSync(bin, 0o555); check(); };
  const extra = path.join(bin, "extra");
  tamper(() => fs.symlinkSync(outside, extra), () => fs.unlinkSync(extra));
  tamper(() => fs.linkSync(outside, extra), () => fs.unlinkSync(extra));
  tamper(() => fs.writeFileSync(extra, "1", { mode: 0o644 }), () => fs.unlinkSync(extra));
  tamper(() => fs.symlinkSync("/nonexistent", extra), () => fs.unlinkSync(extra));
});
