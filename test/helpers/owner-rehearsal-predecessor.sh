#!/usr/bin/env bash
# Rebuild the 2.0.9 predecessor for the owner-packet rehearsal from the archived manual-install packet.
# That archive is source only, so its production dependencies are installed from its own lockfile on ARM64
# Linux (this step needs the package registry; the rehearsal itself runs with no network).
#   usage: bash test/helpers/owner-rehearsal-predecessor.sh <hub-install-2.0.9/artifact.tar.gz> <new-empty-out-dir>
set -Eeuo pipefail
archive="$(cd "$(dirname "${1:?archived source tarball}")" && pwd)/$(basename "$1")"
mkdir -p "${2:?out dir}"; out="$(cd "$2" && pwd)"
[[ -z "$(ls -A "$out")" ]] || { echo "output directory must be empty" >&2; exit 1; }
docker run --rm --platform linux/arm64 --memory 2g --cpus 2 -v "$archive:/in/source.tar.gz:ro" -v "$out:/out" node:20-bookworm bash -Eeuo pipefail -c '
  mkdir /build && cd /build && tar --no-same-owner -xzf /in/source.tar.gz
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null
  # Built by the predecessor release tool itself, as that release was.
  node scripts/ota-release.js prepare --source /build --version 2.0.9 --sequence 5 \
    --source-commit c80c6717ab979933162a0c7a14bc36297d1c859d --allow-dirty --out /out --execute >/dev/null
  {
    echo "source archive sha256 $(sha256sum /in/source.tar.gz | cut -c1-64)"
    echo "package-lock.json sha256 $(sha256sum package-lock.json | cut -c1-64)"
    echo "node_modules tree sha256 $(find node_modules -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64)"
    echo "repacked artifact sha256 $(sha256sum /out/artifact.tar.gz | cut -c1-64)"
    echo "built on $(uname -m), $(. /etc/os-release; echo $PRETTY_NAME), node $(node --version), npm $(npm --version)"
  } > /out/FINGERPRINTS.txt
'
cat "$out/FINGERPRINTS.txt"
node -e 'const r=require(process.argv[1]);console.log("release",r.releaseId,r.releaseVersion,"modulesVerified",r.modulesVerified);if(r.releaseId!=="native-v2-5d5bc714157b247a57cfe0eb")process.exit(1)' "$out/release-record.json"
