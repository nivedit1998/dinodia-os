#!/usr/bin/env bash
# Clean, exact-lockfile release build in an isolated environment.
#   usage: scripts/ota-clean-build.sh <commit> <output-dir> <version> <sequence> <predecessor-min> <predecessor-max>
# 1. fresh `git clone --no-hardlinks` of the repo at the exact commit (nothing from any working tree)
# 2. `npm ci --omit=dev --ignore-scripts` inside a throw-away linux/arm64 container (the Pi's architecture),
#    so the dependency tree is exactly package-lock.json and no install script ever runs
# 3. `ota-release prepare` WITHOUT any dependency override; it fails if node_modules != lockfile
set -Eeuo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
commit="${1:?commit}"; out="${2:?output dir}"; version="${3:?version}"; sequence="${4:?sequence}"; pmin="${5:?min}"; pmax="${6:?max}"
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || { echo "pass the full 40-character commit id" >&2; exit 2; }
mkdir -p "$out"
src="$out/clean-src"
git clone --quiet --no-hardlinks "$repo" "$src"
git -C "$src" checkout --quiet "$commit"
[[ "$(git -C "$src" rev-parse HEAD)" == "$commit" ]]
docker run --rm --platform linux/arm64 -v "$src:/work" -w /work -e npm_config_audit=false -e npm_config_fund=false -e npm_config_update_notifier=false \
  node:20-bookworm npm ci --omit=dev --ignore-scripts 2>&1 | tail -5
node "$src/scripts/hive-wheelhouse.js" "$src"
node "$repo/scripts/ota-release.js" prepare --source "$src" --out "$out/release" --version "$version" --sequence "$sequence" \
  --source-commit "$commit" --predecessor-min "$pmin" --predecessor-max "$pmax" --execute
