"""Dinodia release signer for a YubiKey PIV Ed25519 key. Run ONLY through `ykman script -f`.

Usage (called by `scripts/ota-release.js sign --signer external:...`, never by hand):
  ykman script -f ota-yubikey-signer.py --slot 9c --serial 12345678 --fingerprint <64 hex>

* Requires a CONTROLLING TERMINAL (/dev/tty) and refuses before reading any PIN or touching the
  token if there is none, or if the terminal cannot be switched to echo-free input.
* Reads the exact canonical manifest bytes on stdin and writes ONLY the raw 64-byte Ed25519
  signature, base64url without padding, to stdout.
* Refuses unless: exactly one YubiKey is connected and it has the expected serial; the slot holds
  an Ed25519 key that was GENERATED ON THE TOKEN; the slot's PIN policy is ALWAYS (PIN for every
  signature); its touch policy is ALWAYS; and the slot's public key SHA-256 (SPKI DER) equals the
  pinned --fingerprint. All of this is checked BEFORE the PIN is requested. The private key never
  leaves the token.
* The PIN is read from the terminal with echo switched off (verified), used once, and never
  printed, logged, stored or passed on the command line. Prompts go to the terminal, not stdout.
* The produced signature is verified against the slot's public key before it is printed.
"""

import argparse
import base64
import hashlib
import os
import sys
import termios

SLOTS = ["9a", "9c", "9d", "9e"] + ["%x" % n for n in range(0x82, 0x96)]
PIN_MAX_BYTES = 64


class Refused(Exception):
    pass


def open_controlling_terminal():
    """Open the controlling terminal and prove echo can be switched off, before anything else."""
    try:
        fd = os.open("/dev/tty", os.O_RDWR | getattr(os, "O_NOCTTY", 0))
    except OSError:
        raise Refused("no controlling terminal: run this from an interactive Terminal window (the PIN is never read from a pipe or file)")
    try:
        if not os.isatty(fd):
            raise Refused("/dev/tty is not a terminal")
        with_echo_off(fd, lambda: None)  # preflight: echo-free entry must work before we go further
    except Refused:
        os.close(fd)
        raise
    except Exception:
        os.close(fd)
        raise Refused("echo-free PIN entry is unavailable on this terminal")
    return fd


def with_echo_off(fd, action):
    """Run action() with terminal echo off; verify echo really is off first; always restore."""
    try:
        original = termios.tcgetattr(fd)
    except termios.error:
        raise Refused("echo-free PIN entry is unavailable on this terminal")
    quiet = list(original)
    quiet[3] = (quiet[3] & ~termios.ECHO) | termios.ECHONL
    try:
        termios.tcsetattr(fd, termios.TCSAFLUSH, quiet)
        if termios.tcgetattr(fd)[3] & termios.ECHO:
            raise Refused("echo-free PIN entry is unavailable on this terminal")
        return action()
    except termios.error:
        raise Refused("echo-free PIN entry is unavailable on this terminal")
    finally:
        try:
            termios.tcsetattr(fd, termios.TCSAFLUSH, original)
        except termios.error:
            pass


def say(fd, message):
    os.write(fd, (message + "\n").encode("utf-8"))


def read_pin(fd):
    def read_line():
        os.write(fd, b"YubiKey PIV PIN (release signer): ")
        data = b""
        while len(data) <= PIN_MAX_BYTES:
            chunk = os.read(fd, 1)
            if not chunk or chunk in (b"\n", b"\r"):
                break
            data += chunk
        return data
    raw = with_echo_off(fd, read_line)
    try:
        pin = raw.decode("utf-8")
    finally:
        raw = None
    if not 6 <= len(pin) <= 8:
        raise Refused("a PIV PIN is 6 to 8 characters; nothing was sent to the token")
    return pin


def check_slot(meta, pinned, piv_module):
    KEY_TYPE, PIN_POLICY, TOUCH_POLICY = piv_module.KEY_TYPE, piv_module.PIN_POLICY, piv_module.TOUCH_POLICY
    from cryptography.hazmat.primitives import serialization
    if meta.key_type != KEY_TYPE.ED25519:
        raise Refused("the slot does not hold an Ed25519 key")
    if not meta.generated:
        raise Refused("the slot key was imported, not generated on the token")
    if meta.pin_policy != PIN_POLICY.ALWAYS:
        raise Refused("the slot key does not require the PIN for every signature (PIN policy must be ALWAYS)")
    if meta.touch_policy != TOUCH_POLICY.ALWAYS:
        raise Refused("the slot key does not require a touch for every signature (touch policy must be ALWAYS)")
    public_key = meta.public_key
    der = public_key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    if hashlib.sha256(der).hexdigest() != pinned:
        raise Refused("the slot public key does not match the approved fingerprint")
    return public_key


def run(argv, stdin, stdout):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--slot", required=True, choices=SLOTS)
    parser.add_argument("--serial", required=True, type=int)
    parser.add_argument("--fingerprint", required=True)
    args = parser.parse_args(argv)
    pinned = args.fingerprint.lower()
    if len(pinned) != 64 or any(c not in "0123456789abcdef" for c in pinned):
        raise Refused("--fingerprint must be the 64-hex SHA-256 of the approved public key (SPKI DER)")

    tty = open_controlling_terminal()  # FIRST: no terminal / no echo-free input -> refuse before anything else
    try:
        message = stdin.read(16 * 1024 + 1)
        if not message or len(message) > 16 * 1024 or not message.startswith(b"{"):
            raise Refused("expected one canonical manifest on stdin")

        from ykman import scripting as s
        from yubikit import piv as piv_module

        pids, _ = s.scan_devices()
        if sum(pids.values()) != 1:
            raise Refused("connect exactly one YubiKey (the approved release signer)")
        device = s.single(prompt=False)
        if device.info.serial != args.serial:
            raise Refused("the connected YubiKey is not the approved release signer (serial mismatch)")
        with device.smart_card() as connection:
            piv = piv_module.PivSession(connection)
            slot = piv_module.SLOT(int(args.slot, 16))
            public_key = check_slot(piv.get_slot_metadata(slot), pinned, piv_module)
            pin = read_pin(tty)  # only after every token and slot check has passed
            try:
                piv.verify_pin(pin)
            finally:
                pin = None
            say(tty, "Touch the YubiKey now to sign this Dinodia release.")
            signature = piv.sign(slot, piv_module.KEY_TYPE.ED25519, message, None)
        if len(signature) != 64:
            raise Refused("the token did not return a raw 64-byte Ed25519 signature")
        public_key.verify(signature, message)  # raises if the signature is not valid for these exact bytes
        stdout.write(base64.urlsafe_b64encode(signature).decode("ascii").rstrip("="))
        stdout.flush()
    finally:
        os.close(tty)


def main(argv):
    try:
        run(argv, sys.stdin.buffer, sys.stdout)
    except Refused as error:
        sys.stderr.write("Signer refused: %s\n" % error)
        sys.exit(2)


# `ykman script` executes this file with an empty globals dict (so __name__ is "builtins");
# a test imports it as a module and calls run() directly.
if __name__ in ("__main__", "builtins"):
    main(sys.argv[1:])
