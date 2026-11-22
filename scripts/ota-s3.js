"use strict";

// Minimal S3-compatible client (AWS Signature V4) for the release publisher, used with Cloudflare R2.
// No dependencies. Credentials come only from the environment (OTA_R2_ACCESS_KEY_ID /
// OTA_R2_SECRET_ACCESS_KEY), never from arguments, files in the repo or logs.
// Immutability: objects are written with `If-None-Match: *` so an existing key can never be replaced,
// and every upload is read back and hashed before the release record is published.

const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");

const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

function encodePath(pathname) {
  return pathname.split("/").map((part) => encodeURIComponent(decodeURIComponent(part)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
}

/** SigV4 Authorization for a request; returns the headers to send (lower-case names). */
function signRequest({ method, url, region = "auto", service = "s3", accessKeyId, secretAccessKey, payloadHash, headers = {}, now = new Date() }) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const merged = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host: target.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(merged).sort();
  const canonicalHeaders = names.map((name) => `${name}:${merged[name]}\n`).join("");
  const signedHeaders = names.join(";");
  const query = [...target.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const canonicalRequest = [method, encodePath(target.pathname), query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return { ...merged, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

function request({ method, url, body = null, headers = {}, credentials, region, maxBytes = 300 * 1024 * 1024, allowInsecureLoopback = false }) {
  const target = new URL(url);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname);
  if (target.protocol !== "https:" && !(allowInsecureLoopback && loopback && target.protocol === "http:")) throw new Error("the object store endpoint must be https");
  const payload = body ?? Buffer.alloc(0);
  const signed = signRequest({ method, url, region, accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey, payloadHash: sha256Hex(payload), headers: { ...headers, ...(body ? { "content-length": payload.length } : {}) } });
  const transport = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(target, { method, headers: signed }, (res) => {
      const chunks = []; let size = 0;
      res.on("data", (chunk) => { size += chunk.length; if (size > maxBytes) { res.destroy(new Error("object exceeds the size bound")); return; } chunks.push(chunk); });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.setTimeout(120_000, () => req.destroy(new Error("object store request timed out")));
    req.on("error", reject);
    if (body) req.write(payload);
    req.end();
  });
}

function credentialsFromEnv(env = process.env) {
  const accessKeyId = env.OTA_R2_ACCESS_KEY_ID; const secretAccessKey = env.OTA_R2_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error("set OTA_R2_ACCESS_KEY_ID and OTA_R2_SECRET_ACCESS_KEY in the environment (a bucket-scoped publisher token)");
  return { accessKeyId, secretAccessKey };
}

/** target form: r2:BUCKET@https://ACCOUNT_ID.r2.cloudflarestorage.com */
function parseTarget(target) {
  const match = /^r2:([a-z0-9][a-z0-9-]{2,62})@(https?:\/\/[^/\s]+)$/.exec(target);
  if (!match) throw new Error("r2 target must look like r2:BUCKET@https://ACCOUNT_ID.r2.cloudflarestorage.com");
  return { bucket: match[1], endpoint: match[2] };
}

/**
 * Upload one immutable object. Returns "created" or "already-identical"; throws if the key exists with
 * different bytes, or if read-back verification fails. Never overwrites.
 */
async function putImmutable({ target, key, bytes, contentType, cacheControl = null, credentials, region = "auto", allowInsecureLoopback = false }) {
  const { bucket, endpoint } = parseTarget(target);
  const url = `${endpoint}/${bucket}/${key}`;
  const common = { credentials, region, allowInsecureLoopback };
  const digest = sha256Hex(bytes);
  const head = await request({ method: "HEAD", url, ...common });
  let outcome = "created";
  if (head.status === 200) outcome = "already-identical";
  else if (head.status !== 404) throw new Error(`object store HEAD failed (${head.status})`);
  if (outcome === "created") {
    const put = await request({ method: "PUT", url, body: bytes, headers: { "content-type": contentType, "if-none-match": "*", ...(cacheControl ? { "cache-control": cacheControl } : {}) }, ...common });
    if (put.status === 412) outcome = "already-identical"; // lost a race: verified below
    else if (put.status < 200 || put.status >= 300) throw new Error(`object store PUT failed (${put.status})`);
  }
  const back = await request({ method: "GET", url, ...common });
  if (back.status !== 200 || sha256Hex(back.body) !== digest) {
    throw new Error(outcome === "created" ? "uploaded bytes failed read-back verification; the release record was NOT published" : "an object already exists at this key with different bytes; refusing to replace it");
  }
  return outcome;
}

module.exports = { signRequest, putImmutable, parseTarget, credentialsFromEnv, sha256Hex };
