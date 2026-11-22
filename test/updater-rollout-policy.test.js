"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { activationDecision, inWindow, jitterMs } = require("../src/updater/rolloutPolicy");

const window = { timeZone: "Europe/London", startMinute: 60, endMinute: 240 }; // 01:00-04:00 local
const activation = (extra = {}) => ({ notBefore: "2026-11-23T00:00:00Z", jitterSeconds: 0, window, ...extra });
const decide = (iso, a = activation(), expires = "2026-11-30T00:00:00Z") => activationDecision({
  now: Date.parse(iso), activation: a, hubSerial: "PI-1", attemptId: "attempt-1", expiresAt: Date.parse(expires),
});

test("window honours local time in winter and summer (BST)", () => {
  assert.equal(decide("2026-11-24T02:00:00Z").allowed, true, "winter: GMT == UTC");
  assert.equal(decide("2026-11-24T05:00:00Z").allowed, false);
  const summer = activation({ notBefore: "2027-06-01T00:00:00Z" });
  assert.equal(decide("2027-06-02T00:30:00Z", summer, "2027-06-09T00:00:00Z").allowed, true, "01:30 BST == 00:30Z");
  assert.equal(decide("2027-06-02T02:00:00Z", summer, "2027-06-09T00:00:00Z").allowed, true, "03:00 BST is inside");
  assert.equal(decide("2027-06-02T03:30:00Z", summer, "2027-06-09T00:00:00Z").allowed, false, "04:30 BST is outside");
});

test("DST transitions do not skip or repeat a safe window", () => {
  // Autumn change 2026-10-25 01:00Z: local 02:00 BST -> 01:00 GMT. The window 01:00-04:00 local is entered twice.
  assert.equal(inWindow(Date.parse("2026-10-25T00:30:00Z"), window), true);
  assert.equal(inWindow(Date.parse("2026-10-25T01:30:00Z"), window), true);
  assert.equal(inWindow(Date.parse("2026-10-25T04:30:00Z"), window), false);
  // Spring change 2027-03-28 01:00Z: local 01:00 GMT -> 02:00 BST (01:xx does not exist).
  assert.equal(inWindow(Date.parse("2027-03-28T00:59:00Z"), window), false, "00:59 GMT is before the window");
  assert.equal(inWindow(Date.parse("2027-03-28T01:00:00Z"), window), true, "02:00 BST");
  assert.equal(inWindow(Date.parse("2027-03-28T03:00:00Z"), window), false, "04:00 BST");
});

test("never before notBefore, never after expiry, retryAt points at the next opening", () => {
  const early = decide("2026-11-22T02:00:00Z");
  assert.equal(early.allowed, false);
  assert.equal(early.reason, "not_before");
  const closed = decide("2026-11-24T12:00:00Z");
  assert.equal(closed.reason, "outside_window");
  assert.equal(new Date(closed.retryAt).toISOString(), "2026-11-25T01:00:00.000Z");
  assert.equal(decide("2026-12-01T02:00:00Z").reason, "authorization_expired");
});

test("overnight windows work and jitter is stable, bounded and per Hub", () => {
  const overnight = { timeZone: "UTC", startMinute: 1380, endMinute: 120 };
  assert.equal(inWindow(Date.parse("2026-11-24T23:30:00Z"), overnight), true);
  assert.equal(inWindow(Date.parse("2026-11-24T01:30:00Z"), overnight), true);
  assert.equal(inWindow(Date.parse("2026-11-24T12:00:00Z"), overnight), false);
  const a = jitterMs("PI-1", "attempt-1", 600, window);
  assert.equal(a, jitterMs("PI-1", "attempt-1", 600, window));
  assert.ok(a >= 0 && a <= 600_000);
  assert.notEqual(a, jitterMs("PI-2", "attempt-1", 600, window));
  assert.ok(jitterMs("PI-1", "x", 6 * 3600, { timeZone: "UTC", startMinute: 0, endMinute: 60 }) <= 30 * 60_000, "jitter cannot push past a short window");
  const jittered = activation({ jitterSeconds: 600 });
  const entry = Date.parse("2026-11-24T01:00:00Z");
  const early = activationDecision({ now: entry, activation: jittered, hubSerial: "PI-1", attemptId: "attempt-1", expiresAt: Date.parse("2026-11-30T00:00:00Z") });
  assert.equal(early.allowed, a === 0);
  const late = activationDecision({ now: entry + 11 * 60_000, activation: jittered, hubSerial: "PI-1", attemptId: "attempt-1", expiresAt: Date.parse("2026-11-30T00:00:00Z") });
  assert.equal(late.allowed, true);
});

test("no window means only notBefore and expiry apply", () => {
  assert.equal(decide("2026-11-23T13:00:00Z", activation({ window: null })).allowed, true);
});
