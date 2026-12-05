#!/usr/bin/env bash
# REAL-systemd check of systemd/dinodia-os-updater.service (the Docker installer harness uses a
# systemctl shim and so cannot see systemd's credential handling).
#
# Boots systemd 257 (Debian 13, the Pi's version) in a throw-away privileged container, runs the
# updater unit's exact [Service] sandbox with ExecStart swapped for a probe, and requires that the
# process holds CAP_SETUID+CAP_SETGID and that `runuser -u dinodia` (the Store preflight) works.
# With an explicit User=root, systemd 257 drops CAP_SETUID and runuser fails with
# "cannot set user id: Operation not permitted" (the 5 Dec 2026 Din Home 1 failure).
#
# Run on a Docker host from the repo root:   bash test/updater-unit-systemd.integration.sh [unit-file] [drop-in.conf]
# The optional drop-in is installed exactly as the Din Home 1 owner fix installs it (service.d/*.conf).
set -Eeuo pipefail
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
unit="${1:-$repo_root/systemd/dinodia-os-updater.service}"
name="dinodia-updater-unit-systemd-$$"
work="$(mktemp -d)"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf -- "$work"; }
trap cleanup EXIT
cp -- "$unit" "$work/unit.service"
if [[ -n "${2:-}" ]]; then cp -- "$2" "$work/dropin.conf"; fi
cat >"$work/probe.js" <<'PROBE'
const fs=require("fs"),cp=require("child_process");
const st=fs.readFileSync("/proc/self/status","utf8");
const r=cp.spawnSync("/usr/sbin/runuser",["-u","dinodia","--","/usr/bin/node","-e","process.stdout.write(String(process.getuid()))"],{encoding:"utf8",env:{PATH:"/usr/bin:/bin",HOME:"/tmp",LANG:"C"}});
console.log("PROBE "+JSON.stringify({uid:process.getuid(),capEff:(st.match(/CapEff:\s*(\w+)/)||[])[1],runuserStatus:r.status,runuserUid:(r.stdout||"").trim(),err:(r.stderr||"").trim()}));
PROBE
docker run -d --privileged --cgroupns=host --platform linux/arm64 -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
  -v "$work:/srv/probe:ro" --name "$name" debian:trixie bash -c \
  'apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd nodejs util-linux >/dev/null && exec /lib/systemd/systemd' >/dev/null
for _ in $(seq 1 100); do docker exec "$name" systemctl is-system-running 2>/dev/null | grep -qE "^(running|degraded)$" && break; sleep 3; done
docker exec "$name" bash -c '
set -Eeuo pipefail
systemctl --version | head -1
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin dinodia
mkdir -p /opt/dinodia-os /opt/dinodia-os-releases /var/lib/dinodia-os /usr/lib/dinodia-os-updater
install -m 0644 /srv/probe/probe.js /usr/local/lib/probe.js
sed -e "s|^ExecStart=.*|ExecStart=/usr/bin/node /usr/local/lib/probe.js|" -e "s|^Type=simple|Type=oneshot|" -e "/^Restart/d" -e "/^RequiresMountsFor/d" \
  /srv/probe/unit.service >/etc/systemd/system/dinodia-updater-probe.service
if [[ -f /srv/probe/dropin.conf ]]; then
  install -d /etc/systemd/system/dinodia-updater-probe.service.d
  install -m 0644 /srv/probe/dropin.conf /etc/systemd/system/dinodia-updater-probe.service.d/10-dinodia-keep-setuid.conf
  echo "drop-in installed"
fi
systemctl daemon-reload
systemctl start dinodia-updater-probe.service || true
echo "unit User=[$(systemctl show -p User --value dinodia-updater-probe.service)] Group=[$(systemctl show -p Group --value dinodia-updater-probe.service)]"
line="$(journalctl -u dinodia-updater-probe.service -o cat --no-pager | grep "^PROBE " | tail -1)"
echo "$line"
node -e "const p=JSON.parse(process.argv[1].slice(6)); const caps=parseInt(p.capEff,16); const ok=p.uid===0 && (caps & 0xc0)===0xc0 && p.runuserStatus===0 && p.runuserUid===String(require(\"child_process\").execSync(\"id -u dinodia\").toString().trim()); console.log(ok ? \"UPDATER_UNIT_SYSTEMD_PASS\" : \"UPDATER_UNIT_SYSTEMD_FAIL\"); process.exit(ok?0:1)" "$line"'
