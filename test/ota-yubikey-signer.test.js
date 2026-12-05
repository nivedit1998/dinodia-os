"use strict";

// The live release signer (scripts/ota-yubikey-signer.py) runs on the owner's Mac through `ykman script`.
// This runs its disposable harness (stub token, real Ed25519, real pseudo-terminal): no YubiKey is used.
// It needs a Python with `cryptography` (ykman's own Python is preferred) and is skipped elsewhere.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function pythonWithCryptography() {
  const candidates = [];
  const which = spawnSync("sh", ["-c", "command -v ykman"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) {
    try {
      const real = fs.realpathSync(which.stdout.trim());
      const shebang = fs.readFileSync(real, "utf8").split("\n")[0];
      if (shebang.startsWith("#!/")) candidates.push(shebang.slice(2).trim());
    } catch {}
  }
  candidates.push("python3");
  for (const python of candidates) {
    const probe = spawnSync(python, ["-c", "import cryptography, termios, pty"], { encoding: "utf8" });
    if (probe.status === 0) return python;
  }
  return null;
}

const python = process.platform === "win32" ? null : pythonWithCryptography();

test("LIVE SIGNER: controlling terminal required, echo-free PIN or refusal before reading it, PIN ALWAYS + touch ALWAYS + on-token Ed25519 + pinned key + exact serial", { skip: python ? false : "no Python with cryptography on this machine (the signer runs only on the owner's Mac)" }, () => {
  const harness = path.join(__dirname, "fixtures", "yubikey-signer", "harness.py");
  const signer = path.join(__dirname, "..", "scripts", "ota-yubikey-signer.py");
  const run = spawnSync(python, [harness, signer], { encoding: "utf8", timeout: 180_000 });
  let report;
  try { report = JSON.parse(run.stdout); } catch { assert.fail(`harness did not report: ${run.stderr}`); }
  assert.deepEqual(report.failed, [], run.stderr);
  assert.equal(run.status, 0);
  assert.ok(report.passed >= 23, `expected the full check list, got ${report.passed}`);
  for (const name of [
    "no controlling terminal is refused before any token access or PIN read",
    "echo cannot be switched off: refused before reading any PIN byte",
    "refused: PIN policy ONCE",
    "refused: touch policy CACHED",
    "with a controlling terminal: one verified 64-byte signature, PIN sent once, not echoed",
  ]) assert.ok(report.checks.includes(name), name);
});
