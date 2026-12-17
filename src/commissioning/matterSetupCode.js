"use strict";

const { QrPairingCodeCodec, ManualPairingCodeCodec, isValidPasscode, MATTER_QR_CODE_SINGLE_PAYLOAD_MAX_LENGTH } = require("@matter/types");

// Matter setup material arrives either as the QR text (MT:...) or as the
// 11-digit (21-digit with vendor/product) manual pairing code that other
// controllers, such as the tado app, display. Both carry the same passcode and
// are accepted by the Matter server's commission_with_code. The caller keeps
// the returned `code` only in the vault and never logs it.
function normalizeMatterSetupCode(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (/^MT:/iu.test(text)) {
    if (text.length < 20 || text.length > MATTER_QR_CODE_SINGLE_PAYLOAD_MAX_LENGTH || !/^MT:[0-9A-Z.*-]+$/iu.test(text)) return null;
    let decoded;
    try { decoded = QrPairingCodeCodec.decode(text, true); } catch { return null; }
    if (!Array.isArray(decoded) || decoded.length !== 1 || !isValidPasscode(Number(decoded[0]?.passcode))
      || !Number.isInteger(Number(decoded[0]?.discriminator)) || Number(decoded[0].discriminator) < 0 || Number(decoded[0].discriminator) > 4095) return null;
    return { kind: "qr", code: text };
  }
  // Printed manual codes are grouped with spaces or hyphens (1122-422-2104).
  const digits = text.replace(/[\s-]/gu, "");
  if (!/^(?:\d{11}|\d{21})$/u.test(digits) || /[^\d\s-]/u.test(text)) return null;
  let decoded;
  try { decoded = ManualPairingCodeCodec.decode(digits); } catch { return null; }
  if (!decoded || !isValidPasscode(Number(decoded.passcode))) return null;
  return { kind: "manual", code: digits };
}

module.exports = { normalizeMatterSetupCode };
