#!/usr/bin/env bash
# REAL-systemd check that the Hive runtime can be provisioned inside the updater's own sandbox
# (ProtectSystem, CapabilityBoundingSet, UMask=0027, RestrictAddressFamilies). The Docker OTA harness
# has no systemd, so it cannot see those restrictions.
#
# Boots systemd 257 (Debian 13, the Pi's version) in a throw-away privileged container, runs
# provisionHiveRuntime under the updater unit's exact [Service] section, then requires that the
# `dinodia` service user can import the library from the sealed venv and cannot write to it.
#
# Run on a Docker host from the repo root, after `node scripts/hive-wheelhouse.js .`:
#   bash test/updater-hive-systemd.integration.sh
set -Eeuo pipefail
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$repo_root/hive-wheelhouse/cp313-aarch64/manifest.json" ]] || { echo "run: node scripts/hive-wheelhouse.js ." >&2; exit 78; }
name="dinodia-updater-hive-systemd-$$"
work="$(mktemp -d)"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf -- "$work"; }
trap cleanup EXIT
mkdir -p "$work/release" "$work/updater"
cp -R "$repo_root/src" "$repo_root/hive-wheelhouse" "$repo_root/requirements-hive.lock" "$work/release/"
cp "$repo_root/systemd/dinodia-os-updater.service" "$work/unit.service"
cat >"$work/probe.js" <<'PROBE'
const { provisionHiveRuntime } = require("/opt/dinodia-os-releases/native-v2-probe/src/updater/hiveRuntime.js");
provisionHiveRuntime({ releaseDir: "/opt/dinodia-os-releases/native-v2-probe", scratchRoot: "/var/lib/dinodia-os-updater/scratch" })
  .then((result) => console.log("PROBE " + JSON.stringify({ ok: true, ...result })))
  .catch((error) => { console.log("PROBE " + JSON.stringify({ ok: false, code: error.code, message: error.message })); process.exitCode = 1; });
PROBE
docker run -d --privileged --cgroupns=host --platform linux/arm64 -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
  -v "$work:/srv/probe:ro" --name "$name" debian:trixie bash -c \
  'apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd nodejs util-linux python3 python3-venv >/dev/null && exec /lib/systemd/systemd' >/dev/null
for _ in $(seq 1 100); do docker exec "$name" systemctl is-system-running 2>/dev/null | grep -qE "^(running|degraded)$" && break; sleep 3; done
docker exec "$name" bash -c '
set -Eeuo pipefail
systemctl --version | head -1
python3 --version
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin dinodia
mkdir -p /opt/dinodia-os /opt/dinodia-os-releases /var/lib/dinodia-os /usr/lib/dinodia-os-updater /var/lib/dinodia-os-updater
chmod 0700 /var/lib/dinodia-os-updater
chown dinodia:dinodia /var/lib/dinodia-os && chmod 0750 /var/lib/dinodia-os
chmod 0755 /opt/dinodia-os-releases
cp -R /srv/probe/release /opt/dinodia-os-releases/native-v2-probe
chown -R root:root /opt/dinodia-os-releases/native-v2-probe && chmod -R u=rwX,go=rX /opt/dinodia-os-releases/native-v2-probe
install -m 0644 /srv/probe/probe.js /usr/local/lib/probe.js
sed -e "s|^ExecStart=.*|ExecStart=/usr/bin/node /usr/local/lib/probe.js|" -e "s|^Type=simple|Type=oneshot|" -e "s|^TimeoutStartSec=.*|TimeoutStartSec=900|" \
  -e "/^Restart/d" -e "/^RequiresMountsFor/d" /srv/probe/unit.service >/etc/systemd/system/dinodia-updater-probe.service
systemctl daemon-reload
systemctl start dinodia-updater-probe.service || true
journalctl -u dinodia-updater-probe.service -o cat | grep PROBE
venv=/opt/dinodia-os-releases/native-v2-probe/.venv-hive
runuser -u dinodia -- "$venv/bin/python" -c "from apyhiveapi import Hive; print(\"service user imports the library\")"
if runuser -u dinodia -- touch "$venv/x" 2>/dev/null; then echo "FAIL: service user can write to the venv"; exit 1; fi
test ! -e /opt/dinodia-os-releases/native-v2-probe/hive-wheelhouse
test -z "$(find "$venv" ! -user root -print -quit)" || { echo "FAIL: the venv holds entries not owned by root"; exit 1; }
test -z "$(find "$venv" ! -type l -perm /6222 -print -quit)" || { echo "FAIL: the venv holds writable or set-id entries"; exit 1; }
test -z "$(find "$venv" -type f -links +1 -print -quit)" || { echo "FAIL: the venv shares files"; exit 1; }
test -z "$(ls -A /var/lib/dinodia-os-updater/scratch)" || { echo "FAIL: build scratch was left behind"; exit 1; }
stat -c "venv %U %a" "$venv"
echo "HIVE SYSTEMD SANDBOX CHECK PASSED"
'
