#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

APP_SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
LOCK_FILE=/run/lock/dinodia-store-recovery-20261016.lock
RECOVERY_SOURCE=/var/backups/dinodia-rad-sync-recovery-20261016T061910Z.m8C0bQ/dinodia.json
EXPECTED_PREDECESSOR=native-v2-c3ab037bf723ff4983e3bf4c
RECOVERY_DIR=""
LOG_FILE=""
UPDATER_WAS_ACTIVE=0
OS_RECOVERY_STARTED=0
FINISHED=0

die() { printf 'RECOVERY_INSTALL_STOPPED code=%s\n' "$1" >&2; exit 1; }

restore_operational_state() {
  local result=$?
  if [[ "$FINISHED" -eq 1 ]]; then return "$result"; fi
  if [[ "$OS_RECOVERY_STARTED" -eq 1 ]]; then
    systemctl stop dinodia-os.service >/dev/null 2>&1 || true
    systemctl disable dinodia-os.service >/dev/null 2>&1 || true
    printf 'OS remains stopped after incomplete recovery. Preserve the private backup and log; do not restart the old release.\n' >&2
  fi
  if [[ "$UPDATER_WAS_ACTIVE" -eq 1 ]]; then systemctl start dinodia-os-updater.service >/dev/null 2>&1 || true; fi
  printf 'RECOVERY_INSTALL_INCOMPLETE exit=%s log=%s backup=%s\n' "$result" "$LOG_FILE" "$RECOVERY_DIR" >&2
  return "$result"
}
trap restore_operational_state EXIT

[[ "$(id -u)" -eq 0 ]] || die root_required
[[ "$#" -eq 0 ]] || die arguments_not_supported
[[ -f "$APP_SOURCE/scripts/install-pi.sh" && ! -L "$APP_SOURCE/scripts/install-pi.sh" ]] || die candidate_layout_invalid
[[ -f "$APP_SOURCE/scripts/recover-store.js" && ! -L "$APP_SOURCE/scripts/recover-store.js" ]] || die recovery_tool_missing
[[ -f "$APP_SOURCE/scripts/repair-lan-network.js" && ! -L "$APP_SOURCE/scripts/repair-lan-network.js" ]] || die lan_guard_tool_missing
bash -n "$APP_SOURCE/scripts/install-pi.sh" || die installer_syntax_invalid
node --check "$APP_SOURCE/scripts/recover-store.js" || die recovery_tool_syntax_invalid
node --check "$APP_SOURCE/scripts/repair-lan-network.js" || die lan_guard_tool_syntax_invalid

[[ ! -L "$LOCK_FILE" ]] || die recovery_lock_path_is_symlink
exec 9>"$LOCK_FILE"
flock -n 9 || die another_recovery_operation_is_running

disk_kib="$(df -Pk /var/backups /var/lib/dinodia-os /opt/dinodia-os-releases | awk 'NR > 1 { sum += $4 } END { printf "%.0f", sum / (NR - 1) }')"
inode_free="$(df -Pi /var/lib/dinodia-os | awk 'NR == 2 { print $4 }')"
[[ "$disk_kib" =~ ^[0-9]+$ && "$disk_kib" -ge 1048576 ]] || die insufficient_free_blocks
[[ "$inode_free" =~ ^[0-9]+$ && "$inode_free" -ge 1000 ]] || die insufficient_free_inodes

[[ -d /etc/dinodia-os/identity && ! -L /etc/dinodia-os/identity && -f /etc/dinodia-os/identity/identity.json && ! -L /etc/dinodia-os/identity/identity.json ]] || die enrolled_identity_missing
[[ -d /var/lib/dinodia-os && ! -L /var/lib/dinodia-os ]] || die store_directory_invalid
[[ -f /opt/dinodia-os/.env && ! -L /opt/dinodia-os/.env ]] || die production_environment_missing
[[ -f "$RECOVERY_SOURCE" && ! -L "$RECOVERY_SOURCE" ]] || die verified_store_backup_missing
[[ -f /var/lib/dinodia-os/dinodia.json && ! -L /var/lib/dinodia-os/dinodia.json ]] || die incident_store_target_invalid

current_build="$(node -p 'JSON.parse(require("node:fs").readFileSync("/opt/dinodia-os/BUILD.json","utf8")).buildId')" || die current_build_unreadable
current_release="$(readlink -f -- /opt/dinodia-os)" || die current_release_pointer_unreadable
[[ "$current_build" == "$EXPECTED_PREDECESSOR" ]] || die installed_predecessor_changed
[[ "$current_release" == "/opt/dinodia-os-releases/$EXPECTED_PREDECESSOR" ]] || die installed_release_pointer_mismatch
(cd /var/backups/dinodia-rad-sync-recovery-20261016T061910Z.m8C0bQ && sha256sum --check SHA256SUMS) || die selected_backup_manifest_invalid

node - "$RECOVERY_SOURCE" /etc/dinodia-os/identity/identity.json <<'NODE' || die enrolled_identity_does_not_match_store
const fs = require("node:fs");
const store = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const identity = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const storeSerial = String(store.identity?.serialNumber || store.identity?.serial || "");
const identitySerial = String(identity.serialNumber || identity.serial || "");
if (!storeSerial || !identitySerial || storeSerial !== identitySerial) process.exit(1);
NODE

node "$APP_SOURCE/scripts/recover-store.js" --check || die incident_hash_or_inventory_guard_failed

updater_active="$(systemctl is-active dinodia-os-updater.service 2>/dev/null || true)"
if [[ "$updater_active" == active ]]; then
  node - <<'NODE' || die updater_busy_or_unverifiable
const net = require("node:net");
const socket = net.createConnection("/run/dinodia-os-updater/control.sock");
let data = "";
const timer = setTimeout(() => { socket.destroy(); process.exit(1); }, 5000);
socket.once("connect", () => socket.write('{"operation":"status"}\n'));
socket.on("data", (chunk) => {
  data += chunk.toString("utf8");
  if (data.length > 4096) { socket.destroy(); process.exit(1); }
  const newline = data.indexOf("\n");
  if (newline < 0) return;
  clearTimeout(timer);
  try {
    const response = JSON.parse(data.slice(0, newline));
    const status = response.status || {};
    if (response.ok !== true || status.busy === true || !["idle", "active", "failed"].includes(String(status.phase))) process.exitCode = 1;
  } catch { process.exitCode = 1; }
  socket.end();
});
socket.once("error", () => { clearTimeout(timer); process.exitCode = 1; });
NODE
  UPDATER_WAS_ACTIVE=1
  systemctl stop dinodia-os-updater.service || die updater_stop_failed
fi

LOG_FILE="$(mktemp /var/log/dinodia-store-recovery-20261016.XXXXXX)"
chmod 0600 "$LOG_FILE"
exec > >(tee -a "$LOG_FILE") 2>&1
printf 'Recovery log: %s\n' "$LOG_FILE"
printf 'Candidate source: %s\n' "$APP_SOURCE"
printf 'Target build: '
node "$APP_SOURCE/scripts/install_pi_preflight.mjs" --source "$APP_SOURCE" --env /opt/dinodia-os/.env --identity /etc/dinodia-os/identity --print-build-id

systemctl stop dinodia-os.service
OS_RECOVERY_STARTED=1
unit_state="$(systemctl show dinodia-os.service --property=MainPID --property=ActiveState)" || die os_service_status_unavailable
grep -Fxq 'MainPID=0' <<< "$unit_state" || die os_service_did_not_stop
grep -Eq '^ActiveState=(inactive|failed)$' <<< "$unit_state" || die os_service_did_not_stop

RECOVERY_DIR="$(mktemp -d /var/backups/dinodia-hub-store-recovery-20261016.XXXXXX)"
chmod 0700 "$RECOVERY_DIR"
install -d -o root -g root -m 0700 "$RECOVERY_DIR/evidence"

tar --numeric-owner -czf "$RECOVERY_DIR/evidence/private-state.tar.gz" -C / \
  var/lib/dinodia-os \
  etc/dinodia-os/identity \
  opt/dinodia-os/.env \
  opt/dinodia-os/BUILD.json \
  var/backups/dinodia-rad-sync-recovery-20261016T061910Z.m8C0bQ \
  || die private_state_backup_failed

if command -v docker >/dev/null 2>&1; then
  docker network ls --no-trunc > "$RECOVERY_DIR/evidence/docker-network-list.txt" || die docker_network_inventory_failed
  network_ids_output="$(docker network ls --no-trunc --format '{{.ID}}')" || die docker_network_inventory_failed
  if [[ -n "$network_ids_output" ]]; then mapfile -t network_ids <<< "$network_ids_output"; else network_ids=(); fi
  for network_id in "${network_ids[@]}"; do
    [[ "$network_id" =~ ^[a-f0-9]{12,64}$ ]] || die docker_network_id_invalid
    docker network inspect "$network_id" > "$RECOVERY_DIR/evidence/docker-network-${network_id}.json" || die docker_network_inspection_failed
  done
fi
ip -j -4 address show > "$RECOVERY_DIR/evidence/ipv4-addresses.json" || die ipv4_address_snapshot_failed
ip -j -4 route show table all > "$RECOVERY_DIR/evidence/ipv4-routes.json" || die ipv4_route_snapshot_failed
sysctl -a 2>/dev/null | grep -E '^net\.ipv4\.conf\.(all|[^.]+)\.(arp_ignore|arp_filter) =' \
  > "$RECOVERY_DIR/evidence/arp-sysctls.txt" || die arp_state_snapshot_failed
sha256sum "$RECOVERY_DIR/evidence/private-state.tar.gz" "$RECOVERY_SOURCE" /var/lib/dinodia-os/dinodia.json > "$RECOVERY_DIR/evidence/SHA256SUMS"
(cd "$RECOVERY_DIR/evidence" && sha256sum --check SHA256SUMS) || die private_backup_checksum_failed
printf 'Private pre-install backup: %s\n' "$RECOVERY_DIR"
printf 'Private archive SHA-256: '
sha256sum "$RECOVERY_DIR/evidence/private-state.tar.gz" | awk '{ print $1 }'

# Preserve the pre-change network inventory above, then remove only the
# incident's exact empty bridge if it still owns/overlaps the current LAN.
# The script refuses changed identity or any endpoint and verifies all
# remaining Docker allocations before the Native OS installer can start.
node "$APP_SOURCE/scripts/repair-lan-network.js" --remove || die exact_lan_collision_repair_failed

DINODIA_STORE_RECOVERY_MODE=incident-20261016 bash "$APP_SOURCE/scripts/install-pi.sh"
FINISHED=1
printf 'RECOVERY_INSTALL_COMPLETE log=%s backup=%s\n' "$LOG_FILE" "$RECOVERY_DIR"
