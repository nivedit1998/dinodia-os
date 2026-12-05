"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { main, ledgerRead, checkPackagedDependencies } = require("../scripts/ota-release");
const { extractSafeUstarGzipFile } = require("../src/updater/executor");

const COMMIT = "c".repeat(40);
const tmp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-ota-tool-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

function sourceTree(dir, { version = "2.1.0", extra = {} } = {}) {
  const w = (rel, data) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), data); };
  w("package.json", JSON.stringify({ name: "x", version, dependencies: { dep: "1.0.0" } }));
  w("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/dep": { version: "1.0.0" }, "node_modules/@s/scoped": { version: "1.0.0" }, "node_modules/devonly": { version: "1.0.0", dev: true } } }));
  for (const file of ["Dockerfile", "docker-compose.yml", ".env.example", "requirements-hive.in", "requirements-hive.lock", "THIRD_PARTY_NOTICES.md"]) w(file, `${file}\n`);
  w("src/server.js", "module.exports = 1;\n");
  w("src/pad.bin", Buffer.concat(Array.from({ length: 128 }, (_, i) => crypto.createHash("sha256").update(`pad${i}`).digest()))); // deterministic, incompressible filler
  w("scripts/tool.js", "#!/usr/bin/env node\n");
  fs.chmodSync(path.join(dir, "scripts/tool.js"), 0o755);
  w("docs/a.md", "doc\n"); w("public/i.html", "<p>\n"); w("systemd/dinodia-os.service", "[Service]\n"); w("docker/Dockerfile.x", "FROM scratch\n");
  w("node_modules/dep/index.js", "module.exports = 'dep';\n");
  w("node_modules/dep/package.json", JSON.stringify({ name: "dep", version: "1.0.0" }));
  w("node_modules/@s/scoped/index.js", "1;\n");
  w("node_modules/@s/scoped/package.json", JSON.stringify({ name: "@s/scoped", version: "1.0.0" }));
  w("node_modules/devonly/index.js", "dev;\n");
  for (const [rel, data] of Object.entries(extra)) w(rel, data);
}

async function run(args) { return main(args); }
// Mirrors the owner flow: dry run shows the approval summary, then execute confirms that exact digest.
async function signNow(c, extra = []) {
  const dry = await run(signArgs(c, extra));
  return run(signArgs(c, [...extra, "--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest]));
}

async function toolchain(t, { version = "2.1.0", sequence = "1" } = {}) {
  const dir = tmp(t);
  const source = path.join(dir, "source"); sourceTree(source, { version });
  const keys = await run(["keygen-test", "--out", path.join(dir, "keys"), "--execute"]);
  const out = path.join(dir, "out");
  const prepared = await run(["prepare", "--source", source, "--out", out, "--version", version, "--sequence", sequence, "--source-commit", COMMIT, "--allow-dirty", "--predecessor-min", "2.0.0", "--predecessor-max", "2.0.99", "--execute"]);
  return { dir, source, keys, out, prepared, privateKey: path.join(dir, "keys", `${keys.keyId}.private.pem`) };
}

function signArgs(c, extra = []) {
  return ["sign", "--release-record", path.join(c.out, "release-record.json"), "--hub", "PI-TEST-1", "--key-id", c.keys.keyId, "--signer", `file:${c.privateKey}`,
    "--public-key", c.keys.publicKey, "--artifact-base-url", "https://releases.example.invalid/blobs", "--attempt-id", "attempt-0001", "--predecessor-min", "2.0.0", "--predecessor-max", "2.0.99",
    "--approved-host", "releases.example.invalid", "--out", c.out, ...extra];
}

test("prepare is a dry run by default and builds byte-identical artifacts from identical source", async (t) => {
  const dir = tmp(t);
  const a = path.join(dir, "a"); const b = path.join(dir, "b");
  sourceTree(a); sourceTree(b);
  fs.utimesSync(path.join(b, "src/server.js"), 1, 1);
  const common = ["--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty"];
  const dry = await run(["prepare", "--source", a, "--out", path.join(dir, "o1"), ...common]);
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(path.join(dir, "o1")), false, "a dry run writes nothing");
  const first = await run(["prepare", "--source", a, "--out", path.join(dir, "o1"), ...common, "--execute"]);
  const second = await run(["prepare", "--source", b, "--out", path.join(dir, "o2"), ...common, "--execute"]);
  assert.equal(first.record.artifactSha256, second.record.artifactSha256, "reproducible digest regardless of mtimes/location");
  assert.equal(first.record.releaseId, second.record.releaseId);
  const extracted = path.join(dir, "x");
  await extractSafeUstarGzipFile(path.join(dir, "o1", "artifact.tar.gz"), extracted);
  assert.equal(fs.existsSync(path.join(extracted, "node_modules/dep/index.js")), true);
  assert.equal(fs.existsSync(path.join(extracted, "node_modules/@s/scoped/index.js")), true);
  assert.equal(fs.existsSync(path.join(extracted, "node_modules/devonly")), false, "dev dependencies are not shipped");
  assert.equal(fs.statSync(path.join(extracted, "scripts/tool.js")).mode & 0o111 ? true : false, true, "executable bit preserved");
});

test("prepare refuses version mismatches, dirty or wrong-commit trees, and archives the Hub would reject", async (t) => {
  const dir = tmp(t);
  const source = path.join(dir, "s"); sourceTree(source);
  await assert.rejects(() => run(["prepare", "--source", source, "--out", path.join(dir, "o"), "--version", "9.9.9", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty"]), /does not match --version/);
  await assert.rejects(() => run(["prepare", "--source", source, "--out", path.join(dir, "o"), "--version", "2.1.0", "--sequence", "1", "--source-commit", "abc"]), /40-character/);
  await assert.rejects(() => run(["prepare", "--source", source, "--out", path.join(dir, "o"), "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT]), /not the stated --source-commit|HEAD/);
  const withKey = path.join(dir, "k"); sourceTree(withKey, { extra: { "node_modules/dep/leaked.pem": "-----BEGIN-----" } });
  await assert.rejects(() => run(["prepare", "--source", withKey, "--out", path.join(dir, "o2"), "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty"]), /forbidden material/);
  const withEnv = path.join(dir, "e"); sourceTree(withEnv, { extra: { "src/.env": "SECRET=1" } });
  await assert.rejects(() => run(["prepare", "--source", withEnv, "--out", path.join(dir, "o3"), "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty"]), /forbidden material/);
  const stale = path.join(dir, "st"); sourceTree(stale, { extra: { "node_modules/dep/package.json": JSON.stringify({ name: "dep", version: "0.9.0" }) } });
  await assert.rejects(() => run(["prepare", "--source", stale, "--out", path.join(dir, "o5"), "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty"]), /does not match package-lock\.json/);
  const tolerated = await run(["prepare", "--source", stale, "--out", path.join(dir, "o6"), "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty", "--allow-unverified-modules", "--execute"]);
  assert.equal(tolerated.record.modulesVerified, false, "an unverified tree is flagged in the signed-off record");
  const noModules = path.join(dir, "n"); sourceTree(noModules); fs.rmSync(path.join(noModules, "node_modules"), { recursive: true });
  await assert.rejects(() => run(["prepare", "--source", noModules, "--out", path.join(dir, "o4"), "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty"]), /node_modules is missing/);
});

test("sign verifies its own signature; verify independently catches tampering, wrong Hub, wrong host and wrong key", async (t) => {
  const c = await toolchain(t);
  const dry = await run(signArgs(c));
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.approvalSummary.targetHubs, ["PI-TEST-1"]);
  assert.equal(dry.approvalSummary.installWindow, "Europe/London 01:00-04:00", "default window");
  const draft = JSON.parse(fs.readFileSync(dry.draft, "utf8"));
  assert.equal(draft.activation.window.timeZone, "Europe/London");
  assert.equal(Date.parse(draft.expiresAt) - Date.parse(draft.releasedAt), 24 * 3600_000, "default validity 24 h");
  assert.equal(fs.existsSync(path.join(c.out, "manifest.attempt-0001.json")), false, "a dry run signs nothing");
  // Re-running the dry run later shows the SAME frozen draft and digest (the token signs what was reviewed).
  const again = await run(signArgs(c));
  assert.equal(again.approvalSummary.manifestDigest, dry.approvalSummary.manifestDigest);
  await assert.rejects(() => run(signArgs(c, ["--execute"])), /confirm-manifest-digest/);
  await assert.rejects(() => run(signArgs(c, ["--execute", "--confirm-manifest-digest", "0".repeat(64)])), /must equal the manifestDigest/);
  await assert.rejects(() => run(signArgs(c, ["--hub", "PI-TEST-2"])), /approve-wave-size 2/);
  await assert.rejects(() => run(signArgs(c, ["--hub", "PI-TEST-1"])), /each --hub may appear once/);
  await assert.rejects(() => run(signArgs(c, ["--expires-in-hours", "73"])), /between 2 and 72/);
  const signed = await signNow(c);
  const base = ["verify", "--manifest", signed.manifestPath, "--artifact", path.join(c.out, "artifact.tar.gz"), "--public-key", c.keys.publicKey, "--hub-serial", "PI-TEST-1", "--allowed-host", "releases.example.invalid"];
  const ok = await run(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.manifestDigest, signed.manifestDigest, "approval and artifact bind to one digest");
  await assert.rejects(() => run(base.map((x) => (x === "PI-TEST-1" ? "PI-OTHER" : x))), /HUB_NOT_AUTHORIZED/);
  await assert.rejects(() => run(base.map((x) => (x === "releases.example.invalid" ? "evil.example.invalid" : x))), /ARTIFACT_URL_INVALID/);
  const other = await run(["keygen-test", "--out", path.join(c.dir, "other"), "--execute"]);
  await assert.rejects(() => run(base.map((x) => (x === c.keys.publicKey ? other.publicKey : x))), /SIGNATURE_INVALID/);
  const tamperedManifest = JSON.parse(fs.readFileSync(signed.manifestPath, "utf8")); tamperedManifest.payload.targetHubSerials = ["PI-TEST-1", "PI-EXTRA"];
  fs.writeFileSync(path.join(c.dir, "tampered.json"), JSON.stringify(tamperedManifest));
  await assert.rejects(() => run(base.map((x) => (x === signed.manifestPath ? path.join(c.dir, "tampered.json") : x))), /SIGNATURE_INVALID/);
  const bytes = fs.readFileSync(path.join(c.out, "artifact.tar.gz")); bytes[bytes.length - 20] ^= 0xff;
  fs.writeFileSync(path.join(c.dir, "bad.tar.gz"), bytes);
  await assert.rejects(() => run(base.map((x) => (x === path.join(c.out, "artifact.tar.gz") ? path.join(c.dir, "bad.tar.gz") : x))), /do not match the signed digest/);
});

test("a private key is never accepted where a public key is expected, and file signing is TEST-key only", async (t) => {
  const c = await toolchain(t);
  await assert.rejects(() => run(signArgs(c).map((x) => (x === c.keys.publicKey ? c.privateKey : x))), /private key was supplied/);
  const realisticId = signArgs(c).map((x) => (x === c.keys.keyId ? "DINODIA-RELEASE-2026" : x));
  await assert.rejects(() => run(realisticId), /file-based signer is allowed only for TEST-/);
});

test("an external signer (hardware/off-device) signs canonical bytes and its answer is verified before use", async (t) => {
  const c = await toolchain(t);
  const helper = path.join(c.dir, "signer.js");
  fs.writeFileSync(helper, `const crypto=require("crypto"),fs=require("fs");const key=crypto.createPrivateKey(fs.readFileSync(${JSON.stringify(c.privateKey)},"utf8"));let b=[];process.stdin.on("data",d=>b.push(d)).on("end",()=>process.stdout.write(crypto.sign(null,Buffer.concat(b),key).toString("base64url")));`);
  const args = signArgs(c).map((x) => (x === `file:${c.privateKey}` ? `external:${JSON.stringify([process.execPath, helper])}` : x));
  const dry = await run(args);
  assert.equal(dry.dryRun, true);
  const confirm = ["--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest];
  const liar = path.join(c.dir, "liar.js");
  fs.writeFileSync(liar, `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write("A".repeat(86)));`);
  await assert.rejects(() => run(args.map((x) => (x.startsWith("external:") ? `external:${process.execPath} ${liar}` : x)).concat(confirm)), /does not verify/);
  await assert.rejects(() => run(args.map((x) => (x.startsWith("external:") ? "external:/nonexistent-signer" : x)).concat(confirm)), /external signer failed/);
  const short = path.join(c.dir, "short.js");
  fs.writeFileSync(short, `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write("AAAA"));`);
  await assert.rejects(() => run(args.map((x) => (x.startsWith("external:") ? `external:${process.execPath} ${short}` : x)).concat(confirm)), /raw 64-byte Ed25519/);
  // A path with spaces works through the JSON form, and the signature covers exactly the reviewed draft.
  const signed = await run(args.concat(confirm));
  assert.equal(signed.manifestDigest, dry.approvalSummary.manifestDigest);
});

test("publish uploads first, verifies read-back, is idempotent, never replaces bytes, and refuses production", async (t) => {
  const c = await toolchain(t);
  const signed = await signNow(c);
  const target = path.join(c.dir, "origin");
  const args = ["publish", "--env", "disposable", "--target", `dir:${target}`, "--manifest", signed.manifestPath, "--artifact", path.join(c.out, "artifact.tar.gz"), "--ledger", c.out];
  const dry = await run(args);
  assert.equal(dry.dryRun, true); assert.equal(fs.existsSync(target), false);
  await assert.rejects(() => run(["publish", "--env", "production", "--target", "dir:x", "--manifest", signed.manifestPath, "--artifact", path.join(c.out, "artifact.tar.gz")]), /Production publication is gated/);
  const first = await run([...args, "--execute"]);
  assert.equal(first.published, true);
  const digest = c.prepared.record.artifactSha256;
  assert.equal(fs.existsSync(path.join(target, "blobs", `${digest}.tar.gz`)), true);
  assert.equal((await run([...args, "--execute"])).published, true, "repeat publish is idempotent");
  fs.writeFileSync(path.join(target, "blobs", `${digest}.tar.gz`), "corrupted");
  await assert.rejects(() => run([...args, "--execute"]), /different bytes; refusing to replace/);
  const mismatch = JSON.parse(fs.readFileSync(signed.manifestPath, "utf8")); mismatch.payload.artifactSha256 = "d".repeat(64);
  fs.writeFileSync(path.join(c.dir, "mismatch.json"), JSON.stringify(mismatch));
  await assert.rejects(() => run(["publish", "--env", "disposable", "--target", `dir:${target}`, "--manifest", path.join(c.dir, "mismatch.json"), "--artifact", path.join(c.out, "artifact.tar.gz")]), /same digest/);
});

test("the ledger is append-only and hash-chained: edits and deletions are detected", async (t) => {
  const c = await toolchain(t);
  await signNow(c);
  const status = await run(["status", "--ledger", c.out]);
  assert.equal(status.ledgerIntact, true);
  assert.ok(status.entries >= 2);
  const file = path.join(c.out, "ledger.jsonl");
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  fs.writeFileSync(file, `${lines[0].replace("PREPARED", "PUBLISHED")}\n${lines.slice(1).join("\n")}\n`);
  assert.equal(ledgerRead(c.out).intact, false, "edited entry");
  fs.writeFileSync(file, `${lines.slice(1).join("\n")}\n`);
  assert.equal(ledgerRead(c.out).intact, false, "deleted entry");
});

test("the CLI runs as a process and fails closed with a clear message", (t) => {
  const result = spawnSync(process.execPath, [path.join(__dirname, "..", "scripts", "ota-release.js"), "nonsense"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: ota-release.js/);
});

test("packaged dependencies are re-checked against the lockfile inside the artifact (missing, wrong version, extra)", async (t) => {
  const dir = tmp(t);
  const source = path.join(dir, "s"); sourceTree(source);
  const out = path.join(dir, "o");
  await run(["prepare", "--source", source, "--out", out, "--version", "2.1.0", "--sequence", "1", "--source-commit", COMMIT, "--allow-dirty", "--execute"]);
  const extracted = path.join(dir, "x");
  await extractSafeUstarGzipFile(path.join(out, "artifact.tar.gz"), extracted);
  const good = checkPackagedDependencies(extracted);
  assert.equal(good.problems.length, 0); assert.equal(good.packages, 2);
  fs.writeFileSync(path.join(extracted, "node_modules/dep/package.json"), JSON.stringify({ version: "0.0.1" }));
  assert.match(checkPackagedDependencies(extracted).problems[0], /packaged 0\.0\.1 but the lockfile pins 1\.0\.0/);
  fs.rmSync(path.join(extracted, "node_modules/@s"), { recursive: true });
  fs.mkdirSync(path.join(extracted, "node_modules/surprise")); fs.writeFileSync(path.join(extracted, "node_modules/surprise/package.json"), JSON.stringify({ version: "1.0.0" }));
  const problems = checkPackagedDependencies(extracted).problems.join("|");
  assert.match(problems, /MISSING/); assert.match(problems, /surprise: packaged but not a locked production dependency/);
});

// ---- Regression tests (Codex review, 5 Dec 2026): 72 h ceiling on every path, reused drafts, URL approval ----

function editDraft(c, attemptId, edit) {
  const file = path.join(c.out, `draft.${attemptId}.json`);
  const draft = JSON.parse(fs.readFileSync(file, "utf8")); edit(draft);
  fs.writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`);
}
const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

test("LIFETIME: invalid or excessive --expires-in-hours is refused before any draft exists", async (t) => {
  const c = await toolchain(t);
  for (const bad of ["0", "-1", "1", "1.5", "72.01", "73", "100", "abc", "24h", "1e1", "", " 24", "NaN", "Infinity"]) {
    await assert.rejects(() => run(signArgs(c, ["--expires-in-hours", bad, "--attempt-id", "attempt-bad"])), /between 2 and 72/, `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal(fs.existsSync(path.join(c.out, "draft.attempt-bad.json")), false, "no draft written for a refused lifetime");
  const max = await run(signArgs(c, ["--expires-in-hours", "72", "--attempt-id", "attempt-max"]));
  assert.equal(max.approvalSummary.offerLifetimeHours, 72);
  assert.equal(Date.parse(max.approvalSummary.offerValidUntil) - Date.parse(max.approvalSummary.offerValidFrom), 72 * 3600_000, "exactly 72 h, not 72 h + slack");
  const signed = await signNow(c, ["--expires-in-hours", "72", "--attempt-id", "attempt-max"]);
  const verified = await run(["verify", "--manifest", signed.manifestPath, "--artifact", path.join(c.out, "artifact.tar.gz"), "--public-key", c.keys.publicKey, "--hub-serial", "PI-TEST-1", "--allowed-host", "releases.example.invalid"]);
  assert.equal(verified.ok, true, "a 72 h manifest passes the Hub verifier under the 72 h policy ceiling");
});

test("LIFETIME: --execute re-checks the draft on disk; an edited lifetime beyond 72 h, non-positive or malformed is never signed", async (t) => {
  const c = await toolchain(t);
  const cases = [
    ["excessive", (d) => { d.expiresAt = iso(Date.parse(d.releasedAt) + 72 * 3600_000 + 1000); }, /approved maximum is 72 h/],
    ["week", (d) => { d.expiresAt = iso(Date.parse(d.releasedAt) + 7 * 24 * 3600_000); }, /approved maximum is 72 h/],
    ["backdated", (d) => { d.releasedAt = iso(Date.parse(d.expiresAt) - 80 * 3600_000); d.activation.notBefore = d.releasedAt; }, /approved maximum is 72 h/],
    ["inverted", (d) => { d.expiresAt = d.releasedAt; }, /must be positive/],
    ["malformed", (d) => { d.expiresAt = "tomorrow"; }, /exact UTC timestamps/],
    ["expiring", (d) => { d.expiresAt = iso(Date.now() + 30 * 60_000); }, /expires within an hour/],
    ["notBefore-outside", (d) => { d.activation.notBefore = d.expiresAt; }, /notBefore must fall inside/],
  ];
  for (const [name, edit, error] of cases) {
    const attempt = `attempt-${name}`;
    const dry = await run(signArgs(c, ["--attempt-id", attempt]));
    editDraft(c, attempt, edit);
    await assert.rejects(() => run(signArgs(c, ["--attempt-id", attempt, "--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest])), error, name);
    await assert.rejects(() => run(signArgs(c, ["--attempt-id", attempt])), /./, `${name}: the edited draft cannot be re-shown either`);
    assert.equal(fs.existsSync(path.join(c.out, `manifest.${attempt}.json`)), false, `${name}: nothing signed`);
  }
});

test("REUSED DRAFT: a changed lifetime, Hub, host or start time needs a new attempt; a signed attempt is never re-signed", async (t) => {
  const c = await toolchain(t);
  const first = await run(signArgs(c, ["--expires-in-hours", "24"]));
  assert.equal((await run(signArgs(c, ["--expires-in-hours", "24"]))).approvalSummary.manifestDigest, first.approvalSummary.manifestDigest, "identical re-run shows the same frozen draft");
  await assert.rejects(() => run(signArgs(c, ["--expires-in-hours", "72"])), /different draft already exists/, "a longer lifetime is not silently replaced by the old draft");
  await assert.rejects(() => run(signArgs(c, ["--expires-in-hours", "12"])), /different draft already exists/);
  await assert.rejects(() => run(signArgs(c, ["--artifact-base-url", "https://releases.example.invalid/other"])), /different draft already exists/);
  await assert.rejects(() => run(signArgs(c, ["--not-before", "2099-01-01T00:00:00Z"])), /./, "an explicit different start time is refused");
  const signed = await run(signArgs(c, ["--execute", "--confirm-manifest-digest", first.approvalSummary.manifestDigest]));
  assert.ok(fs.existsSync(signed.manifestPath));
  await assert.rejects(() => run(signArgs(c, ["--execute", "--confirm-manifest-digest", first.approvalSummary.manifestDigest])), /EEXIST|already/, "re-executing a signed attempt never produces a second signature");
  await assert.rejects(() => run(signArgs(c)), /already signed/, "a signed attempt is not shown again as if reviewable");
  // A draft whose key id was swapped on disk is refused on execute.
  const dry2 = await run(signArgs(c, ["--attempt-id", "attempt-keyswap"]));
  editDraft(c, "attempt-keyswap", (d) => { d.signingKeyId = "TEST-OTHER"; });
  await assert.rejects(() => run(signArgs(c, ["--attempt-id", "attempt-keyswap", "--execute", "--confirm-manifest-digest", dry2.approvalSummary.manifestDigest])), /--key-id differs/);
});

test("URL APPROVAL: the summary shows the exact artifact URL and only the approved release host is ever signed", async (t) => {
  const c = await toolchain(t);
  const sha = c.prepared.record.artifactSha256;
  const dry = await run(signArgs(c));
  assert.equal(dry.approvalSummary.artifactUrl, `https://releases.example.invalid/blobs/${sha}.tar.gz`);
  assert.equal(dry.approvalSummary.approvedArtifactHost, "releases.example.invalid");
  await assert.rejects(() => run(signArgs(c, ["--attempt-id", "attempt-nohost"]).filter((x, i, a) => x !== "--approved-host" && a[i - 1] !== "--approved-host")), /--approved-host is required/);
  for (const host of ["Releases.example.invalid", "https://releases.example.invalid", "releases.example.invalid:443", "releases.example.invalid/blobs", "*.example.invalid", "localhost", "203.0.113.7", ""]) {
    await assert.rejects(() => run(signArgs(c, ["--attempt-id", "attempt-badhost"]).map((x, i, a) => (a[i - 1] === "--approved-host" ? host : x))), /--approved-host must be/, `refuses approved host ${JSON.stringify(host)}`);
  }
  const bases = {
    "wrong-host": "https://evil.example.invalid/blobs",
    "lookalike": "https://releases.example.invalid.evil.example/blobs",
    "http": "http://releases.example.invalid/blobs",
    "port": "https://releases.example.invalid:8443/blobs",
    "userinfo": "https://user@releases.example.invalid/blobs",
    "query": "https://releases.example.invalid/blobs?x=1",
    "fragment": "https://releases.example.invalid/blobs#x",
    "dotdot": "https://releases.example.invalid/blobs/../other",
    "uppercase": "https://RELEASES.example.invalid/blobs",
  };
  for (const [name, base] of Object.entries(bases)) {
    await assert.rejects(() => run(signArgs(c, ["--attempt-id", `attempt-url-${name}`, "--artifact-base-url", base])), /not an exact https:\/\/releases\.example\.invalid\//, name);
    assert.equal(fs.existsSync(path.join(c.out, `draft.attempt-url-${name}.json`)), false, `${name}: no draft written`);
  }
  // Approving a different host at execute time than at review time is refused.
  await assert.rejects(() => run(signArgs(c, ["--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest]).map((x, i, a) => (a[i - 1] === "--approved-host" ? "other.example.invalid" : x))), /not an exact https:\/\/other\.example\.invalid\//);
  // A draft whose URL was edited on disk (same digest file, different host or file name) is refused on execute.
  for (const [name, url] of [["host", `https://evil.example.invalid/blobs/${sha}.tar.gz`], ["file", `https://releases.example.invalid/blobs/${"0".repeat(64)}.tar.gz`]]) {
    const attempt = `attempt-urledit-${name}`;
    const d = await run(signArgs(c, ["--attempt-id", attempt]));
    editDraft(c, attempt, (draft) => { draft.artifactUrl = url; });
    await assert.rejects(() => run(signArgs(c, ["--attempt-id", attempt, "--execute", "--confirm-manifest-digest", d.approvalSummary.manifestDigest])), /approved release host/, name);
  }
  const signed = await run(signArgs(c, ["--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest]));
  assert.equal(signed.approvalSummary.artifactUrl, `https://releases.example.invalid/blobs/${sha}.tar.gz`, "the signed manifest carries exactly the URL that was shown");
  assert.equal(JSON.parse(fs.readFileSync(signed.manifestPath, "utf8")).payload.artifactUrl, signed.approvalSummary.artifactUrl);
});
