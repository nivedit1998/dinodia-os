#!/usr/bin/env bash
# Rehearse the EXACT owner packet under real systemd with provisioned disposable trust and the real
# predecessor builds, and apply the exact artifact with the older (2.0.9) and the new updater.
# Containers run with NO network: the release origin is inside them and the Production address in the
# fixture's settings (which the preflight requires) can reach nothing. Only the image build uses the network.
# The 2.0.9 release comes from test/helpers/owner-rehearsal-predecessor.sh.
#   usage: bash test/updater-owner-packet-systemd.integration.sh <packet-dir> <2.0.9 release dir> <2.0.11 release dir> [mode from]
set -Eeuo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
packet="$(cd "${1:?packet}" && pwd)"; r209="${2:?2.0.9 release dir}"; r2011="${3:?2.0.11 release dir}"; shift 3
work="$(mktemp -d)"
name="dinodia-owner-rehearsal-$$"
image=dinodia-owner-rehearsal:trixie
cleanup() { docker rm -f -v "$name" >/dev/null 2>&1 || true; rm -rf -- "$work"; }
trap cleanup EXIT
node "$repo/test/helpers/owner-rehearsal-sign.js" "$work" "$r209" "$r2011" "$packet" >/dev/null
printf 'FROM debian:trixie\nRUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd nodejs util-linux openssl python3-venv >/dev/null\nCMD ["/lib/systemd/systemd"]\n' \
  | docker build -q --platform linux/arm64 -t "$image" - >/dev/null
modes=("wrapper 209" "wrapper 2011" "compat 209" "compat 2011" "compat-hive 209" "compat-hive 2011"
  "new-hive-ok 209" "new-hive-ok 2011" "new-hive-loss 209" "new-hive-loss 2011" "abi 209" "abi-hive 209")
if (( $# )); then modes=("$*"); fi
failed=0
for mode in "${modes[@]}"; do
  echo "== $mode"
  docker run -d --network none --privileged --cgroupns=host --platform linux/arm64 --memory 2g --cpus 2 --hostname din-home-001 --add-host releases.example.invalid:127.0.0.1 \
    -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock -v "$repo:/repo:ro" -v "$packet:/srv/packet:ro" -v "$work:/srv/work:ro" --name "$name" "$image" >/dev/null
  for _ in $(seq 1 100); do docker exec "$name" systemctl is-system-running 2>/dev/null | grep -qE "^(running|degraded)$" && break; sleep 1; done
  # shellcheck disable=SC2086
  docker exec "$name" node /repo/test/helpers/owner-rehearsal.js $mode || failed=1
  docker rm -f -v "$name" >/dev/null
done
(( failed == 0 )) && echo "OWNER PACKET REHEARSAL: ALL PASSED" || { echo "OWNER PACKET REHEARSAL: FAILED"; exit 1; }
