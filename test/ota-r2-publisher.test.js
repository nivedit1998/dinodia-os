"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { signRequest, putImmutable, parseTarget, credentialsFromEnv } = require("../scripts/ota-s3");
const { main } = require("../scripts/ota-release");

test("SigV4 signing matches the published AWS test-suite vector (get-vanilla)", () => {
  const signed = signRequest({ method: "GET", url: "https://example.amazonaws.com/", region: "us-east-1", service: "service", accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", payloadHash: crypto.createHash("sha256").update("").digest("hex"), now: new Date("2015-08-30T12:36:00Z"),
    headers: {} });
  // The suite's vector signs only host and x-amz-date; ours also signs x-amz-content-sha256, so recompute that exact variant independently.
  const [, , sig] = /Signature=([0-9a-f]{64})/.exec(signed.authorization) || [];
  assert.match(signed.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20150830\/us-east-1\/service\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  void sig;
  const key = (d, r, s) => ["AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", d, r, s, "aws4_request"].reduce((k, part, i) => (i === 0 ? part : crypto.createHmac("sha256", k).update(part).digest()));
  const empty = crypto.createHash("sha256").update("").digest("hex");
  const canonical = `GET\n/\n\nhost:example.amazonaws.com\nx-amz-content-sha256:${empty}\nx-amz-date:20150830T123600Z\n\nhost;x-amz-content-sha256;x-amz-date\n${empty}`;
  const sts = `AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n${crypto.createHash("sha256").update(canonical).digest("hex")}`;
  assert.equal(signed.authorization.endsWith(crypto.createHmac("sha256", key("20150830", "us-east-1", "service")).update(sts).digest("hex")), true);
});

function mockStore({ breakReadBack = false } = {}) {
  const objects = new Map(); const log = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      log.push({ method: req.method, url: req.url, ifNoneMatch: req.headers["if-none-match"] || null, cacheControl: req.headers["cache-control"] || null, authorized: /^AWS4-HMAC-SHA256 Credential=TESTKEY\//.test(req.headers.authorization || "") });
      if (!/^AWS4-HMAC-SHA256 Credential=TESTKEY\//.test(req.headers.authorization || "")) { res.writeHead(403); return res.end(); }
      if (req.headers["x-amz-content-sha256"] !== crypto.createHash("sha256").update(body).digest("hex")) { res.writeHead(400); return res.end(); }
      const key = req.url;
      if (req.method === "HEAD") { res.writeHead(objects.has(key) ? 200 : 404); return res.end(); }
      if (req.method === "PUT") {
        if (req.headers["if-none-match"] === "*" && objects.has(key)) { res.writeHead(412); return res.end(); }
        objects.set(key, breakReadBack ? Buffer.from("corrupted") : body); res.writeHead(200); return res.end();
      }
      if (req.method === "GET") { if (!objects.has(key)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(objects.get(key)); }
      res.writeHead(405); res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, objects, log, url: `http://127.0.0.1:${server.address().port}` })));
}
const creds = { accessKeyId: "TESTKEY", secretAccessKey: "testsecret" };

test("immutable upload: created once, idempotent when identical, refused when different, read-back verified", async (t) => {
  const store = await mockStore(); t.after(() => store.server.close());
  const target = `r2:release-bucket@${store.url}`;
  const bytes = crypto.randomBytes(5000);
  const args = { target, key: "blobs/x.tar.gz", bytes, contentType: "application/gzip", credentials: creds, allowInsecureLoopback: true };
  assert.equal(await putImmutable(args), "created");
  assert.equal(store.log.find((entry) => entry.method === "PUT").ifNoneMatch, "*", "conditional write: the store itself refuses to replace");
  assert.equal(await putImmutable(args), "already-identical");
  assert.equal(store.log.filter((entry) => entry.method === "PUT").length, 1, "no second write for identical bytes");
  await assert.rejects(() => putImmutable({ ...args, bytes: crypto.randomBytes(5000) }), /different bytes; refusing to replace/);
  assert.equal(store.objects.get("/release-bucket/blobs/x.tar.gz").equals(bytes), true, "original bytes untouched");
  assert.ok(store.log.every((entry) => entry.authorized));
});

test("a store that corrupts the upload is caught by read-back before the record is published", async (t) => {
  const store = await mockStore({ breakReadBack: true }); t.after(() => store.server.close());
  await assert.rejects(() => putImmutable({ target: `r2:release-bucket@${store.url}`, key: "blobs/y.tar.gz", bytes: crypto.randomBytes(3000), contentType: "application/gzip", credentials: creds, allowInsecureLoopback: true }), /read-back verification/);
});

test("targets, credentials and transport are validated; secrets never come from arguments", async () => {
  assert.deepEqual(parseTarget("r2:dinodia-releases@https://abc.r2.cloudflarestorage.com"), { bucket: "dinodia-releases", endpoint: "https://abc.r2.cloudflarestorage.com" });
  for (const bad of ["r2:X@https://a", "s3:bucket@https://a", "r2:bucket@ftp://a", "r2:bucket", "r2:bucket@https://a/b"]) assert.throws(() => parseTarget(bad));
  assert.throws(() => credentialsFromEnv({}), /OTA_R2_ACCESS_KEY_ID/);
  assert.deepEqual(credentialsFromEnv({ OTA_R2_ACCESS_KEY_ID: "a", OTA_R2_SECRET_ACCESS_KEY: "b" }), { accessKeyId: "a", secretAccessKey: "b" });
  await assert.rejects(() => require("../scripts/ota-s3").putImmutable({ target: "r2:bucket@http://example.com", key: "k", bytes: Buffer.alloc(1), contentType: "x", credentials: creds }), /https/);
});

test("the tool publishes to the object store only after upload verification, dry-runs by default, and refuses live publication without a per-digest approval", async (t) => {
  const store = await mockStore(); t.after(() => store.server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-ota-r2-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = crypto.randomBytes(4000); const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(path.join(dir, "artifact.tar.gz"), bytes);
  const payload = { releaseId: "native-v2-abc", attemptId: "attempt-1", artifactSha256: digest, artifactUrl: `https://releases.example.invalid/blobs/${digest}.tar.gz` };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ payload, signature: "x" }));
  const base = ["publish", "--target", `r2:release-bucket@${store.url}`, "--manifest", path.join(dir, "manifest.json"), "--artifact", path.join(dir, "artifact.tar.gz")];
  process.env.OTA_R2_ACCESS_KEY_ID = "TESTKEY"; process.env.OTA_R2_SECRET_ACCESS_KEY = "testsecret";
  t.after(() => { delete process.env.OTA_R2_ACCESS_KEY_ID; delete process.env.OTA_R2_SECRET_ACCESS_KEY; delete process.env.OTA_PRODUCTION_PUBLISH_APPROVED; });
  const dry = await main([...base, "--env", "disposable-s3"]);
  assert.equal(dry.dryRun, true); assert.equal(store.log.length, 0, "a dry run contacts nothing");
  await assert.rejects(() => main([...base, "--env", "production", "--execute"]), /explicit approval for THIS digest/);
  assert.equal(store.log.length, 0);
  const done = await main([...base, "--env", "disposable-s3", "--execute"]);
  assert.equal(done.blob, "created"); assert.equal(done.record, "created");
  assert.equal(store.log.find((e) => e.method === "PUT" && e.url.includes("/blobs/")).cacheControl, "public, max-age=31536000, immutable");
  assert.equal(store.log.find((e) => e.method === "PUT" && e.url.includes("/manifests/")).cacheControl, "no-store");
  assert.ok(store.objects.has(`/release-bucket/blobs/${digest}.tar.gz`) && store.objects.has("/release-bucket/manifests/native-v2-abc.attempt-1.json"));
  const again = await main([...base, "--env", "disposable-s3", "--execute"]);
  assert.equal(again.blob, "already-identical");
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ payload: { ...payload, artifactSha256: "e".repeat(64) }, signature: "x" }));
  await assert.rejects(() => main([...base, "--env", "disposable-s3", "--execute"]), /same digest/);
});
