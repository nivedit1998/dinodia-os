"""Disposable harness for scripts/ota-yubikey-signer.py. No YubiKey is used or needed.

A stub `ykman.scripting` / `yubikit.piv` (real Ed25519 crypto behind a fake token API) records
every call. The signer runs as a real process, either with NO controlling terminal (new session,
stdin a pipe) or with a real pseudo-terminal as its controlling terminal. Prints one JSON report.
usage: python harness.py <path to ota-yubikey-signer.py>
"""

import base64
import fcntl
import importlib.util
import json
import os
import select
import subprocess
import sys
import tempfile
import termios
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

SIGNER = os.path.abspath(sys.argv[1])
WORK = tempfile.mkdtemp(prefix="dinodia-signer-harness-")
STUBS = os.path.join(WORK, "stubs")
os.makedirs(os.path.join(STUBS, "ykman"))
os.makedirs(os.path.join(STUBS, "yubikit"))
open(os.path.join(STUBS, "ykman", "__init__.py"), "w").close()
open(os.path.join(STUBS, "yubikit", "__init__.py"), "w").close()

STUB_SCRIPTING = r'''
import json, os
CFG = json.load(open(os.environ["SIGNER_STUB_CONFIG"]))
def log(event, **kw):
    with open(CFG["log"], "a") as f: f.write(json.dumps({"event": event, **kw}) + "\n")
class _Info:
    serial = CFG["serial"]
class _Conn:
    def __enter__(self): log("smart_card"); return self
    def __exit__(self, *a): return False
class _Device:
    info = _Info()
    def smart_card(self): return _Conn()
def scan_devices():
    log("scan_devices")
    return ({0x0407: CFG["devices"]} if CFG["devices"] else {}), 1
def single(prompt=True):
    log("single")
    if CFG["devices"] == 0: raise RuntimeError("would wait forever for a YubiKey")
    return _Device()
'''
STUB_PIV = r'''
import json, os
from enum import IntEnum
from cryptography.hazmat.primitives import serialization
CFG = json.load(open(os.environ["SIGNER_STUB_CONFIG"]))
def log(event, **kw):
    with open(CFG["log"], "a") as f: f.write(json.dumps({"event": event, **kw}) + "\n")
class KEY_TYPE(IntEnum):
    RSA2048 = 0x07; ED25519 = 0xE0
class PIN_POLICY(IntEnum):
    DEFAULT = 0; NEVER = 1; ONCE = 2; ALWAYS = 3; MATCH_ONCE = 4; MATCH_ALWAYS = 5
class TOUCH_POLICY(IntEnum):
    DEFAULT = 0; NEVER = 1; ALWAYS = 2; CACHED = 3
def SLOT(value): return value
_KEY = serialization.load_pem_private_key(open(CFG["private_key"], "rb").read(), None)
class _Meta:
    key_type = KEY_TYPE[CFG["key_type"]]
    pin_policy = PIN_POLICY[CFG["pin_policy"]]
    touch_policy = TOUCH_POLICY[CFG["touch_policy"]]
    generated = CFG["generated"]
    public_key = serialization.load_pem_public_key(open(CFG["public_key"], "rb").read())
class PivSession:
    def __init__(self, connection): log("piv_session")
    def get_slot_metadata(self, slot): log("get_slot_metadata", slot=slot); return _Meta()
    def verify_pin(self, pin): log("verify_pin", pin=pin)
    def sign(self, slot, key_type, message, hash_alg): log("sign", slot=slot); return _KEY.sign(message)
'''
open(os.path.join(STUBS, "ykman", "scripting.py"), "w").write(STUB_SCRIPTING)
open(os.path.join(STUBS, "yubikit", "piv.py"), "w").write(STUB_PIV)

TOKEN_KEY = Ed25519PrivateKey.generate()
OTHER_KEY = Ed25519PrivateKey.generate()
def write_key(name, key):
    priv = os.path.join(WORK, name + ".private.pem"); pub = os.path.join(WORK, name + ".public.pem")
    open(priv, "wb").write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    open(pub, "wb").write(key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
    return priv, pub
TOKEN_PRIV, TOKEN_PUB = write_key("token", TOKEN_KEY)
OTHER_PRIV, OTHER_PUB = write_key("other", OTHER_KEY)
import hashlib
FINGERPRINT = hashlib.sha256(TOKEN_KEY.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)).hexdigest()
MESSAGE = b'{"version":2,"releaseId":"native-v2-000000000000000000000001","test":"harness only"}'
PIN = "135792"
results = []

def config(**overrides):
    cfg = {"serial": 42215476, "devices": 1, "key_type": "ED25519", "pin_policy": "ALWAYS", "touch_policy": "ALWAYS", "generated": True,
           "private_key": TOKEN_PRIV, "public_key": TOKEN_PUB, "log": os.path.join(WORK, "log-%d.jsonl" % len(results))}
    cfg.update(overrides)
    path = os.path.join(WORK, "cfg-%d.json" % len(results))
    json.dump(cfg, open(path, "w"))
    if os.path.exists(cfg["log"]): os.remove(cfg["log"])
    return path, cfg["log"]

def events(log):
    return [json.loads(line) for line in open(log)] if os.path.exists(log) else []

def args(serial=42215476, fingerprint=FINGERPRINT, slot="9c"):
    return ["--slot", slot, "--serial", str(serial), "--fingerprint", fingerprint]

def env_for(cfg_path):
    return {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": STUBS, "SIGNER_STUB_CONFIG": cfg_path, "LANG": "C"}

def run_without_tty(cfg_path, argv):
    p = subprocess.run([sys.executable, SIGNER] + argv, input=MESSAGE, capture_output=True, env=env_for(cfg_path), start_new_session=True, timeout=30)
    return p.returncode, p.stdout.decode(), p.stderr.decode(), ""

def run_with_pty(cfg_path, argv, answer=PIN + "\n"):
    """The signer gets a real pseudo-terminal as its CONTROLLING terminal; stdin/stdout stay pipes."""
    master, slave = os.openpty()
    slave_name = os.ttyname(slave)
    in_r, in_w = os.pipe(); out_r, out_w = os.pipe(); err_r, err_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            fd = os.open(slave_name, os.O_RDWR)
            fcntl.ioctl(fd, termios.TIOCSCTTY, 0)
            os.set_inheritable(fd, True)  # Python opens close-on-exec; the tty must survive exec
            os.dup2(in_r, 0); os.dup2(out_w, 1); os.dup2(err_w, 2)
            # Keep `fd` open: like a real Terminal session, some descriptor must stay on the tty or
            # macOS drops it as the controlling terminal. stdin/stdout/stderr remain pipes.
            for f in (master, slave, in_r, in_w, out_r, out_w, err_r, err_w):
                try: os.close(f)
                except OSError: pass
            os.execve(sys.executable, [sys.executable, SIGNER] + argv, env_for(cfg_path))
        finally:
            os._exit(127)
    for f in (slave, in_r, out_w, err_w): os.close(f)
    os.write(in_w, MESSAGE); os.close(in_w)
    seen = b""; answered = False; deadline = time.time() + 20; status = None
    while time.time() < deadline:
        ready, _, _ = select.select([master], [], [], 0.2)
        if master in ready:
            try: chunk = os.read(master, 4096)
            except OSError: break
            if not chunk: break
            seen += chunk
            if not answered and b"PIN" in seen:
                os.write(master, answer.encode()); answered = True
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = st; break
    if status is None:
        if time.time() >= deadline:
            os.kill(pid, 9)
        _, status = os.waitpid(pid, 0)
    out = os.read(out_r, 65536).decode(); err = os.read(err_r, 65536).decode()
    try:
        while True:
            ready, _, _ = select.select([master], [], [], 0.1)
            if not ready: break
            chunk = os.read(master, 4096)
            if not chunk: break
            seen += chunk
    except OSError:
        pass
    os.close(master); os.close(out_r); os.close(err_r)
    return os.waitstatus_to_exitcode(status), out, err, seen.decode(errors="replace")

def check(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": detail})
    sys.stderr.write(("ok   " if ok else "FAIL ") + name + "\n"); sys.stderr.flush()

# 1. No controlling terminal: refused before the manifest, the token or a PIN is touched.
cfg, log = config()
code, out, err, _ = run_without_tty(cfg, args())
ev = [e["event"] for e in events(log)]
check("no controlling terminal is refused before any token access or PIN read",
      code == 2 and out == "" and "no controlling terminal" in err and ev == [], {"code": code, "err": err.strip(), "events": ev})

# 2. Happy path with a real controlling terminal: echo-free PIN, touch prompt, verified signature on stdout.
cfg, log = config()
code, out, err, tty = run_with_pty(cfg, args())
ev = events(log)
sig_ok = False
try:
    TOKEN_KEY.public_key().verify(base64.urlsafe_b64decode(out + "=" * (-len(out) % 4)), MESSAGE); sig_ok = len(out) == 86
except Exception:
    pass
check("with a controlling terminal: one verified 64-byte signature, PIN sent once, not echoed",
      code == 0 and sig_ok and [e["event"] for e in ev].count("verify_pin") == 1 and [e for e in ev if e["event"] == "verify_pin"][0]["pin"] == PIN
      and PIN not in tty and "Touch the YubiKey" in tty and PIN not in out and PIN not in err,
      {"code": code, "sigLen": len(out), "events": [e["event"] for e in ev], "pinEchoed": PIN in tty})
order = [e["event"] for e in ev]
check("every token and slot check happens before the PIN is requested",
      all(x in order for x in ("get_slot_metadata", "verify_pin", "sign")) and order.index("get_slot_metadata") < order.index("verify_pin") < order.index("sign"),
      {"order": order, "code": code, "err": err.strip(), "tty": tty[-300:]})

# 3. Slot-policy and identity refusals: refused before any PIN prompt or verify_pin.
cases = [
    ("PIN policy ONCE", {"pin_policy": "ONCE"}, args(), "PIN policy must be ALWAYS"),
    ("PIN policy DEFAULT", {"pin_policy": "DEFAULT"}, args(), "PIN policy must be ALWAYS"),
    ("PIN policy NEVER", {"pin_policy": "NEVER"}, args(), "PIN policy must be ALWAYS"),
    ("PIN policy MATCH_ALWAYS", {"pin_policy": "MATCH_ALWAYS"}, args(), "PIN policy must be ALWAYS"),
    ("touch policy CACHED", {"touch_policy": "CACHED"}, args(), "touch policy must be ALWAYS"),
    ("touch policy NEVER", {"touch_policy": "NEVER"}, args(), "touch policy must be ALWAYS"),
    ("touch policy DEFAULT", {"touch_policy": "DEFAULT"}, args(), "touch policy must be ALWAYS"),
    ("imported key", {"generated": False}, args(), "imported, not generated"),
    ("non-Ed25519 key", {"key_type": "RSA2048"}, args(), "does not hold an Ed25519 key"),
    ("different public key", {"public_key": OTHER_PUB, "private_key": OTHER_PRIV}, args(), "does not match the approved fingerprint"),
    ("wrong serial", {}, args(serial=12345678), "serial mismatch"),
    ("two YubiKeys", {"devices": 2}, args(), "exactly one YubiKey"),
    ("no YubiKey (no endless wait)", {"devices": 0}, args(), "exactly one YubiKey"),
]
for name, overrides, argv, expect in cases:
    cfg, log = config(**overrides)
    code, out, err, tty = run_with_pty(cfg, argv)
    ev = [e["event"] for e in events(log)]
    check("refused: " + name, code == 2 and out == "" and expect in err and "verify_pin" not in ev and "sign" not in ev and "PIN (release signer)" not in tty,
          {"code": code, "err": err.strip(), "events": ev})

# 4. A PIN of the wrong length is never sent to the token (it would burn one of three tries).
for bad in ["12345", "123456789", ""]:
    cfg, log = config()
    code, out, err, tty = run_with_pty(cfg, args(), answer=bad + "\n")
    ev = [e["event"] for e in events(log)]
    check("PIN %r is refused locally without verify_pin" % bad, code == 2 and "verify_pin" not in ev and "6 to 8 characters" in err, {"code": code, "events": ev})

# 5. Echo-free entry unavailable: refused BEFORE any byte of a PIN is read (in-process, with a real pty).
spec = importlib.util.spec_from_file_location("ota_yubikey_signer_under_test", SIGNER)
signer = importlib.util.module_from_spec(spec); spec.loader.exec_module(signer)
master, slave = os.openpty()
# No input is queued: the signer must refuse before it would read anything (and with ECHO left on,
# queued input would be echoed into an output queue nobody drains here).
real_set, real_read = termios.tcsetattr, os.read
reads = []
def counting_read(fd, n):
    reads.append(fd); return real_read(fd, n)
try:
    termios.tcsetattr = lambda fd, when, attrs: None   # a terminal that silently keeps ECHO on
    os.read = counting_read
    try:
        signer.read_pin(slave); refused = None
    except signer.Refused as e:
        refused = str(e)
finally:
    termios.tcsetattr, os.read = real_set, real_read
check("echo cannot be switched off: refused before reading any PIN byte", refused and "echo-free" in refused and reads == [], {"refused": refused, "reads": len(reads)})
real_get = termios.tcgetattr
try:
    def broken(fd): raise termios.error(25, "Inappropriate ioctl for device")
    termios.tcgetattr = broken
    try:
        signer.with_echo_off(slave, lambda: "read"); refused = None
    except signer.Refused as e:
        refused = str(e)
finally:
    termios.tcgetattr = real_get
check("terminal attributes unavailable: refused", refused and "echo-free" in refused, refused)
attrs_before = termios.tcgetattr(slave)
signer.with_echo_off(slave, lambda: None)
check("terminal echo is restored afterwards", termios.tcgetattr(slave)[3] == attrs_before[3])
os.close(master); os.close(slave)

# 6. Importing the module (as this harness just did) must not run main(); `ykman script` (exec with
#    empty globals, so __name__ == "builtins") must. Prove the second with the real entry style.
cfg, log = config()
code = subprocess.run([sys.executable, "-c", "import sys; sys.argv=['s','--slot','9c','--serial','1','--fingerprint','x']; exec(open(sys.argv_path).read(), {})".replace("sys.argv_path", repr(SIGNER))],
                      input=b"", capture_output=True, env=env_for(cfg), start_new_session=True, timeout=30)
check("the ykman-script entry style (exec with empty globals) runs main and refuses a bad fingerprint", code.returncode == 2 and b"--fingerprint must be" in code.stderr, code.stderr.decode().strip())

failed = [r for r in results if not r["ok"]]
print(json.dumps({"passed": len(results) - len(failed), "failed": failed, "checks": [r["name"] for r in results]}, indent=1, default=str))
sys.exit(1 if failed else 0)
