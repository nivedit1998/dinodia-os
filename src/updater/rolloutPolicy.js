"use strict";

const crypto = require("node:crypto");

// Pure, I/O-free activation timing for signed OTA offers. The updater calls
// this with its own trusted clock. Windows are expressed in a named IANA time
// zone as minutes after local midnight so DST transitions are handled by the
// platform time-zone database rather than by hand-written offset arithmetic.

const MINUTE = 60_000;
const formatters = new Map();

function localMinuteOfDay(ms, timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone, hour12: false, hour: "2-digit", minute: "2-digit" });
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(new Date(ms));
  const hour = Number(parts.find((part) => part.type === "hour")?.value) % 24;
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return hour * 60 + minute;
}

function inWindow(ms, window) {
  if (!window) return true;
  const minute = localMinuteOfDay(ms, window.timeZone);
  return window.startMinute < window.endMinute
    ? minute >= window.startMinute && minute < window.endMinute
    : minute >= window.startMinute || minute < window.endMinute; // overnight window
}

function windowLengthMinutes(window) {
  if (!window) return 24 * 60;
  return window.startMinute < window.endMinute ? window.endMinute - window.startMinute : 1440 - window.startMinute + window.endMinute;
}

/** Stable per-Hub offset so a cohort does not activate in the same second. */
function jitterMs(hubSerial, attemptId, jitterSeconds, window) {
  if (!jitterSeconds) return 0;
  const cap = Math.min(jitterSeconds * 1000, Math.floor(windowLengthMinutes(window) * MINUTE / 2));
  const digest = crypto.createHash("sha256").update(`${hubSerial}\0${attemptId}`).digest();
  return Number(digest.readUInt32BE(0)) % (cap + 1);
}

function windowEntry(ms, window) {
  let cursor = Math.floor(ms / MINUTE) * MINUTE;
  for (let step = 0; step < 24 * 60 + 1; step += 1) {
    if (!inWindow(cursor - MINUTE, window)) return cursor;
    cursor -= MINUTE;
  }
  return cursor;
}

/**
 * @returns {{allowed:boolean, reason:string, retryAt:number|null}}
 */
function activationDecision({ now, activation, hubSerial, attemptId, expiresAt }) {
  const notBefore = Date.parse(activation.notBefore);
  const offset = jitterMs(hubSerial, attemptId, activation.jitterSeconds, activation.window);
  if (now >= expiresAt) return { allowed: false, reason: "authorization_expired", retryAt: null };
  if (now < notBefore + offset) return { allowed: false, reason: "not_before", retryAt: notBefore + offset };
  if (!inWindow(now, activation.window)) return { allowed: false, reason: "outside_window", retryAt: nextAllowed(now, activation, offset, expiresAt) };
  if (activation.window && now - windowEntry(now, activation.window) < offset) {
    return { allowed: false, reason: "jitter", retryAt: nextAllowed(now, activation, offset, expiresAt) };
  }
  return { allowed: true, reason: "open", retryAt: null };
}

function nextAllowed(now, activation, offset, expiresAt) {
  const limit = Math.min(expiresAt, now + 8 * 24 * 60 * MINUTE);
  for (let cursor = Math.ceil(now / MINUTE) * MINUTE; cursor < limit; cursor += MINUTE) {
    if (inWindow(cursor, activation.window) && (!activation.window || cursor - windowEntry(cursor, activation.window) >= offset)
      && cursor >= Date.parse(activation.notBefore) + offset) return cursor;
  }
  return null;
}

module.exports = { activationDecision, inWindow, jitterMs, localMinuteOfDay, windowEntry };
