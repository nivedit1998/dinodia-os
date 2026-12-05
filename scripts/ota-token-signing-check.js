#!/usr/bin/env node
"use strict";

/**
 * Disposable hardware-token signing test (D29-1). It never touches a release, a Hub, Platform or
 * Cloudflare. It signs a clearly fake manifest with the SIGNER YOU PASS (stdin = canonical bytes,
 * stdout = base64url raw Ed25519 signature), then checks the bytes with the Hub's own verifier
 * (src/updater/releaseManifest.js) using the PUBLIC key exported from the token.
 *
 *   node scripts/ota-token-signing-check.js --signer "external:/path/to/sign-with-token.sh" \
 *        --public-key /path/to/token-public.pem [--out report.json]
 *
 * Pass = the real Hub verifier says ok for the genuine signature AND rejects a one-bit-changed payload.
 * The report contains only the public-key fingerprint and results; nothing secret.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { canonicalJson, verifyReleaseManifest, V2_ROLLBACK_POLICY, V2_STORE_COMPATIBILITY } = require("../src/updater/releaseManifest");
const { NATIVE_AUTOMATION_STORE_VERSION } = require("../src/automations/constants");

function signWith(signer, bytes) {
  if (!signer.startsWith("external:")) throw new Error("--signer must be external:COMMAND (the approved live signer is never a file key)");
  // `external:["/abs/prog","arg",...]` (JSON, safe for paths with spaces) or a plain space-separated command.
  const command = signer.slice(9);
  let parts;
  if (command.startsWith("[")) {
    try { parts = JSON.parse(command); } catch { parts = null; }
    if (!Array.isArray(parts) || !parts.length || parts.some((part) => typeof part !== "string")) throw new Error("--signer external:[...] must be a JSON array of strings");
  } else parts = command.split(" ").filter(Boolean);
  const [binary, ...args] = parts;
  // PIN and touch prompts go to the terminal (stderr is passed through); stdout carries only the signature.
  const result = spawnSync(binary, args, { input: bytes, stdio: ["pipe", "pipe", "inherit"], encoding: "utf8", timeout: 180_000, maxBuffer: 4096, env: { PATH: process.env.PATH, LANG: "C", HOME: process.env.HOME } });
  if (result.error || result.status !== 0) throw new Error("the signer failed or was cancelled (touch/PIN not given?)");
  return result.stdout.trim();
}

function run({ signer, publicKeyPath, now = Date.now() }) {
  const pem = fs.readFileSync(publicKeyPath, "utf8");
  if (pem.includes("PRIVATE KEY")) throw new Error("pass the PUBLIC key");
  const publicKey = crypto.createPublicKey(pem);
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error(`the token key is ${publicKey.asymmetricKeyType}; the Hub verifier requires Ed25519`);
  const fingerprint = crypto.createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const sha = crypto.createHash("sha256").update("token-signing-test").digest("hex");
  const payload = {
    version: 2, releaseId: "native-v2-0000000000000000000token", releaseVersion: "9.9.9", channel: "stable", targetArch: "aarch64", minimumApiVersion: 2, apiVersion: 2,
    minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, artifactUrl: `https://token-test.example.invalid/blobs/${sha}.tar.gz`,
    artifactSha256: sha, artifactSize: 4096, signingKeyId: "TOKEN-TEST", releasedAt: iso(now - 60_000), expiresAt: iso(now + 3600_000), rollbackPolicy: V2_ROLLBACK_POLICY,
    attemptId: `token-test-${now}`, sequence: 1, sourceCommit: "0".repeat(40), targetHubSerials: ["TOKEN-TEST-HUB"], minimumPredecessorVersion: "9.0.0", maximumPredecessorVersion: "9.9.8",
    storeWriteCompatibility: V2_STORE_COMPATIBILITY, activation: { notBefore: iso(now - 60_000), jitterSeconds: 0, window: null },
  };
  const canonical = Buffer.from(canonicalJson(payload), "utf8");
  const signature = signWith(signer, canonical);
  const policy = { enabled: true, approvedChannel: "stable", targetArch: "aarch64", apiVersion: 2, storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, signingKeyId: "TOKEN-TEST",
    releaseSigningPublicKey: publicKey, allowedArtifactHosts: ["token-test.example.invalid"] };
  const context = { now, requireVersion: 2, hubSerial: "TOKEN-TEST-HUB", sequenceFloor: 0, activeRelease: { releaseId: "x", releaseVersion: "9.9.0", manifestDigest: null } };
  const genuine = verifyReleaseManifest({ payload, signature }, policy, context);
  const tampered = verifyReleaseManifest({ payload: { ...payload, artifactSize: 4097 }, signature }, policy, context);
  const sizeOk = Buffer.from(signature, "base64url").length === 64;
  const report = {
    fakeManifestOnly: true, publicKeyFingerprintSha256: fingerprint, rawSignatureBytes: Buffer.from(signature, "base64url").length,
    hubVerifierAcceptsGenuine: genuine.ok === true, hubVerifierRejectsTamperedPayload: tampered.ok === false && tampered.code === "MANIFEST_SIGNATURE_INVALID",
    verdict: genuine.ok === true && sizeOk && tampered.ok === false ? "PASS" : "FAIL", genuineCode: genuine.ok ? null : genuine.code,
  };
  return report;
}

if (require.main === module) {
  const get = (name) => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1] : null; };
  try {
    const report = run({ signer: get("--signer") || "", publicKeyPath: get("--public-key") || "" });
    if (get("--out")) fs.writeFileSync(get("--out"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.verdict === "PASS" ? 0 : 1;
  } catch (error) { process.stderr.write(`token signing test stopped: ${error.message}\n`); process.exitCode = 2; }
}

module.exports = { run };
