# Native V2 `ba7a7cad` source reconciliation

Date: 2026-10-19
Purpose: preserve the exact Hub runtime source used as the base for the installed sync-cadence repair, and keep that repair separately reviewable in Git.

## Provenance

- Release source packet: `Code Planning/Real Testing and UAT etc/DINODIA_HUB_SYNC_LOOP_FIX_PACKET_20261019/dinodia-os-source.tar.gz`
- Archive SHA-256: `a4d0110f3b7f5c0b437e53cf367ae35a2cfeac0ea8e07aac861b72ecec047b9b`
- The archive contains 174 packaged runtime/source files. It is not a full repository export: the existing repository test suite and other development-only files are not in it. Those repository-only files are retained; the reconciliation does not delete them.
- The archive's `src/platformPairing.js` already contained the sync-loop patch, despite the packet README describing that archive as the pre-fix source. The patch identifies its pre-fix blob as `77f1cb3ea0738edca6015499b1231ab6bc763dfd`. Reversing only that patch in the isolated reconciliation worktree produced exactly that blob, establishing a verifiable pre-fix base before the patch is reapplied as its own commit.
- The packet's patch is `0001-fix-hub-stop-the-back-to-back-Platform-sync-loop.patch`; it changes only `src/platformPairing.js` and adds `test/sync-cadence.test.js`.

## Reconciliation method

- The existing checkout was on `stage12-native-alexa-20261009` at `71e9093`. No existing commit matched the packaged runtime source exactly.
- Work was done in a separate Git worktree and branch, `reconcile/native-v2-ba7a7cad-sync-loop-20261019`; the existing checkout and its pre-existing dirty/untracked files were not staged, reset, or otherwise changed.
- The release archive was overlaid only in the isolated worktree. Its 174 packaged runtime/source files were retained; repo-only tests/docs were not removed. The archive includes no live `.env` file or private-key file.
- Companion test changes already present in the user's OS working tree were copied selectively into the isolated worktree so the full suite exercises the released source. No unrelated main-checkout files were copied.
- Before the sync-loop patch was reapplied, the full suite passed: 510 tests, 506 passed, 0 failed, 4 skipped. The four skips are platform-specific environment tests.

## Scope and limits

This branch records the released runtime source and the loop-prevention patch for review and future builds. It does not change the active Hub, Vercel, the iOS app, or the Production deployment. Nothing is pushed. The expected reduction in Vercel requests still requires an independent Observability measurement over a representative post-install hour.

## Commits and verification

- `53992bb` — reconciled the packaged `ba7a7cad` runtime source and its companion OS recovery/security tests into the repository history.
- `110debe` — applied the sync-loop patch as a separate commit.
- `626de98` — restored the two packaged systemd backup-unit files byte-for-byte after an initial whitespace normalization.
- On the pre-fix source snapshot: 510 tests, 506 passed, 0 failed, 4 skipped.
- On the patched branch: 515 tests, 511 passed, 0 failed, 4 skipped.
- Patched branch checks passed: JavaScript syntax (`npm run check`), Native V2 boundary, generated Matter catalogue, and reproducible Hive dependency lock.
- The working tree for this branch is clean. The original `stage12-native-alexa-20261009` checkout and its existing local changes remain uncommitted and untouched.
