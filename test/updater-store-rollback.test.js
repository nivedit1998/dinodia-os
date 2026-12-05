"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Store } = require("../src/store");
const { NATIVE_AUTOMATION_STORE_VERSION } = require("../src/automations/constants");
const { checkPredecessorLoadsStore, preflightStoreCopy, hostScopeDigest } = require("../src/updater/service");

const repoRoot = path.resolve(__dirname, "..");
const tmp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-store-rollback-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

async function realStore(dir, mutate) {
  const file = path.join(dir, "dinodia.json");
  const store = new Store(file);
  await store.persist();
  if (mutate) {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    mutate(data);
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return file;
}

function fakePredecessor(dir, storeSource) {
  const root = path.join(dir, "predecessor");
  fs.mkdirSync(path.join(root, "src", "automations"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "automations", "constants.js"), `module.exports = { NATIVE_AUTOMATION_STORE_VERSION: ${NATIVE_AUTOMATION_STORE_VERSION} };\n`);
  fs.writeFileSync(path.join(root, "src", "store.js"), storeSource);
  return root;
}

test("the predecessor can read a Store written by a newer candidate (extra fields, new revocations) and loses nothing", async (t) => {
  const dir = tmp(t);
  const file = await realStore(dir, (data) => { data.candidateOnlyField = { grants: ["g1"], revoked: ["r1", "r2"] }; data.platform.candidateNested = "kept"; });
  const result = checkPredecessorLoadsStore({ previousReleasePath: repoRoot, storeFile: file, scratchRoot: path.join(dir, "scratch") });
  assert.deepEqual(result, { ok: true, version: NATIVE_AUTOMATION_STORE_VERSION });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).candidateOnlyField.revoked.length, 2, "the live file is never modified by the check");
  assert.deepEqual(fs.readdirSync(path.join(dir, "scratch")), [], "scratch copies are removed");
});

test("a predecessor that would silently drop recorded data blocks the release (it could not be rolled back safely)", async (t) => {
  const dir = tmp(t);
  const file = await realStore(dir, (data) => { data.revocationList = ["alice-device"]; });
  const lossy = fakePredecessor(dir, `
    const fs = require("node:fs");
    class Store { constructor(file) { this.file = file; this.state = JSON.parse(fs.readFileSync(file, "utf8")); delete this.state.revocationList; }
      async persist() { fs.writeFileSync(this.file, JSON.stringify(this.state)); } }
    module.exports = { Store };`);
  assert.equal(checkPredecessorLoadsStore({ previousReleasePath: lossy, storeFile: file, scratchRoot: path.join(dir, "scratch") }).ok, false);
  const resurrecting = fakePredecessor(path.join(dir, "second"), `
    const fs = require("node:fs");
    class Store { constructor(file) { this.file = file; this.state = JSON.parse(fs.readFileSync(file, "utf8")); this.state.version = this.state.version; }
      async persist() { const s = this.state; s.revocationList = []; fs.writeFileSync(this.file, JSON.stringify(s)); } }
    module.exports = { Store };`);
  assert.equal(checkPredecessorLoadsStore({ previousReleasePath: resurrecting, storeFile: file, scratchRoot: path.join(dir, "scratch2") }).ok, false, "emptying a revocation list is data loss too");
});

test("a Store newer than the predecessor understands, an unreadable predecessor, or a missing path all fail closed", async (t) => {
  const dir = tmp(t);
  const newer = await realStore(dir, (data) => { data.version = NATIVE_AUTOMATION_STORE_VERSION + 1; });
  assert.equal(checkPredecessorLoadsStore({ previousReleasePath: repoRoot, storeFile: newer, scratchRoot: path.join(dir, "s1") }).ok, false);
  const ok = await realStore(path.join(dir, "ok"), null).catch(async () => { fs.mkdirSync(path.join(dir, "ok")); return realStore(path.join(dir, "ok"), null); });
  assert.equal(checkPredecessorLoadsStore({ previousReleasePath: path.join(dir, "nothing"), storeFile: ok, scratchRoot: path.join(dir, "s2") }).ok, false);
  assert.equal(checkPredecessorLoadsStore({ previousReleasePath: "relative/path", storeFile: ok, scratchRoot: path.join(dir, "s3") }).ok, false);
  assert.equal(checkPredecessorLoadsStore({ previousReleasePath: repoRoot, storeFile: path.join(dir, "absent.json"), scratchRoot: path.join(dir, "s4") }).ok, true, "no Store yet: nothing to lose");
});

test("the candidate store preflight now also requires the predecessor to read what the candidate persisted", async (t) => {
  const dir = tmp(t);
  const dataFile = await realStore(dir, null);
  const payload = { storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION };
  const before = fs.readFileSync(dataFile, "utf8");
  const good = preflightStoreCopy(repoRoot, dataFile, payload, { scratchRoot: path.join(dir, "pf"), runAsServiceUser: false, previousReleasePath: repoRoot });
  assert.equal(good.ok, true);
  const refusing = fakePredecessor(dir, `module.exports = { Store: class { constructor() { throw new Error("cannot read"); } } };`);
  assert.throws(() => preflightStoreCopy(repoRoot, dataFile, payload, { scratchRoot: path.join(dir, "pf2"), runAsServiceUser: false, previousReleasePath: refusing }), /rollback would not preserve household data/);
  assert.equal(fs.readFileSync(dataFile, "utf8"), before, "preflight never touches the real Store");
});

test("host-scope files (Docker, Hive requirements, systemd units, installer) must be identical to the predecessor", (t) => {
  const dir = tmp(t);
  const make = (name, change = "") => {
    const root = path.join(dir, name);
    fs.mkdirSync(path.join(root, "systemd"), { recursive: true });
    fs.mkdirSync(path.join(root, "docker"), { recursive: true });
    fs.writeFileSync(path.join(root, "requirements-hive.lock"), `locked==1.0 ${change}`);
    fs.writeFileSync(path.join(root, "systemd", "dinodia-os.service"), "[Service]\n");
    fs.writeFileSync(path.join(root, "docker", "Dockerfile.x"), "FROM scratch\n");
    return root;
  };
  assert.equal(hostScopeDigest(make("a")), hostScopeDigest(make("b")));
  assert.notEqual(hostScopeDigest(make("c")), hostScopeDigest(make("d", "changed")));
});

test("STORE COMPANIONS: a Home that has recorded a deletion (security ledger next to the Store) passes both preflights; codes name the failure", async (t) => {
  const crypto = require("node:crypto");
  const dir = tmp(t);
  const dataFile = path.join(dir, "dinodia.json");
  const store = new Store(dataFile);
  await store.saveArea({ name: "Room 1" }, "r1");
  await store.saveArea({ name: "Room 2" }, "r2");
  const preview = store.areaDeletionPlan("r1");
  await store.fenceAreaDeletion(crypto.randomUUID(), { areaId: "r1", digest: preview.digest, cloudDigest: "d".repeat(64), confirmationName: "Room 1" });
  await store.flushPersist();
  const payload0 = { storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION };
  // While a fenced deletion has not yet settled into dinodia.json, loading applies the ledger and the
  // area set changes: the update fails CLOSED with a named code rather than mutate household data.
  assert.throws(() => preflightStoreCopy(repoRoot, dataFile, payload0, { scratchRoot: path.join(dir, "pf0"), runAsServiceUser: false }),
    (error) => error.code === "STORE_PREFLIGHT_STORE_CORE_DATA_CHANGED_DURING_PREFLIGHT");
  // Settled, as on Din Home 1 (deletion recorded weeks earlier): the Store file already reflects the ledger.
  const settled = new Store(dataFile);
  await settled.persist();
  await settled.flushPersist();
  assert.ok(fs.existsSync(`${dataFile}.deletion-ledger.json`), "the real Store keeps its deletion ledger beside dinodia.json");
  assert.ok(JSON.parse(fs.readFileSync(dataFile, "utf8")).deletionLedger.revision > 0);
  const snapshot = () => fs.readdirSync(dir).filter((name) => name.startsWith("dinodia.json")).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]);
  const before = snapshot();
  const payload = { storeSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION, minimumStoreSchemaVersion: NATIVE_AUTOMATION_STORE_VERSION };

  // 5 Dec 2026 Din Home 1: copying only dinodia.json made the Store refuse (area_delete_ledger_missing).
  assert.deepEqual(preflightStoreCopy(repoRoot, dataFile, payload, { scratchRoot: path.join(dir, "pf"), runAsServiceUser: false, previousReleasePath: repoRoot }), { ok: true, version: NATIVE_AUTOMATION_STORE_VERSION });
  assert.deepEqual(checkPredecessorLoadsStore({ previousReleasePath: repoRoot, storeFile: dataFile, scratchRoot: path.join(dir, "pc") }), { ok: true, version: NATIVE_AUTOMATION_STORE_VERSION });
  assert.deepEqual(snapshot(), before, "neither check touches the real Store or its companion files");

  // Failures carry a data-free code the updater reports to the Platform.
  const refusing = fakePredecessor(dir, `module.exports = { Store: class { constructor() { throw Object.assign(new Error("x"), { code: "area_delete_ledger_missing" }); } } };`);
  const back = checkPredecessorLoadsStore({ previousReleasePath: refusing, storeFile: dataFile, scratchRoot: path.join(dir, "pr") });
  assert.deepEqual(back, { ok: false, code: "PREDECESSOR_CHECK_AREA_DELETE_LEDGER_MISSING" });
  assert.throws(() => preflightStoreCopy(refusing, dataFile, payload, { scratchRoot: path.join(dir, "pf2"), runAsServiceUser: false }),
    (error) => error.code === "STORE_PREFLIGHT_AREA_DELETE_LEDGER_MISSING" && /^[A-Z0-9_-]{1,96}$/.test(error.code));
  fs.symlinkSync(path.join(dir, "elsewhere"), `${dataFile}.restore-pending`);
  assert.throws(() => preflightStoreCopy(repoRoot, dataFile, payload, { scratchRoot: path.join(dir, "pf3"), runAsServiceUser: false }), (error) => error.code === "STORE_COMPANION_UNSAFE");
});
