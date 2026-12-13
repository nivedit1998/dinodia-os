#!/usr/bin/env bash
# Disposable Linux integration test for scripts/install-updater-service.sh with REAL updater processes.
#
# Run only inside a throw-away container, with the predecessor updater (the code installed on the Pi
# today) exported from Git, e.g. from the repo root:
#   pred="$(mktemp -d)"; git archive <installed-updater-commit> src/updater src/automations/constants.js systemd scripts/install-updater-service.sh | tar -x -C "$pred"
#   docker run --rm --init --platform linux/arm64 -e DINODIA_UPDATER_INSTALLER_TEST=1 \
#     -v "$PWD:/repo:ro" -v "$pred:/pred:ro" node:20-bookworm bash /repo/test/updater-installer-linux.integration.sh
#
# Scenarios (each checks the real running process, its pid and what its control socket reports):
#   1. the PREDECESSOR updater (old code, old installer, no identity reporting) is installed and running
#   2. a new updater whose process cannot start: install fails; the previous updater is restored AND
#      restarted (new pid, old code), unit/policy unchanged, the failed release copy removed
#   3. a new updater that starts but fails verification (expected trust "ready" vs actual "unprovisioned"):
#      install fails; the previous updater is restored and restarted
#   4. UPGRADE FROM THE ALREADY RUNNING PREDECESSOR: the old process is replaced; the new process reports
#      exactly the new updater release and its own pid; trust is unprovisioned
#   5. new -> newer upgrade while running, same proofs
set -Eeuo pipefail

if [[ "$(id -u)" -ne 0 || ! -f /.dockerenv || "$(printenv DINODIA_UPDATER_INSTALLER_TEST 2>/dev/null || true)" != "1" ]]; then
  echo "Run only inside an explicitly disposable Linux container with DINODIA_UPDATER_INSTALLER_TEST=1." >&2
  exit 78
fi
pred_src="${DINODIA_PREDECESSOR_SOURCE:-/pred}"
[[ -f "$pred_src/src/updater/service.js" && -f "$pred_src/scripts/install-updater-service.sh" ]] || { echo "predecessor updater source missing at $pred_src" >&2; exit 78; }

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
PRED=native-v2-000000000000000000000001
BROKEN=native-v2-00000000000000000000000b
TRUSTFAIL=native-v2-00000000000000000000000c
NEW1=native-v2-0000000000000000000000a1
NEW2=native-v2-0000000000000000000000a2
os_release=/opt/dinodia-os-releases/native-v2-0000000000000000000000f0
unit=/etc/systemd/system/dinodia-os-updater.service
policy=/etc/dinodia-os/updater-policy.json
current=/usr/lib/dinodia-os-updater/current
results=()
pass() { results+=("$1"); echo "PASS: $1"; }
fail() { echo "FAIL: $1" >&2; exit 1; }

command -v node >/dev/null
[[ -x /usr/bin/node ]] || ln -s "$(command -v node)" /usr/bin/node
getent group dinodia >/dev/null || groupadd --system dinodia
id dinodia >/dev/null 2>&1 || useradd --system --no-create-home --gid dinodia --shell /usr/sbin/nologin dinodia
install -d -o root -g root -m 0755 /etc/dinodia-os /etc/dinodia-os/identity /etc/systemd/system /var/lib/dinodia-os "$os_release"
printf '{"buildId":"native-v2-0000000000000000000000f0","packageVersion":"2.0.2","mode":"native-v2","storeSchemaVersion":10}\n' >"$os_release/BUILD.json"
printf 'DINODIA_DATA_DIR=/var/lib/dinodia-os\n' >"$os_release/.env"; chmod 0600 "$os_release/.env"
ln -sfn "$os_release" /opt/dinodia-os
printf '{"serial":"DIN-TEST-1"}\n' >/etc/dinodia-os/identity/identity.json
install -o root -g root -m 0755 "$repo_root/scripts/ota-e2e/systemctl-shim.js" /usr/local/bin/systemctl
[[ "$(command -v systemctl)" == /usr/local/bin/systemctl ]]

# A reviewed source release in /opt/dinodia-os-releases/<id> carrying an updater package.
make_source() {
  local id="$1" from="$2" dir="/opt/dinodia-os-releases/$1"
  install -d -o root -g root -m 0755 "$dir/src/updater" "$dir/src/automations" "$dir/systemd" "$dir/scripts"
  cp "$from"/src/updater/*.js "$dir/src/updater/"
  cp "$from/src/automations/constants.js" "$dir/src/automations/"
  cp "$from/systemd/dinodia-os-updater.service" "$from/systemd/dinodia-updater-policy.disabled.json" "$dir/systemd/"
  cp "$from/scripts/install-updater-service.sh" "$dir/scripts/"
}
pid_now() { systemctl show -p MainPID --value dinodia-os-updater.service; }
alive() { kill -0 "$1" 2>/dev/null; }
status_as_dinodia() {
  runuser -u dinodia -- node -e '
const net=require("node:net");const s=net.createConnection("/run/dinodia-os-updater/control.sock");let d="";
s.setTimeout(4000,()=>process.exit(2));s.on("error",()=>process.exit(2));
s.on("connect",()=>s.write(JSON.stringify({operation:"status"})+"\n"));
s.on("data",c=>{d+=c;const i=d.indexOf("\n");if(i<0)return;const r=JSON.parse(d.slice(0,i));if(!r.ok)process.exit(1);process.stdout.write(JSON.stringify({trust:r.status.trustState,release:r.status.updater?r.status.updater.releaseId:null,pid:r.status.updater?r.status.updater.pid:null}));s.destroy();});'
}
wait_status() { local i out; for ((i = 0; i < 80; i += 1)); do out="$(status_as_dinodia 2>/dev/null)" && { echo "$out"; return 0; }; sleep 0.25; done; return 1; }
field() { node -e 'const v=JSON.parse(process.argv[1])[process.argv[2]];process.stdout.write(v===null?"null":String(v))' "$1" "$2"; }

make_source "$PRED" "$pred_src"
make_source "$NEW1" "$repo_root"
make_source "$NEW2" "$repo_root"
make_source "$TRUSTFAIL" "$repo_root"
make_source "$BROKEN" "$repo_root"
sed -i '1a process.exit(7);' "/opt/dinodia-os-releases/$BROKEN/src/updater/service.js"

# 1. predecessor installed exactly as on the Pi today (its own installer, enable --now)
bash "/opt/dinodia-os-releases/$PRED/scripts/install-updater-service.sh" "/opt/dinodia-os-releases/$PRED" "$PRED" >/dev/null
pid_pred="$(pid_now)"; alive "$pid_pred" || fail "predecessor not running"
st="$(wait_status)" || fail "predecessor status"
# Updaters since 449e4ba report their release; the oldest predecessor (4eb0fd6) reports none.
pred_reports="$(field "$st" release)"
[[ "$(field "$st" trust)" == unprovisioned && ( "$pred_reports" == null || "$pred_reports" == "$PRED" ) ]] || fail "predecessor status $st"
unit_hash="$(sha256sum "$unit" | awk '{print $1}')"; policy_hash="$(sha256sum "$policy" | awk '{print $1}')"
pass "predecessor updater (previous code) running pid=$pid_pred, reported release $pred_reports, trust unprovisioned"

# 2. new process cannot start -> restore + restart the previous updater
if out="$(bash "/opt/dinodia-os-releases/$BROKEN/scripts/install-updater-service.sh" "/opt/dinodia-os-releases/$BROKEN" "$BROKEN" 2>&1)"; then fail "broken updater install succeeded"; fi
grep -q "previous updater $PRED was restored and restarted" <<<"$out" || fail "no restore report: $out"
[[ "$(readlink -f "$current")" == "/usr/lib/dinodia-os-updater/releases/$PRED" ]] || fail "pointer not restored"
[[ "$(sha256sum "$unit" | awk '{print $1}')" == "$unit_hash" && "$(sha256sum "$policy" | awk '{print $1}')" == "$policy_hash" ]] || fail "unit/policy changed"
[[ ! -e "/usr/lib/dinodia-os-updater/releases/$BROKEN" ]] || fail "failed release copy left behind"
pid_after2="$(pid_now)"; alive "$pid_after2" && [[ "$pid_after2" -ne "$pid_pred" ]] || fail "previous updater not restarted"
! alive "$pid_pred" || fail "old pid still alive"
st="$(wait_status)" && [[ "$(field "$st" trust)" == unprovisioned && "$(field "$st" release)" == "$pred_reports" ]] || fail "restored status $st"
pass "failed start: previous updater restored and restarted (pid $pid_pred -> $pid_after2), unit+policy unchanged, failed copy removed"

# 3. new process starts but fails verification -> restore + restart the previous updater
if out="$(DINODIA_EXPECTED_UPDATER_TRUST=ready bash "/opt/dinodia-os-releases/$TRUSTFAIL/scripts/install-updater-service.sh" "/opt/dinodia-os-releases/$TRUSTFAIL" "$TRUSTFAIL" 2>&1)"; then fail "trust-mismatch install succeeded"; fi
grep -q "failed verification: trust-mismatch unprovisioned" <<<"$out" || fail "no verification failure: $out"
grep -q "previous updater $PRED was restored and restarted" <<<"$out" || fail "no restore report: $out"
[[ "$(readlink -f "$current")" == "/usr/lib/dinodia-os-updater/releases/$PRED" && ! -e "/usr/lib/dinodia-os-updater/releases/$TRUSTFAIL" ]] || fail "not restored"
pid_after3="$(pid_now)"; alive "$pid_after3" && [[ "$pid_after3" -ne "$pid_after2" ]] || fail "previous updater not restarted after verification failure"
st="$(wait_status)" && [[ "$(field "$st" release)" == "$pred_reports" ]] || fail "restored status $st"
pass "failed verification: previous updater restored and restarted (pid $pid_after2 -> $pid_after3)"

# 4. upgrade from the ALREADY RUNNING predecessor
out="$(DINODIA_EXPECTED_UPDATER_TRUST=unprovisioned bash "/opt/dinodia-os-releases/$NEW1/scripts/install-updater-service.sh" "/opt/dinodia-os-releases/$NEW1" "$NEW1")" || fail "upgrade failed"
pid_new1="$(pid_now)"
grep -q "UPDATER_RUNNING_RELEASE=$NEW1 UPDATER_PID=$pid_new1 UPDATER_TRUST=unprovisioned" <<<"$out" || fail "installer report: $out"
[[ "$pid_new1" -ne "$pid_after3" ]] && ! alive "$pid_after3" || fail "predecessor process was not replaced"
st="$(wait_status)"
[[ "$(field "$st" release)" == "$NEW1" && "$(field "$st" pid)" == "$pid_new1" && "$(field "$st" trust)" == unprovisioned ]] || fail "new status $st"
tr '\0' ' ' </proc/"$pid_new1"/cmdline | grep -Fq "$current/src/updater/service.js" || fail "cmdline"
pass "upgrade from running predecessor: pid $pid_after3 -> $pid_new1, socket reports release $NEW1 pid $pid_new1, trust unprovisioned"

# 5. new -> newer while running
out="$(bash "/opt/dinodia-os-releases/$NEW2/scripts/install-updater-service.sh" "/opt/dinodia-os-releases/$NEW2" "$NEW2")" || fail "second upgrade failed"
pid_new2="$(pid_now)"
st="$(wait_status)"
[[ "$pid_new2" -ne "$pid_new1" && "$(field "$st" release)" == "$NEW2" && "$(field "$st" pid)" == "$pid_new2" ]] || fail "second upgrade status $st"
pass "new -> newer upgrade: pid $pid_new1 -> $pid_new2, socket reports $NEW2"

systemctl stop dinodia-os-updater.service
node -e 'console.log(JSON.stringify({installer:"pass",checks:process.argv.slice(1)}))' "${results[@]}"
