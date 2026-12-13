#!/usr/bin/env node
"use strict";

// Fetch the exact wheels of requirements-hive.lock for a supported Hub target and lay them out for an
// OTA artifact. pip runs inside a container of the Hub's own OS and architecture and verifies every
// hash in the lockfile. Nothing here runs on a Hub.
//   node scripts/hive-wheelhouse.js <source-dir>

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { WHEELHOUSE_DIR, LOCK_FILE, readWheelhouse, lockHashes } = require("../src/updater/hiveRuntime");

// Raspberry Pi OS / Debian 13 on 64-bit: Python 3.13, glibc 2.41.
const TARGETS = Object.freeze({ "cp313-aarch64": { platform: "linux/arm64", image: "python:3.13-slim-trixie" } });
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function layOut(sourceDir, target, downloadDir) {
  const lock = fs.readFileSync(path.join(sourceDir, LOCK_FILE));
  const allowed = lockHashes(lock.toString("utf8"));
  const root = path.join(sourceDir, WHEELHOUSE_DIR, target);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const names = fs.readdirSync(downloadDir).sort();
  if (!names.length || names.some((name) => !name.endsWith(".whl"))) throw new Error("the download must contain wheels only");
  const wheels = names.map((name, index) => {
    const bytes = fs.readFileSync(path.join(downloadDir, name));
    const digest = sha256(bytes);
    if (!allowed.has(digest)) throw new Error(`${name} is not in ${LOCK_FILE}`);
    const file = `w${String(index).padStart(2, "0")}.whl`;
    fs.writeFileSync(path.join(root, file), bytes, { mode: 0o644 });
    return { file, name, sha256: digest, size: bytes.length };
  });
  fs.writeFileSync(path.join(root, "manifest.json"), `${JSON.stringify({ schema: 1, target, requirementsSha256: sha256(lock), wheels }, null, 2)}\n`, { mode: 0o644 });
  return readWheelhouse(sourceDir, target);
}

function fetchTarget(sourceDir, target) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-hive-wheels-"));
  try {
    const out = path.join(scratch, "wheels");
    fs.mkdirSync(out);
    fs.copyFileSync(path.join(sourceDir, LOCK_FILE), path.join(scratch, LOCK_FILE));
    const result = spawnSync("docker", ["run", "--rm", "--platform", TARGETS[target].platform, "-v", `${scratch}:/work`, TARGETS[target].image,
      "pip", "download", "--disable-pip-version-check", "--only-binary=:all:", "--require-hashes", "-r", `/work/${LOCK_FILE}`, "-d", "/work/wheels"], { stdio: ["ignore", "inherit", "inherit"] });
    if (result.status !== 0) throw new Error(`wheel download failed for ${target}`);
    return layOut(sourceDir, target, out);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

if (require.main === module) {
  const sourceDir = path.resolve(process.argv[2] || ".");
  for (const target of Object.keys(TARGETS)) {
    const house = fetchTarget(sourceDir, target);
    process.stdout.write(`${target}: ${house.wheels.length} wheels, ${house.bytes} bytes\n`);
  }
}

module.exports = { TARGETS, layOut, fetchTarget };
