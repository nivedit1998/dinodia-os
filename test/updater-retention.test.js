"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { planRetention, applyRetention, installerRollbackTarget } = require("../src/updater/retention");

const id = (n) => `native-v2-${String(n).padStart(24, "0")}`;
function tree(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-retention-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const releases = path.join(root, "releases"); const updater = path.join(root, "updater"); const outside = path.join(root, "outside");
  for (const dir of [releases, updater, outside]) fs.mkdirSync(dir);
  return { root, releases, updater, outside };
}

test("retention keeps the protected releases and removes only identified managed software", (t) => {
  const { releases, updater, outside } = tree(t);
  for (const n of [1, 2, 3, 4]) fs.mkdirSync(path.join(releases, id(n)));
  for (const n of [1, 2, 3]) fs.mkdirSync(path.join(updater, id(n)));
  fs.mkdirSync(path.join(outside, id(9)));
  fs.symlinkSync(path.join(outside, id(9)), path.join(releases, id(9)));            // a symlinked "release" is never followed or removed
  fs.symlinkSync(path.join(releases, id(1)), path.join(releases, "previous-20261101T000000Z-1"));
  fs.symlinkSync(path.join(releases, id(3)), path.join(releases, "previous-20261103T000000Z-3"));
  fs.symlinkSync(path.join(outside, id(9)), path.join(releases, "previous-20261104T000000Z-9")); // points outside: never touched
  fs.mkdirSync(path.join(releases, "previous-20250101T000000Z-7"));                  // legacy tree: never touched
  fs.mkdirSync(path.join(releases, `.stage-${id(1)}-Ab12Cd`));
  fs.writeFileSync(path.join(releases, "dinodia.json"), "{}");                       // anything unknown stays
  const plan = planRetention({ releaseRoot: releases, keep: [id(4), id(3)], updaterReleaseRoot: updater, updaterKeep: [id(3)] });
  const removed = applyRetention(plan).sort();
  assert.deepEqual(removed, [`.stage-${id(1)}-Ab12Cd`, id(1), id(1), id(2), id(2), "previous-20261101T000000Z-1"].sort());
  assert.deepEqual(fs.readdirSync(releases).sort(), [id(3), id(4), id(9), "dinodia.json", "previous-20250101T000000Z-7", "previous-20261103T000000Z-3", "previous-20261104T000000Z-9"].sort());
  assert.deepEqual(fs.readdirSync(updater), [id(3)]);
  assert.ok(fs.existsSync(path.join(outside, id(9))), "a symlink target outside the root is never removed");
});

test("the installer rollback target is the newest previous-* link to an existing release other than the running one", (t) => {
  const { releases } = tree(t);
  for (const n of [1, 2, 3]) fs.mkdirSync(path.join(releases, id(n)));
  fs.symlinkSync(path.join(releases, id(1)), path.join(releases, "previous-20261101T000000Z-1"));
  fs.symlinkSync(path.join(releases, id(2)), path.join(releases, "previous-20261102T000000Z-2"));
  fs.symlinkSync(path.join(releases, id(3)), path.join(releases, "previous-20261103T000000Z-3"));
  assert.equal(installerRollbackTarget(releases, id(3)), id(2), "a link to the running release is skipped");
  assert.equal(installerRollbackTarget(releases, id(9)), id(3));
  fs.rmSync(path.join(releases, id(3)), { recursive: true });
  assert.equal(installerRollbackTarget(releases, id(9)), id(2), "a dangling link is skipped");
});

test("planning changes nothing; applying re-checks each entry", (t) => {
  const { releases } = tree(t);
  fs.mkdirSync(path.join(releases, id(1)));
  const plan = planRetention({ releaseRoot: releases, keep: [] });
  assert.equal(plan.remove.length, 1);
  assert.ok(fs.existsSync(path.join(releases, id(1))), "plan is read-only");
  fs.rmSync(path.join(releases, id(1)), { recursive: true });
  fs.symlinkSync(releases, path.join(releases, id(1)));   // swapped for a symlink after planning
  assert.deepEqual(applyRetention(plan), [], "a swapped entry is not removed");
  assert.ok(fs.lstatSync(path.join(releases, id(1))).isSymbolicLink());
});

test("keepAllReleases: when the rollback target is unknown no release directory or valid installer link is removed; dangling links, stages and old updater copies still are", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-retention-keepall-"));
  try {
    const releases = path.join(root, "releases"); const updater = path.join(root, "updater");
    fs.mkdirSync(releases); fs.mkdirSync(updater);
    const id = (n) => `native-v2-${String(n).padStart(24, "0")}`;
    for (const n of [1, 2, 3]) fs.mkdirSync(path.join(releases, id(n)));
    fs.symlinkSync(path.join(releases, id(2)), path.join(releases, "previous-20261201T000000Z-2"));
    fs.symlinkSync(path.join(releases, id(9)), path.join(releases, "previous-20261202T000000Z-9")); // dangling
    fs.mkdirSync(path.join(releases, `.stage-${id(1)}-Ab12Cd`));
    for (const n of [1, 3]) fs.mkdirSync(path.join(updater, id(n)));
    const plan = planRetention({ releaseRoot: releases, keep: [id(1)], keepAllReleases: true, updaterReleaseRoot: updater, updaterKeep: [id(3)] });
    const removed = plan.remove.map((e) => `${e.kind}:${e.name}`).sort();
    assert.deepEqual(removed, ["previous-link:previous-20261202T000000Z-9", `stage:.stage-${id(1)}-Ab12Cd`, `updater-release:${id(1)}`].sort());
    applyRetention(plan);
    for (const n of [1, 2, 3]) assert.ok(fs.existsSync(path.join(releases, id(n))));
    assert.ok(fs.existsSync(path.join(releases, "previous-20261201T000000Z-2")));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("abandoned installer staging folders (.staging-*) are removed, the running release is not", (t) => {
  const { releases } = tree(t);
  fs.mkdirSync(path.join(releases, id(1)));
  fs.mkdirSync(path.join(releases, `.staging-${id(7)}-38119`));
  fs.mkdirSync(path.join(releases, "unrelated"));
  const plan = planRetention({ releaseRoot: releases, keep: [id(1)] });
  assert.deepEqual(plan.remove.map((entry) => entry.name), [`.staging-${id(7)}-38119`]);
  applyRetention(plan);
  assert.equal(fs.existsSync(path.join(releases, id(1))), true);
  assert.equal(fs.existsSync(path.join(releases, "unrelated")), true);
  assert.equal(fs.existsSync(path.join(releases, `.staging-${id(7)}-38119`)), false);
});
