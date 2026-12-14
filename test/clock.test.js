'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { windowsZoneFor, majorityZone, clockSkewFrom, tzOffsetMinutes } = require('../src/clock');

test('US, Canadian and common zones map to their Windows timezone ids', () => {
  assert.equal(windowsZoneFor('America/New_York'), 'Eastern Standard Time');
  assert.equal(windowsZoneFor('America/Chicago'), 'Central Standard Time');
  assert.equal(windowsZoneFor('America/Denver'), 'Mountain Standard Time');
  assert.equal(windowsZoneFor('America/Phoenix'), 'US Mountain Standard Time');
  assert.equal(windowsZoneFor('America/Los_Angeles'), 'Pacific Standard Time');
  assert.equal(windowsZoneFor('America/Indiana/Indianapolis'), 'US Eastern Standard Time');
  assert.equal(windowsZoneFor('America/Toronto'), 'Eastern Standard Time');
  assert.equal(windowsZoneFor('Pacific/Honolulu'), 'Hawaiian Standard Time');
  assert.equal(windowsZoneFor('Europe/London'), 'GMT Standard Time');
  assert.equal(windowsZoneFor('Asia/Seoul'), 'Korea Standard Time');
  assert.equal(windowsZoneFor('Mars/Olympus'), null);
});

test('the clock follows where most proxies are; the first seen wins a tie', () => {
  assert.equal(majorityZone(['America/Chicago', 'America/New_York', 'America/Chicago', null]), 'America/Chicago');
  assert.equal(majorityZone(['America/Denver', 'America/Chicago']), 'America/Denver');
  assert.equal(majorityZone([null, null]), null);
  assert.equal(majorityZone([]), null);
});

test('clock skew ignores header jitter but reports a genuinely wrong computer clock', () => {
  const now = 1_700_000_000_000;
  assert.equal(clockSkewFrom(now + 2_000, now), 0, 'a 2s difference is rounding + latency, not skew');
  assert.equal(clockSkewFrom(now + 5 * 60_000, now), 5 * 60_000, 'a 5-minute-fast clock is reported');
  assert.equal(clockSkewFrom(now - 3 * 3_600_000, now), -3 * 3_600_000, 'a 3-hour-slow clock is reported');
  assert.equal(clockSkewFrom(null, now), 0, 'no server time, no skew');
});

test('a wrong clock read again is the same error, not a new one', () => {
  const now = 1_800_000_000_000;
  const current = 120_000;
  assert.equal(clockSkewFrom(now + 119_240, now, current), current, 'rounding and latency: the error in use stays');
  assert.equal(clockSkewFrom(now + 126_000, now, current), current, 'a slow trip through the proxy is not a new error');
  assert.equal(clockSkewFrom(null, now, current), current, 'a reply with no Date header changes nothing');
  assert.equal(clockSkewFrom(now + 900, now, current), 0, 'the clock was put right: no error');
  assert.equal(clockSkewFrom(now + 3_600_000, now, current), 3_600_000, 'the clock really moved: the new error');
});

test('tzOffsetMinutes gives DST-aware minutes behind UTC (what a sign-in page must report)', () => {
  assert.equal(tzOffsetMinutes('America/New_York', new Date('2026-01-15T12:00:00Z')), 300, 'EST = UTC-5');
  assert.equal(tzOffsetMinutes('America/New_York', new Date('2026-07-15T12:00:00Z')), 240, 'EDT = UTC-4');
  assert.equal(tzOffsetMinutes('America/Chicago', new Date('2026-01-15T12:00:00Z')), 360, 'CST = UTC-6');
  assert.equal(tzOffsetMinutes('Asia/Kolkata', new Date('2026-01-15T12:00:00Z')), -330, 'IST = UTC+5:30');
  assert.equal(tzOffsetMinutes('Asia/Seoul', new Date('2026-01-15T12:00:00Z')), -540, 'KST = UTC+9');
  assert.equal(tzOffsetMinutes('UTC', new Date('2026-01-15T12:00:00Z')), 0);
  assert.equal(tzOffsetMinutes('Mars/Olympus', new Date()), 0, 'unknown zone → 0');
});
