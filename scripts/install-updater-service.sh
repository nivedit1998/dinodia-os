#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$(id -u)" -ne 0 ]]; then echo "Updater service installation requires the existing Pi sudo checkpoint." >&2; exit 1; fi
source_dir="$(realpath -e "${1:?reviewed release directory required}")"
build_id="${2:?reviewed build identity required}"
[[ "$build_id" =~ ^native-v2-[a-f0-9]{24}$ ]] || { echo "Invalid Native V2 updater release identity." >&2; exit 1; }
# The source is the installed release itself (application installer), or a root-only scratch copy of the
# reviewed artifact that belongs to one run of the owner script and that nothing else can claim or write.
scratch_root=/var/lib/dinodia-os-updater/scratch
if [[ "$source_dir" != "/opt/dinodia-os-releases/$build_id" ]]; then
  [[ "$source_dir" == "$scratch_root"/*/source && "$(stat -c '%u' "$source_dir")" == 0 && "$(stat -c '%u:%a' "$scratch_root")" == "0:700" ]] \
    && (( (8#$(stat -c '%a' "$source_dir") & 8#022) == 0 )) || { echo "Updater source is outside the immutable reviewed release." >&2; exit 1; }
  # The build identity is the fingerprint of the source files, the same value the signed manifest names.
  [[ "$(node -e 'process.stdout.write(require(process.argv[1]).packageSourceFingerprint(process.argv[2]))' "$source_dir/src/updater/service.js" "$source_dir" 2>/dev/null)" == "$build_id" ]] \
    || { echo "Updater source is not the reviewed build." >&2; exit 1; }
fi
[[ -f "$source_dir/src/updater/service.js" && -f "$source_dir/src/updater/executor.js" && -f "$source_dir/src/updater/releaseManifest.js" && -f "$source_dir/src/updater/rolloutPolicy.js" && -f "$source_dir/src/updater/retention.js" && -f "$source_dir/src/updater/installLock.js" && -f "$source_dir/src/automations/constants.js" && -f "$source_dir/systemd/dinodia-os-updater.service" ]] || { echo "The reviewed updater package is incomplete." >&2; exit 1; }
id dinodia >/dev/null 2>&1 || { echo "The existing Dinodia service account is unavailable." >&2; exit 1; }

expected_trust="${DINODIA_EXPECTED_UPDATER_TRUST:-}"
[[ -z "$expected_trust" || "$expected_trust" == unprovisioned || "$expected_trust" == ready ]] || { echo "DINODIA_EXPECTED_UPDATER_TRUST must be unprovisioned or ready." >&2; exit 1; }

control_socket=/run/dinodia-os-updater/control.sock
main_pid() {
  local pid
  pid="$(systemctl show -p MainPID --value dinodia-os-updater.service 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] && echo "$pid" || echo 0
}
# Ask the running updater for its status. Prints one JSON line; exit 0 = answered, 3 = not answering.
updater_status() {
  node - "$control_socket" <<'NODE'
const net = require("node:net");
const socket = net.createConnection(process.argv[2]);
let data = "";
const fail = () => { socket.destroy(); process.exit(3); };
socket.setTimeout(3000, fail);
socket.on("error", fail);
socket.on("connect", () => socket.write(JSON.stringify({ operation: "status" }) + "\n"));
socket.on("data", (chunk) => {
  data += chunk;
  const end = data.indexOf("\n");
  if (end < 0) return;
  let reply;
  try { reply = JSON.parse(data.slice(0, end)); } catch { return fail(); }
  if (reply.ok !== true || !reply.status || typeof reply.status !== "object") return fail();
  process.stdout.write(JSON.stringify(reply.status) + "\n");
  socket.destroy();
  process.exit(0);
});
NODE
}
# Wait (bounded) until a NEW updater process (pid != not_pid) is active, owns the protected control
# socket and answers status. If expected_release is set, the process must report exactly that updater
# release and its own pid (proves it runs the new code, not a stale predecessor). If trust is set,
# its trust state must equal it. Prints "<pid> <trustState>" on success.
wait_for_updater() {
  local not_pid="$1" expected_release="$2" trust="$3" attempt pid status_json verdict
  for ((attempt = 0; attempt < 120; attempt += 1)); do
    if ! systemctl is-active --quiet dinodia-os-updater.service; then
      echo "The updater service is not active." >&2; return 1
    fi
    pid="$(main_pid)"
    if [[ "$pid" -gt 0 && "$pid" -ne "$not_pid" ]] && [[ -S "$control_socket" ]] \
      && [[ "$(stat -c '%U:%G:%a' "$control_socket" 2>/dev/null || true)" == "root:dinodia:660" ]] \
      && status_json="$(updater_status)"; then
      verdict="$(node - "$status_json" "$pid" "$expected_release" "$trust" <<'NODE'
const [json, pid, release, trust] = process.argv.slice(2);
const s = JSON.parse(json);
const reported = s.updater && typeof s.updater === "object" ? s.updater : null;
if (!["unprovisioned", "ready"].includes(s.trustState)) { console.log("bad-trust"); process.exit(0); }
if (trust && s.trustState !== trust) { console.log(`trust-mismatch ${s.trustState}`); process.exit(0); }
if (release) {
  if (!reported || reported.releaseId !== release) { console.log(`release-mismatch ${reported ? reported.releaseId : "none"}`); process.exit(0); }
  if (reported.pid !== Number(pid)) { console.log(`pid-mismatch ${reported.pid}`); process.exit(0); }
}
console.log(`ok ${s.trustState}`);
NODE
)" || verdict="unreadable"
      case "$verdict" in
        "ok "*) echo "$pid ${verdict#ok }"; return 0 ;;
        pid-mismatch*) ;; # the socket still belongs to a stopping process; keep waiting
        *) echo "The running updater (pid $pid) failed verification: $verdict" >&2; return 1 ;;
      esac
    fi
    sleep 0.25
  done
  echo "The updater did not become ready within 30 seconds." >&2
  return 1
}

root=/usr/lib/dinodia-os-updater
release_root="$root/releases"
current="$root/current"
release="$release_root/$build_id"
unit=/etc/systemd/system/dinodia-os-updater.service
policy=/etc/dinodia-os/updater-policy.json
install -d -o root -g root -m 0700 /var/lib/dinodia-os-updater
install -d -o root -g root -m 0755 "$root" "$release_root"
[[ ! -e "$release" ]] || { echo "The immutable updater release identity already exists; inspect it before retrying." >&2; exit 1; }
# Hold the shared install lock (unless the application installer that called us already does), so updater
# retention or recovery can never run against a half-installed updater.
install_lock=/var/lib/dinodia-os-updater/install.lock.d
lock_tool="$source_dir/src/updater/installLock.js"
lock_holder=""
release_install_lock() { if [[ -n "$lock_holder" ]]; then node "$lock_tool" release "$install_lock" "$lock_holder" || true; lock_holder=""; fi; }
if [[ "$(cat "$install_lock/owner" 2>/dev/null || true)" != "$PPID" ]]; then
  # The same code and rules as the running updater: exclusive, and only a provably stale lock is replaced.
  lock_holder="$(node "$lock_tool" acquire "$install_lock" "$$")" || { echo "Another installer or update holds the update lock; nothing was changed." >&2; exit 1; }
  trap release_install_lock EXIT
fi
stage="$(mktemp -d "$release_root/.stage-$build_id.XXXXXX")"
backup="$(mktemp -d /var/lib/dinodia-os-updater-install.XXXXXX)"
old_link=""
had_link=0
had_unit=0
policy_created=0
link_switched=0
unit_switched=0
release_installed=0
complete=0
old_unit_enabled=0
old_unit_active=0
if systemctl is-enabled --quiet dinodia-os-updater.service >/dev/null 2>&1; then old_unit_enabled=1; fi
old_pid=0
failed_pid=0
if systemctl is-active --quiet dinodia-os-updater.service >/dev/null 2>&1; then
  old_unit_active=1
  old_pid="$(main_pid)"
  if old_status="$(updater_status)" && node -e 'process.exit(JSON.parse(process.argv[1]).busy === true ? 0 : 1)' "$old_status"; then
    rm -rf -- "$stage" "$backup"
    release_install_lock
    echo "The running updater reports an update attempt in progress; nothing was changed. Retry when it is idle." >&2
    exit 1
  fi
fi

restore() {
  local result=$?
  trap release_install_lock EXIT
  if [[ "$complete" -eq 1 ]]; then
    [[ -z "$stage" ]] || rm -rf -- "$stage"
    [[ -z "$backup" ]] || rm -rf -- "$backup"
    return "$result"
  fi
  failed_pid="$(main_pid)"
  systemctl stop dinodia-os-updater.service >/dev/null 2>&1 || true
  if [[ "$unit_switched" -eq 1 ]]; then
    if [[ "$had_unit" -eq 1 ]]; then install -o root -g root -m 0644 "$backup/old-unit" "$unit"; else rm -f -- "$unit"; fi
  fi
  if [[ "$link_switched" -eq 1 ]]; then
    if [[ "$had_link" -eq 1 ]]; then
      local link_tmp="$root/current.rollback.$BASHPID"
      ln -s -- "$old_link" "$link_tmp"
      mv -Tf -- "$link_tmp" "$current"
    else rm -f -- "$current"; fi
  fi
  if [[ "$policy_created" -eq 1 ]]; then rm -f -- "$policy"; fi
  systemctl daemon-reload >/dev/null 2>&1 || true
  if [[ "$old_unit_enabled" -eq 1 ]]; then systemctl enable dinodia-os-updater.service >/dev/null 2>&1 || true; else systemctl disable dinodia-os-updater.service >/dev/null 2>&1 || true; fi
  if [[ "$old_unit_active" -eq 1 ]]; then
    systemctl restart dinodia-os-updater.service >/dev/null 2>&1 || true
    local restored previous_id=""
    if [[ "$had_link" -eq 1 ]]; then previous_id="$(basename -- "$(realpath -m "$current")")"; fi
    # The previous updater may predate identity reporting; require identity only if it reports one.
    if restored="$(wait_for_updater "$failed_pid" "" "")"; then
      local reported
      reported="$(updater_status | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const s=JSON.parse(d||"{}");process.stdout.write(s.updater&&s.updater.releaseId?s.updater.releaseId:"")})' 2>/dev/null || true)"
      if [[ -n "$reported" && "$reported" != "$previous_id" ]]; then
        echo "UPDATER RESTORE FAILED: the restarted updater reports $reported, expected the previous $previous_id. Manual attention is required." >&2
      else
        echo "Updater install failed; the previous updater ${previous_id:-release} was restored and restarted (pid ${restored%% *}, trust ${restored#* })." >&2
      fi
    else
      echo "UPDATER RESTORE FAILED: the previous updater did not restart. Manual attention is required." >&2
    fi
  else
    systemctl stop dinodia-os-updater.service >/dev/null 2>&1 || true
    echo "Updater install failed; the previous state (updater not running) was restored." >&2
  fi
  if [[ "$release_installed" -eq 1 ]]; then
    current_real="$(realpath -e "$current" 2>/dev/null || true)"
    if [[ "$current_real" != "$release" ]]; then rm -rf -- "$release"; fi
  fi
  [[ -z "$stage" ]] || rm -rf -- "$stage"
  [[ -z "$backup" ]] || rm -rf -- "$backup"
  return "$result"
}
trap restore EXIT

install -d -o root -g root -m 0755 "$stage/src/updater" "$stage/src/automations"
for name in service.js executor.js releaseManifest.js rolloutPolicy.js retention.js hiveRuntime.js installLock.js; do install -o root -g root -m 0444 "$source_dir/src/updater/$name" "$stage/src/updater/$name"; done
install -o root -g root -m 0444 "$source_dir/src/automations/constants.js" "$stage/src/automations/constants.js"
install -o root -g root -m 0444 "$source_dir/systemd/dinodia-os-updater.service" "$stage/dinodia-os-updater.service"
chown -R root:root "$stage"
chmod 0555 "$stage" "$stage/src" "$stage/src/updater" "$stage/src/automations"
mv -- "$stage" "$release"
stage=""
release_installed=1

if [[ -L "$current" ]]; then
  old_link="$(readlink -- "$current")"
  resolved_old="$(realpath -e "$current")"
  [[ "$resolved_old" == "$release_root/"* && -d "$resolved_old" ]] || { echo "Existing updater pointer is outside the root-owned release directory." >&2; exit 1; }
  had_link=1
elif [[ -e "$current" ]]; then
  echo "Refusing to replace a non-symlink updater pointer." >&2; exit 1
fi
if [[ -f "$unit" ]]; then cp -p -- "$unit" "$backup/old-unit"; had_unit=1; fi
if [[ ! -e "$policy" ]]; then
  install -o root -g root -m 0600 "$source_dir/systemd/dinodia-updater-policy.disabled.json" "$policy"
  policy_created=1
fi
[[ -f "$policy" && ! -L "$policy" && "$(stat -c '%U:%a' "$policy")" == "root:600" ]] || { echo "Updater trust policy is not a root-owned protected file." >&2; exit 1; }
link_tmp="$root/current.candidate.$BASHPID"
ln -s -- "$release" "$link_tmp"
mv -Tf -- "$link_tmp" "$current"
link_switched=1
unit_tmp="$(mktemp /etc/systemd/system/dinodia-os-updater.service.XXXXXX)"
cp -- "$release/dinodia-os-updater.service" "$unit_tmp"
install -o root -g root -m 0644 "$unit_tmp" "$unit"
rm -f -- "$unit_tmp"
unit_switched=1
systemctl daemon-reload
systemctl enable dinodia-os-updater.service
# `enable --now` would leave an already running predecessor updater on its old code. Always
# restart, then prove a NEW process runs the exact new updater release.
systemctl restart dinodia-os-updater.service
verified="$(wait_for_updater "$old_pid" "$build_id" "$expected_trust")" || { echo "The new updater did not start and verify; restoring the previous updater." >&2; exit 1; }
new_pid="${verified%% *}"
trust_state="${verified#* }"
[[ "$(realpath -e /proc/"$new_pid"/root 2>/dev/null || echo /)" == / ]] || { echo "The updater process is not in the host root." >&2; exit 1; }
tr '\0' ' ' </proc/"$new_pid"/cmdline | grep -Fq "/usr/lib/dinodia-os-updater/current/src/updater/service.js" || { echo "The running updater process is not the installed updater service." >&2; exit 1; }
# The updater must really hold CAP_SETUID and CAP_SETGID: its Store preflight runs `runuser -u dinodia`.
# (An explicit User=root in the unit silently removes CAP_SETUID on systemd 257.)
cap_eff="$(awk '/^CapEff:/ {print $2}' /proc/"$new_pid"/status 2>/dev/null || true)"
[[ "$cap_eff" =~ ^[0-9a-fA-F]+$ ]] && (( (16#$cap_eff & 0xc0) == 0xc0 )) || { echo "The running updater lacks CAP_SETUID/CAP_SETGID (CapEff=${cap_eff:-unknown}); it could not run the Store preflight as dinodia." >&2; exit 1; }
[[ "$(realpath -e "$current")" == "$release" ]] || { echo "The updater pointer moved during installation." >&2; exit 1; }
[[ "$(stat -c '%U' /usr/lib/dinodia-os-updater/current/src/updater/service.js)" == root ]] || { echo "Updater executable is not root-owned." >&2; exit 1; }
complete=1
echo "Isolated updater installed and running: release=$build_id pid=$new_pid previous_pid=$old_pid trust=$trust_state"
echo "UPDATER_RUNNING_RELEASE=$build_id UPDATER_PID=$new_pid UPDATER_TRUST=$trust_state"
