# Signed over-the-air application updates

Scope: the Dinodia OS **application tree** on the supported aarch64 Pi image. Out of scope: OS image, kernel, bootloader, device firmware, radio settings, the updater's own code (installed by the root installer), Docker/Hive/systemd changes (`hostScopeDigest`), and any change of the Store schema.

## How it works

1. The owner prepares, signs and publishes a release from the Mac (`scripts/ota-release.js`). The release is a deterministic `tar.gz` addressed by its SHA-256; the signed **manifest v2** binds the digest, size, source commit, sequence, target Hub serials, supported predecessor range, `backward-compatible-writes`, and an activation window.
2. Platform shows a live offer only to the targeted, trust-ready Hub on the Hub's existing authenticated poll. The Hub relays it to the root updater; it decides nothing itself.
3. The root updater (`src/updater/`) verifies the signature against its root-owned public key, checks everything again locally (Hub serial, sequence floor, predecessor, expiry, clock floor), downloads with resume to disk, extracts safely, runs candidate preflight and a **Store compatibility proof** as the unprivileged `dinodia` user, and keeps the verified release **staged** until the signed window opens and a live `activate` offer arrives.
4. Activation records intent durably, stops the service, keeps a guarded Store snapshot, switches the release link atomically, starts the service, waits for local health and a probation window, then commits.
5. Any failure returns the **code** to the predecessor. **The household Store is never restored from a snapshot**; the predecessor must first prove it can read the live Store without losing a value, otherwise the Hub stays on the candidate (forward recovery) and reports `ROLLBACK_BLOCKED_STORE_INCOMPATIBLE`.

## Status reported to Platform (unchanged contract)

Existing `update.status` events; OTA states use existing fields: `DEFERRED_<REASON>`, `ROLLED_BACK`, `ROLLBACK_BLOCKED_STORE_INCOMPATIBLE`, `DOWNLOAD_INTERRUPTED`, …; a resumed transfer is reported under `<attemptId>-r<n>`.

## Files

`src/updater/{executor,releaseManifest,rolloutPolicy,service}.js`, `scripts/ota-release.js`, `scripts/ota-e2e/` (disposable aarch64 container harness), `scripts/install-updater-service.sh`, `scripts/install-pi.sh` (shared install lock). Trust provisioning is unchanged: `docs/updater-trust-provisioning.md`.

Full design, threat model, test evidence and the owner runbook: `Code Planning/Real Testing and UAT etc/HUB_OTA_20261122/`.
