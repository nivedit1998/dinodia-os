"use strict";

// Hub software retention (owner decision, 4 December 2026): a Hub keeps its running release and
// at most ONE previous installed release for local rollback, plus one temporary candidate while an
// update is in progress. The Mac keeps the master release archive.
//
// This module only ever removes updater-managed SOFTWARE:
//   * immutable release directories named native-v2-<24 hex> directly under the release root,
//   * installer `previous-*` SYMLINKS that point at a release being removed (never a previous-*
//     directory, which may be a preserved legacy tree),
//   * abandoned staging directories with an exact installer/updater name (callers hold the install lock),
//   * root-owned updater copies named native-v2-<24 hex> under the updater release root.
// It never touches the live household Store, identity, configuration, environment files, store
// backups, the download cache, or anything it cannot positively identify. Symlinks are never
// followed for removal and every removal is a real directory directly under its root.

const fs = require("node:fs");
const path = require("node:path");

const RELEASE_NAME = /^native-v2-[a-f0-9]{24}$/;

/** A manual installer stages before it takes the lock: leave its directory while that process lives. */
function stageInUse(name) {
  const pid = Number(/^\.staging-native-v2-[a-f0-9]{24}-(\d+)$/.exec(name)?.[1]);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** The canonical path of a root directory (a root reached through a symlinked parent still works). */
function canonicalRoot(root) {
  const resolved = path.resolve(root);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}
const PREVIOUS_LINK = /^previous-\d{8}T\d{6}Z-\d+$/;
// Exactly the staging names the updater (.stage-<id>-XXXXXX), the updater installer (.stage-<id>.XXXXXX)
// and the application installer (.staging-<id>-<pid>) create.
const STAGE_NAME = /^\.stag(?:e|ing)-native-v2-[a-f0-9]{24}[.-][A-Za-z0-9]{1,12}$/;

function realDirectoryUnder(root, name) {
  const target = path.join(root, name);
  try {
    const info = fs.lstatSync(target);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return fs.realpathSync(target) === target ? target : null;
  } catch { return null; }
}

function linkTargetName(root, name) {
  const link = path.join(root, name);
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const raw = fs.readlinkSync(link);
    const resolved = path.resolve(root, raw);
    const real = (dir) => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
    if (real(path.dirname(resolved)) !== real(root)) return { outside: true, name: null };
    return { outside: false, name: path.basename(resolved) };
  } catch { return null; }
}

/**
 * The installer's rollback target for a manually installed Hub: the newest `previous-*` symlink that
 * points at an existing release other than the running one. Used only when the updater has not
 * itself recorded a predecessor.
 */
function installerRollbackTarget(releaseRoot, activeId) {
  const root = canonicalRoot(releaseRoot);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return null; }
  for (const name of names.filter((entry) => PREVIOUS_LINK.test(entry)).sort().reverse()) {
    const target = linkTargetName(root, name);
    if (target && !target.outside && RELEASE_NAME.test(target.name) && target.name !== activeId && realDirectoryUnder(root, target.name)) return target.name;
  }
  return null;
}

/**
 * Pure plan. `keep` are release ids that must survive (running, rollback target, staged candidate).
 * Returns the exact entries that would be removed; nothing is changed.
 */
function planRetention({ releaseRoot, keep = [], keepAllReleases = false, updaterReleaseRoot = null, updaterKeep = [] }) {
  const root = canonicalRoot(releaseRoot);
  const protect = new Set(keep.filter((id) => RELEASE_NAME.test(String(id || ""))));
  const remove = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { names = []; }
  for (const name of names) {
    if (RELEASE_NAME.test(name)) {
      if (!keepAllReleases && !protect.has(name) && realDirectoryUnder(root, name)) remove.push({ kind: "release", path: path.join(root, name), name });
    } else if (PREVIOUS_LINK.test(name)) {
      const target = linkTargetName(root, name);
      // Only a symlink that points at a release we remove, or at nothing at all, is installer bookkeeping we may clear.
      if (target && !target.outside && (keepAllReleases ? !realDirectoryUnder(root, target.name) : (!protect.has(target.name) || !realDirectoryUnder(root, target.name)))) remove.push({ kind: "previous-link", path: path.join(root, name), name });
    } else if (STAGE_NAME.test(name) && !stageInUse(name) && realDirectoryUnder(root, name)) {
      remove.push({ kind: "stage", path: path.join(root, name), name });
    }
  }
  if (updaterReleaseRoot) {
    const uroot = canonicalRoot(updaterReleaseRoot);
    const ukeep = new Set(updaterKeep.filter((id) => RELEASE_NAME.test(String(id || ""))));
    let unames = [];
    try { unames = fs.readdirSync(uroot); } catch { unames = []; }
    for (const name of unames) {
      if (RELEASE_NAME.test(name) && !ukeep.has(name) && realDirectoryUnder(uroot, name)) remove.push({ kind: "updater-release", path: path.join(uroot, name), name });
      else if (STAGE_NAME.test(name) && realDirectoryUnder(uroot, name)) remove.push({ kind: "updater-stage", path: path.join(uroot, name), name });
    }
  }
  return { keep: [...protect], updaterKeep: [...updaterKeep], remove };
}

function makeRemovable(directory) {
  const visit = (current) => {
    try { fs.chmodSync(current, 0o700); } catch {}
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isDirectory()) visit(path.join(current, entry.name));
  };
  visit(directory);
}

/** Apply a plan made by planRetention. Re-checks every entry immediately before removal. */
function applyRetention(plan) {
  const removed = [];
  for (const entry of plan.remove) {
    const root = path.dirname(entry.path);
    try {
      if (entry.kind === "previous-link") {
        if (!fs.lstatSync(entry.path).isSymbolicLink()) continue;
        fs.unlinkSync(entry.path);
      } else {
        if (!realDirectoryUnder(root, entry.name)) continue;
        makeRemovable(entry.path);
        fs.rmSync(entry.path, { recursive: true, force: true });
      }
      removed.push(entry.name);
    } catch { /* best effort: a failed removal never affects the running release */ }
  }
  return removed;
}

module.exports = { planRetention, applyRetention, installerRollbackTarget, RELEASE_NAME };
