"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { run } = require("../scripts/ota-token-signing-check");

// A throw-away software key stands in for the token ONLY to prove the harness; the live test uses the real token.
test("the token test passes for a signer that yields raw Ed25519 and fails closed for wrong key type, bad signatures and failing signers", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-token-test-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pair = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(dir, "pub.pem"), pair.publicKey.export({ type: "spki", format: "pem" }));
  fs.writeFileSync(path.join(dir, "priv.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const signer = path.join(dir, "signer.js");
  fs.writeFileSync(signer, `const c=require("crypto"),f=require("fs");const k=c.createPrivateKey(f.readFileSync(${JSON.stringify(path.join(dir, "priv.pem"))},"utf8"));let b=[];process.stdin.on("data",d=>b.push(d)).on("end",()=>process.stdout.write(c.sign(null,Buffer.concat(b),k).toString("base64url")));`);
  const report = run({ signer: `external:${process.execPath} ${signer}`, publicKeyPath: path.join(dir, "pub.pem") });
  assert.equal(report.verdict, "PASS");
  assert.equal(report.rawSignatureBytes, 64);
  assert.equal(report.hubVerifierRejectsTamperedPayload, true);
  assert.equal(JSON.stringify(report).includes("PRIVATE"), false);
  const other = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(dir, "other.pem"), other.publicKey.export({ type: "spki", format: "pem" }));
  assert.equal(run({ signer: `external:${process.execPath} ${signer}`, publicKeyPath: path.join(dir, "other.pem") }).verdict, "FAIL", "a signature by a different key");
  fs.writeFileSync(path.join(dir, "ec.pem"), crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }));
  assert.throws(() => run({ signer: `external:${process.execPath} ${signer}`, publicKeyPath: path.join(dir, "ec.pem") }), /requires Ed25519/);
  assert.throws(() => run({ signer: `file:${path.join(dir, "priv.pem")}`, publicKeyPath: path.join(dir, "pub.pem") }), /never a file key/);
  assert.throws(() => run({ signer: "external:/nonexistent-token-signer", publicKeyPath: path.join(dir, "pub.pem") }), /failed or was cancelled/);
  assert.throws(() => run({ signer: `external:${process.execPath} ${signer}`, publicKeyPath: path.join(dir, "priv.pem") }), /PUBLIC key/);
});
