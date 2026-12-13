#!/usr/bin/env bash
# Assemble an UNSIGNED review packet from a clean build (scripts/ota-clean-build.sh).
#   usage: packaging/make-owner-packet.sh <build-release-dir> <trusted-release-public.pem> <new-packet-dir>
set -Eeuo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
build="$1"; key="$2"; out="$3"
[[ ! -e "$out" ]] || { echo "the packet directory already exists" >&2; exit 1; }
field() { node -e 'process.stdout.write(String(require(process.argv[1])[process.argv[2]]))' "$build/release-record.json" "$1"; }
trust=$(node -e 'const c=require("crypto");process.stdout.write(c.createHash("sha256").update(c.createPublicKey(require("fs").readFileSync(process.argv[1])).export({type:"spki",format:"der"})).digest("hex"))' "$key")
mkdir -p "$out"
cp "$build/artifact.tar.gz" "$build/release-record.json" "$out/"
sed -e "s/@NEW@/$(field releaseId)/g" -e "s/@COMMIT@/$(field sourceCommit)/g" -e "s/@SHA@/$(field artifactSha256)/g" -e "s/@TRUST@/$trust/g" \
  "$here/owner-updater-install.sh.in" >"$out/OWNER_UPDATER_INSTALL.sh"
chmod 0755 "$out/OWNER_UPDATER_INSTALL.sh"
cp "$here/verify-packet.sh" "$out/VERIFY.sh"
chmod 0755 "$out/VERIFY.sh"
(cd "$out" && shasum -a 256 artifact.tar.gz release-record.json OWNER_UPDATER_INSTALL.sh VERIFY.sh >SHA256SUMS)
echo "packet written to $out"
