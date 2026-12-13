"use strict";

// Host-side (the Mac is the release workstation): build, sign and "publish" a chain of
// disposable releases with a disposable TEST key, exactly as an owner would with the
// real tool. Output is mounted read-only into the Linux container.
//   usage: node build.js <repo-root> <output-dir>

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { main } = require("../ota-release");
const { TARGETS, fetchTarget } = require("../hive-wheelhouse");

const repo = path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3]);
const HUB = "PI-E2E-1";
const BASE_URL = "https://releases.example.invalid/blobs";

const RELEASES = [
  { name: "A", version: "2.0.0", sequence: 0, patch: null },
  { name: "B", version: "2.1.0", sequence: 1, patch: null },
  { name: "C", version: "2.2.0", sequence: 2, patch: "bad-candidate" },
  { name: "D", version: "2.3.0", sequence: 3, patch: null },
  { name: "E", version: "2.4.0", sequence: 4, patch: null },
  { name: "F", version: "2.5.0", sequence: 5, patch: null },
  { name: "G", version: "2.6.0", sequence: 6, patch: null },
  { name: "H", version: "2.7.0", sequence: 7, patch: null },
];

const BAD_SERVER = `"use strict";
// DISPOSABLE TEST CANDIDATE: writes household data through the real Store (a revocation, a grant, queued
// sync work that advances the sync cursor), then never becomes healthy.
const path = require("node:path");
const { Store } = require("./store");
(async () => {
  const store = new Store(path.join(process.env.DINODIA_DATA_DIR, "dinodia.json"));
  store.state.security.revokedOperatorJtis["e2e-revoked-by-candidate"] = Date.now();
  store.state.security.offlineAuthorisations["e2e-grant-by-candidate"] = { grantedBy: "candidate", at: Date.now() };
  await store.ensureUpdaterStatusEvent({ phase: "active", trustState: "ready", activeReleaseVersion: "9.9.9", busy: false, lastAttempt: { attemptId: "e2e-queued-by-candidate", releaseId: "native-v2-e2e", phase: "active", result: "activated", updatedAt: new Date().toISOString() } }, Date.now());
  await store.persist();
  setInterval(() => {}, 1 << 30);
})();
`;

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const commit = git(["rev-parse", "HEAD"], repo);
  const keys = await main(["keygen-test", "--out", path.join(out, "keys"), "--execute"]);
  const privateKey = path.join(out, "keys", `${keys.keyId}.private.pem`);
  // Release-grade evidence: dependencies come from a clean `npm ci` (scripts/ota-clean-build.sh) and the
// lockfile check is NOT overridden. OTA_ALLOW_UNVERIFIED=1 exists only for quick local harness runs.
const cleanModules = process.env.OTA_CLEAN_MODULES;
if (!cleanModules && process.env.OTA_ALLOW_UNVERIFIED !== "1") throw new Error("set OTA_CLEAN_MODULES to the node_modules of a clean `npm ci --omit=dev` checkout (or OTA_ALLOW_UNVERIFIED=1 for non-evidence runs)");
const modules = fs.realpathSync(cleanModules || path.join(repo, "node_modules"));
const unverifiedFlag = cleanModules ? [] : ["--allow-unverified-modules"];
  // Every release carries the real locked Hive wheels for the Hub's OS and Python, as a signed release does.
  const wheelhouse = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-ota-e2e-wheels-"));
  fs.copyFileSync(path.join(repo, "requirements-hive.lock"), path.join(wheelhouse, "requirements-hive.lock"));
  for (const target of Object.keys(TARGETS)) fetchTarget(wheelhouse, target);
  const index = { hub: HUB, keyId: keys.keyId, publicKey: keys.publicKey, commit, releases: {} };
  let previousVersion = null;
  for (const release of RELEASES) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `dinodia-ota-e2e-${release.name}-`));
    const tarball = path.join(work, "src.tar");
    spawnSync("git", ["-C", repo, "archive", "--format=tar", "-o", tarball, "HEAD"], { stdio: "inherit" });
    const tree = path.join(work, "tree");
    fs.mkdirSync(tree);
    spawnSync("tar", ["-xf", tarball, "-C", tree]);
    fs.symlinkSync(modules, path.join(tree, "node_modules"));
    fs.cpSync(path.join(wheelhouse, "hive-wheelhouse"), path.join(tree, "hive-wheelhouse"), { recursive: true });
    const pkgPath = path.join(tree, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkg.version = release.version;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    fs.writeFileSync(path.join(tree, "docs", `ota-e2e-${release.name}.md`), `disposable e2e release ${release.name}\n`);
    if (release.patch === "bad-candidate") fs.writeFileSync(path.join(tree, "src", "server.js"), BAD_SERVER);
    const dir = path.join(out, "releases", release.name);
    const predMax = previousVersion ? (() => { const [maj, min] = release.version.split("."); return `${maj}.${Number(min) - 1}.99`; })() : "1.99.99";
    const prepared = await main(["prepare", "--source", tree, "--out", dir, "--version", release.version, "--sequence", String(Math.max(1, release.sequence)),
      "--source-commit", commit, "--allow-dirty", ...unverifiedFlag, "--predecessor-min", "2.0.0", "--predecessor-max", predMax, "--execute"]);
    const entry = { version: release.version, sequence: release.sequence, releaseId: prepared.record.releaseId, artifactSha256: prepared.record.artifactSha256, artifactSize: prepared.record.artifactSize, predMax };
    if (release.sequence > 0) {
      const signArgs = ["sign", "--release-record", path.join(dir, "release-record.json"), "--hub", HUB, "--key-id", keys.keyId, "--signer", `file:${privateKey}`,
        "--public-key", keys.publicKey, "--artifact-base-url", BASE_URL, "--attempt-id", `attempt-e2e-${release.name}`, "--predecessor-min", "2.0.0", "--predecessor-max", predMax,
        "--window", "none", "--expires-in-hours", "24", "--approved-host", new URL(BASE_URL).hostname, "--out", dir];
      const dry = await main(signArgs);
      const signed = await main([...signArgs, "--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest]);
      entry.manifest = path.relative(out, signed.manifestPath);
      await main(["verify", "--manifest", signed.manifestPath, "--artifact", path.join(dir, "artifact.tar.gz"), "--public-key", keys.publicKey, "--hub-serial", HUB, "--allowed-host", "releases.example.invalid",
        "--predecessor-version", "2.0.0", "--ledger", path.join(out, "ledger")]);
      await main(["publish", "--env", "disposable", "--target", `dir:${path.join(out, "origin")}`, "--manifest", signed.manifestPath, "--artifact", path.join(dir, "artifact.tar.gz"), "--ledger", path.join(out, "ledger"), "--execute"]);
    }
    index.releases[release.name] = entry;
    previousVersion = release.version;
    fs.rmSync(work, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(out, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ built: Object.keys(index.releases), keyId: keys.keyId })}\n`);
})().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
