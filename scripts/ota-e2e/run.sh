#!/usr/bin/env bash
# Host orchestrator for the disposable Linux OTA end-to-end run.
#   usage: scripts/ota-e2e/run.sh <output-dir>
# Builds + signs a release chain with the real Mac tool and a disposable TEST key, then runs the
# real updater/Hub inside one throwaway aarch64 container. Nothing touches Production or a Pi.
set -Eeuo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="${1:?output directory required}"
mkdir -p "$out/build" "$out/result"
node "$repo/scripts/ota-e2e/build.js" "$repo" "$out/build"
# The Hub's OS and Python: Debian 13 (trixie), Python 3.13 with venv support.
printf 'FROM node:20-trixie\nRUN apt-get update -qq && apt-get install -y -qq python3-venv >/dev/null\n' | docker build -q --platform linux/arm64 -t dinodia-ota-e2e:trixie - >/dev/null
docker run --rm --init --name dinodia-ota-e2e --platform linux/arm64 --memory 2g --cpus 2 \
  --add-host releases.example.invalid:127.0.0.1 \
  -e DINODIA_OTA_E2E=1 \
  -v "$out/build:/e2e:ro" -v "$repo:/repo:ro" -v "$out/result:/out" \
  --tmpfs /tmp:rw,exec,size=512m \
  dinodia-ota-e2e:trixie node /repo/scripts/ota-e2e/inner.js
