"use strict";

const crypto = require("node:crypto");

const PAYLOAD_KEYS = Object.freeze([
  "version", "releaseId", "releaseVersion", "channel", "targetArch",
  "minimumApiVersion", "apiVersion", "minimumStoreSchemaVersion",
  "storeSchemaVersion", "artifactUrl", "artifactSha256", "signingKeyId",
  "releasedAt", "expiresAt", "rollbackPolicy", "attemptId",
]);

// Manifest v2 (OTA). v1 stays verifiable for the legacy single-shot path; an
// updater that only knows v1 rejects every v2 envelope by shape, so the new
// rollback semantics can never be triggered by an old updater and vice versa.
const PAYLOAD_KEYS_V2 = Object.freeze([
  ...PAYLOAD_KEYS, "sequence", "sourceCommit", "artifactSize", "targetHubSerials",
  "minimumPredecessorVersion", "maximumPredecessorVersion", "storeWriteCompatibility", "activation",
]);
const V2_ROLLBACK_POLICY = "restore-previous-release-keep-store";
const V2_STORE_COMPATIBILITY = "backward-compatible-writes";
// D29 (owner, 22 Nov 2026): an update offer is valid for 24 h by default and never more than 72 h.
// The Mac signing tool, the trust policy builder and the Hub policy loader all use this one ceiling.
const APPROVED_MAX_MANIFEST_LIFETIME_MS = 72 * 60 * 60 * 1000;
const MAX_TARGET_HUBS = 100;
const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function strictUtc(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return false;
  const wholeSecond = `${value.slice(0, 19)}Z`;
  const time = Date.parse(wholeSecond);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

function compareVersions(left, right) {
  const parse = (value) => {
    if (typeof value !== "string") return null;
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    if (!match) return null;
    const prerelease = match[4] ? match[4].split(".") : [];
    if (prerelease.some((part) => !part || !/^[0-9A-Za-z-]+$/.test(part) || /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
    return { numbers: match.slice(1, 4).map(BigInt), prerelease };
  };
  const a = parse(left); const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] < b.numbers[index] ? -1 : 1;
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  for (let index = 0; index < Math.min(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftPart = a.prerelease[index]; const rightPart = b.prerelease[index];
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart); const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) return BigInt(leftPart) < BigInt(rightPart) ? -1 : 1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length < b.prerelease.length ? -1 : 1;
}

function fail(code) { return { ok: false, code }; }

/** Verify a bounded signed release description without performing I/O or logging its URL. */
function verifyReleaseManifest(envelope, policy, {
  now = Date.now(), activeRelease = null, usedAttemptIds = [], requireVersion = 1,
  hubSerial = null, sequenceFloor = 0, burnedReleaseIds = [],
} = {}) {
  if (!Number.isFinite(now)) return fail("CLOCK_UNAVAILABLE");
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)
    || Object.keys(envelope).sort().join("\n") !== "payload\nsignature"
    || !envelope.payload || typeof envelope.payload !== "object" || Array.isArray(envelope.payload)) return fail("MANIFEST_SHAPE_INVALID");
  const payload = envelope.payload;
  const expectedKeys = payload.version === 2 ? PAYLOAD_KEYS_V2 : PAYLOAD_KEYS;
  if (Object.keys(payload).sort().join("\n") !== [...expectedKeys].sort().join("\n")) return fail("MANIFEST_SHAPE_INVALID");
  if (payload.version < requireVersion) return fail("MANIFEST_VERSION_UNSUPPORTED");
  if ((payload.version !== 1 && payload.version !== 2) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(String(payload.releaseId || ""))
    || String(payload.releaseId).includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(String(payload.attemptId || ""))) return fail("MANIFEST_ID_INVALID");
  if (payload.channel !== policy?.approvedChannel || payload.targetArch !== policy?.targetArch
    || !Number.isSafeInteger(payload.apiVersion) || payload.apiVersion !== policy?.apiVersion
    || !Number.isSafeInteger(payload.minimumApiVersion) || payload.minimumApiVersion < 1 || payload.minimumApiVersion > payload.apiVersion
    || !Number.isSafeInteger(payload.storeSchemaVersion) || payload.storeSchemaVersion !== policy?.storeSchemaVersion
    || !Number.isSafeInteger(payload.minimumStoreSchemaVersion) || payload.minimumStoreSchemaVersion < 1 || payload.minimumStoreSchemaVersion > payload.storeSchemaVersion) return fail("TARGET_OR_COMPATIBILITY_MISMATCH");
  if (typeof payload.artifactSha256 !== "string" || !/^[a-f0-9]{64}$/.test(payload.artifactSha256)
    || typeof payload.signingKeyId !== "string" || payload.signingKeyId !== policy?.signingKeyId
    || payload.rollbackPolicy !== (payload.version === 2 ? V2_ROLLBACK_POLICY : "restore-previous-release")) return fail("ARTIFACT_POLICY_INVALID");
  let artifact;
  try { artifact = new URL(payload.artifactUrl); } catch { return fail("ARTIFACT_URL_INVALID"); }
  if (artifact.protocol !== "https:" || !policy?.allowedArtifactHosts?.includes(artifact.hostname.toLowerCase())
    || artifact.username || artifact.password || artifact.hash || artifact.port && artifact.port !== "443"
    || artifact.pathname === "/" || artifact.pathname.includes("\\") || artifact.pathname.split("/").some((part) => part === "." || part === "..")) return fail("ARTIFACT_URL_INVALID");
  if (!strictUtc(payload.releasedAt) || !strictUtc(payload.expiresAt)) return fail("MANIFEST_TIME_INVALID");
  const releasedAt = Date.parse(payload.releasedAt); const expiresAt = Date.parse(payload.expiresAt);
  const maxLifetime = Number(policy?.maxManifestLifetimeMs || APPROVED_MAX_MANIFEST_LIFETIME_MS);
  if (releasedAt > now || expiresAt <= now || expiresAt <= releasedAt || expiresAt - releasedAt > maxLifetime) return fail("MANIFEST_EXPIRED_OR_UNBOUNDED");
  if (payload.version === 2) {
    const v2 = verifyV2Fields(payload, { hubSerial });
    if (!v2.ok) return v2;
    if (Date.parse(payload.activation.notBefore) >= expiresAt) return fail("ACTIVATION_INVALID");
  }
  if (typeof envelope.signature !== "string" || !/^[A-Za-z0-9_-]{80,100}$/.test(envelope.signature)) return fail("MANIFEST_SIGNATURE_INVALID");
  let publicKey;
  try {
    const configuredKey = policy?.releaseSigningPublicKey;
    publicKey = configuredKey?.type === "public" ? configuredKey : crypto.createPublicKey(configuredKey);
  } catch { return fail("SIGNING_KEY_UNAVAILABLE"); }
  if (publicKey.asymmetricKeyType !== "ed25519") return fail("SIGNING_KEY_INVALID");
  let signature;
  try { signature = Buffer.from(envelope.signature, "base64url"); } catch { return fail("MANIFEST_SIGNATURE_INVALID"); }
  let verified = false;
  try { verified = crypto.verify(null, Buffer.from(canonicalJson(payload), "utf8"), publicKey, signature); } catch {}
  if (!verified) return fail("MANIFEST_SIGNATURE_INVALID");

  const priorVersion = activeRelease?.releaseVersion;
  const manifestDigest = crypto.createHash("sha256").update(canonicalJson(payload)).digest("hex");
  if (activeRelease?.releaseId === payload.releaseId && activeRelease?.manifestDigest === manifestDigest) {
    return { ok: true, idempotent: true, payload, manifestDigest };
  }
  if (Array.isArray(usedAttemptIds) && usedAttemptIds.some((entry) => {
    if (typeof entry === "string") return entry === payload.attemptId;
    return entry && entry.attemptId === payload.attemptId && strictUtc(entry.expiresAt) && Date.parse(entry.expiresAt) > now;
  })) return fail("MANIFEST_REPLAYED");
  if (priorVersion) {
    const order = compareVersions(payload.releaseVersion, priorVersion);
    if (order === null || order <= 0) return fail("RELEASE_DOWNGRADE_OR_REPLAY");
  } else if (compareVersions(payload.releaseVersion, "0.0.0") === null) return fail("RELEASE_VERSION_INVALID");
  if (payload.version === 2) {
    // Anti-downgrade state lives in the root updater's own state file, never in the
    // application tree or Store, so an application rollback cannot rewind it.
    if (Array.isArray(burnedReleaseIds) && burnedReleaseIds.includes(payload.releaseId)) return fail("RELEASE_PREVIOUSLY_ATTEMPTED");
    if (payload.sequence <= Number(sequenceFloor || 0)) return fail("SEQUENCE_NOT_NEWER");
    if (!priorVersion) return fail("PREDECESSOR_UNKNOWN");
    const low = compareVersions(priorVersion, payload.minimumPredecessorVersion);
    const high = compareVersions(priorVersion, payload.maximumPredecessorVersion);
    if (low === null || high === null || low < 0 || high > 0) return fail("PREDECESSOR_UNSUPPORTED");
  }
  return { ok: true, idempotent: false, payload, manifestDigest };
}

function verifyV2Fields(payload, { hubSerial }) {
  if (!Number.isSafeInteger(payload.sequence) || payload.sequence < 1) return fail("SEQUENCE_INVALID");
  if (typeof payload.sourceCommit !== "string" || !/^[a-f0-9]{40}$/.test(payload.sourceCommit)) return fail("SOURCE_COMMIT_INVALID");
  if (!Number.isSafeInteger(payload.artifactSize) || payload.artifactSize < 1024 || payload.artifactSize > MAX_ARTIFACT_BYTES) return fail("ARTIFACT_SIZE_INVALID");
  if (payload.storeWriteCompatibility !== V2_STORE_COMPATIBILITY) return fail("STORE_COMPATIBILITY_UNSUPPORTED");
  if (compareVersions(payload.minimumPredecessorVersion, payload.maximumPredecessorVersion) === null
    || compareVersions(payload.minimumPredecessorVersion, payload.maximumPredecessorVersion) > 0
    || compareVersions(payload.maximumPredecessorVersion, payload.releaseVersion) >= 0) return fail("PREDECESSOR_RANGE_INVALID");
  const serials = payload.targetHubSerials;
  if (!Array.isArray(serials) || serials.length < 1 || serials.length > MAX_TARGET_HUBS
    || new Set(serials).size !== serials.length || serials.some((serial) => typeof serial !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(serial))) return fail("TARGET_HUBS_INVALID");
  if (typeof hubSerial !== "string" || !hubSerial || !serials.includes(hubSerial)) return fail("HUB_NOT_AUTHORIZED");
  const activation = payload.activation;
  if (!activation || typeof activation !== "object" || Array.isArray(activation)
    || Object.keys(activation).sort().join("\n") !== "jitterSeconds\nnotBefore\nwindow"
    || !strictUtc(activation.notBefore) || !Number.isSafeInteger(activation.jitterSeconds)
    || activation.jitterSeconds < 0 || activation.jitterSeconds > 6 * 3600) return fail("ACTIVATION_INVALID");
  if (activation.window !== null) {
    const window = activation.window;
    if (!window || typeof window !== "object" || Array.isArray(window)
      || Object.keys(window).sort().join("\n") !== "endMinute\nstartMinute\ntimeZone"
      || typeof window.timeZone !== "string" || !/^[A-Za-z_]+(?:\/[A-Za-z_+-]+){0,2}$/.test(window.timeZone)
      || !Number.isSafeInteger(window.startMinute) || !Number.isSafeInteger(window.endMinute)
      || window.startMinute < 0 || window.startMinute > 1439 || window.endMinute < 1 || window.endMinute > 1440
      || window.startMinute === window.endMinute) return fail("ACTIVATION_INVALID");
    try { new Intl.DateTimeFormat("en-GB", { timeZone: window.timeZone }); } catch { return fail("ACTIVATION_INVALID"); }
  }
  return { ok: true };
}

function verifyArtifactDigest(bytes, expectedSha256) {
  return Buffer.isBuffer(bytes) && typeof expectedSha256 === "string" && /^[a-f0-9]{64}$/.test(expectedSha256)
    && crypto.timingSafeEqual(crypto.createHash("sha256").update(bytes).digest(), Buffer.from(expectedSha256, "hex"));
}

module.exports = { PAYLOAD_KEYS, PAYLOAD_KEYS_V2, V2_ROLLBACK_POLICY, V2_STORE_COMPATIBILITY, APPROVED_MAX_MANIFEST_LIFETIME_MS, MAX_TARGET_HUBS, MAX_ARTIFACT_BYTES, canonicalJson, strictUtc, compareVersions, verifyReleaseManifest, verifyArtifactDigest };
