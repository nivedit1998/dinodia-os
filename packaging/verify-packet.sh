#!/usr/bin/env bash
# Local, read-only check of this packet on a Mac or Linux machine:   bash VERIFY.sh
set -Eeuo pipefail
cd "$(dirname "$0")"
if command -v sha256sum >/dev/null; then sha256sum -c SHA256SUMS; else shasum -a 256 -c SHA256SUMS; fi
sha=$(node -e 'process.stdout.write(require("./release-record.json").artifactSha256)')
new=$(node -e 'process.stdout.write(require("./release-record.json").releaseId)')
grep -qx "SHA=$sha" OWNER_UPDATER_INSTALL.sh && grep -qx "NEW=$new" OWNER_UPDATER_INSTALL.sh || { echo "the owner script does not match the release record" >&2; exit 1; }
bash -n OWNER_UPDATER_INSTALL.sh
echo "PACKET OK: $new (unsigned; no release signature is part of this packet)"
