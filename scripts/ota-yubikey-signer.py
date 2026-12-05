"""Dinodia release signer for a YubiKey PIV Ed25519 key. Run ONLY through `ykman script -f`.

Usage (called by `scripts/ota-release.js sign --signer external:...`, never by hand):
  ykman script -f ota-yubikey-signer.py --slot 9c --serial 12345678 --fingerprint <64 hex>

* Reads the exact canonical manifest bytes on stdin and writes ONLY the raw 64-byte Ed25519
  signature, base64url without padding, to stdout.
* Refuses unless: exactly one YubiKey with the expected serial is present; the slot holds an
  Ed25519 key that was GENERATED ON THE TOKEN with touch policy ALWAYS; and the slot's public key
  SHA-256 (SPKI DER) equals the pinned --fingerprint. The private key never leaves the token.
* The PIN is read from the terminal (/dev/tty) by getpass, used once, and never printed, logged,
  stored or passed on the command line. Prompts go to the terminal, not stdout.
* The produced signature is verified against the slot's public key before it is printed.
"""

import argparse
import base64
import getpass
import hashlib
import sys

from cryptography.hazmat.primitives import serialization
from ykman import scripting as s
from yubikit.piv import KEY_TYPE, SLOT, TOUCH_POLICY, PivSession


def tty(message):
    try:
        with open("/dev/tty", "w") as out:
            out.write(message + "\n")
    except OSError:
        sys.stderr.write(message + "\n")


def fail(message):
    tty("Signer refused: " + message)
    sys.exit(2)


def main(argv):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--slot", required=True, choices=["9a", "9c", "9d", "9e", "82", "83", "84", "85", "86", "87", "88", "89", "8a", "8b", "8c", "8d", "8e", "8f", "90", "91", "92", "93", "94", "95"])
    parser.add_argument("--serial", required=True, type=int)
    parser.add_argument("--fingerprint", required=True)
    args = parser.parse_args(argv)
    pinned = args.fingerprint.lower()
    if len(pinned) != 64 or any(c not in "0123456789abcdef" for c in pinned):
        fail("--fingerprint must be the 64-hex SHA-256 of the approved public key (SPKI DER)")

    message = sys.stdin.buffer.read()
    if not message or len(message) > 16 * 1024 or not message.startswith(b"{"):
        fail("expected one canonical manifest on stdin")

    device = s.single(prompt=False)
    if device.info.serial != args.serial:
        fail("the connected YubiKey is not the approved release signer (serial mismatch)")
    with device.smart_card() as connection:
        piv = PivSession(connection)
        slot = SLOT(int(args.slot, 16))
        meta = piv.get_slot_metadata(slot)
        if meta.key_type != KEY_TYPE.ED25519:
            fail("the slot does not hold an Ed25519 key")
        if not meta.generated:
            fail("the slot key was imported, not generated on the token")
        if meta.touch_policy != TOUCH_POLICY.ALWAYS:
            fail("the slot key does not require a touch for every signature")
        public_key = meta.public_key
        der = public_key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        if hashlib.sha256(der).hexdigest() != pinned:
            fail("the slot public key does not match the approved fingerprint")
        pin = getpass.getpass("YubiKey PIV PIN (release signer): ")
        try:
            piv.verify_pin(pin)
        finally:
            pin = None
        tty("Touch the YubiKey now to sign this Dinodia release.")
        signature = piv.sign(slot, KEY_TYPE.ED25519, message, None)
    if len(signature) != 64:
        fail("the token did not return a raw 64-byte Ed25519 signature")
    public_key.verify(signature, message)  # raises if the signature is not valid for these exact bytes
    sys.stdout.write(base64.urlsafe_b64encode(signature).decode("ascii").rstrip("="))
    sys.stdout.flush()


main(sys.argv[1:])
