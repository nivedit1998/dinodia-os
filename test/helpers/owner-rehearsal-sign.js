"use strict";
// Host side of the owner-packet rehearsal: sign the EXACT built artifacts with a disposable key.
//   usage: node owner-rehearsal-sign.js <work-dir> <release-2.0.9> <release-2.0.11> <release-2.0.12>
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { main } = require("../../scripts/ota-release");

const [work, ...dirs] = process.argv.slice(2);
const HUB = "PI-E2E-1";
if (work) (async () => {
  const keys = await main(["keygen-test", "--out", path.join(work, "keys"), "--execute"]);
  const publicPem = fs.existsSync(keys.publicKey) ? fs.readFileSync(keys.publicKey, "utf8") : keys.publicKey;
  const index = { hub: HUB, keyId: keys.keyId, publicPem, trustSha: crypto.createHash("sha256").update(crypto.createPublicKey(publicPem).export({ type: "spki", format: "der" })).digest("hex"), releases: {} };
  fs.mkdirSync(path.join(work, "origin", "blobs"), { recursive: true });
  for (const [name, dir] of [["209", dirs[0]], ["2011", dirs[1]], ["212", dirs[2]]]) {
    const record = JSON.parse(fs.readFileSync(path.join(dir, "release-record.json"), "utf8"));
    const artifact = path.join(dir, "artifact.tar.gz");
    fs.copyFileSync(artifact, path.join(work, "origin", "blobs", `${record.artifactSha256}.tar.gz`));
    fs.copyFileSync(artifact, path.join(work, `${name}.tar.gz`));
    index.releases[name] = { releaseId: record.releaseId, version: record.releaseVersion, sha: record.artifactSha256, sequence: record.sequence };
    if (name === "209") continue;
    const out = path.join(work, `signed-${name}`);
    fs.mkdirSync(out);
    fs.copyFileSync(path.join(dir, "release-record.json"), path.join(out, "release-record.json"));
    const args = ["sign", "--release-record", path.join(out, "release-record.json"), "--hub", HUB, "--key-id", keys.keyId, "--signer", `file:${path.join(work, "keys", `${keys.keyId}.private.pem`)}`,
      "--public-key", keys.publicKey, "--artifact-base-url", "https://releases.example.invalid/blobs", "--attempt-id", `attempt-rehearsal-${name}`,
      "--predecessor-min", record.minimumPredecessorVersion, "--predecessor-max", record.maximumPredecessorVersion, "--window", "none", "--expires-in-hours", "24", "--approved-host", "releases.example.invalid", "--out", out];
    const dry = await main(args);
    const signed = await main([...args, "--execute", "--confirm-manifest-digest", dry.approvalSummary.manifestDigest]);
    fs.copyFileSync(signed.manifestPath, path.join(work, `manifest-${name}.json`));
  }
  fs.writeFileSync(path.join(work, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
})().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
