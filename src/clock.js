'use strict';

// Windows timezone ids, used only to put back a computer timezone an older TabSolo build changed.
// Page clocks follow each proxy inside the browser now (see main.js "Clock") and do not use this.

// IANA timezone → Windows timezone id (from CLDR's windowsZones), for `tzutil /s`.
const WINDOWS_ZONES = {
  'Eastern Standard Time': ['America/New_York', 'America/Detroit', 'America/Toronto', 'America/Kentucky/Louisville',
    'America/Kentucky/Monticello', 'America/Nassau', 'America/Montreal'],
  'US Eastern Standard Time': ['America/Indiana/Indianapolis', 'America/Indianapolis', 'America/Indiana/Marengo',
    'America/Indiana/Vevay'],
  'Central Standard Time': ['America/Chicago', 'America/Winnipeg', 'America/Menominee', 'America/Indiana/Knox',
    'America/Indiana/Tell_City', 'America/North_Dakota/Center', 'America/North_Dakota/New_Salem',
    'America/North_Dakota/Beulah', 'America/Rankin_Inlet'],
  'Canada Central Standard Time': ['America/Regina', 'America/Swift_Current'],
  'Mountain Standard Time': ['America/Denver', 'America/Edmonton', 'America/Boise', 'America/Cambridge_Bay', 'America/Inuvik'],
  'US Mountain Standard Time': ['America/Phoenix', 'America/Creston'],
  'Pacific Standard Time': ['America/Los_Angeles', 'America/Vancouver'],
  'Alaskan Standard Time': ['America/Anchorage', 'America/Juneau', 'America/Nome', 'America/Sitka', 'America/Yakutat'],
  'Aleutian Standard Time': ['America/Adak'],
  'Hawaiian Standard Time': ['Pacific/Honolulu'],
  'Atlantic Standard Time': ['America/Halifax', 'America/Moncton', 'America/Glace_Bay', 'America/Goose_Bay', 'Atlantic/Bermuda'],
  'Newfoundland Standard Time': ['America/St_Johns'],
  'SA Western Standard Time': ['America/Puerto_Rico', 'America/Santo_Domingo'],
  'Central Standard Time (Mexico)': ['America/Mexico_City', 'America/Monterrey', 'America/Merida'],
  'SA Pacific Standard Time': ['America/Bogota', 'America/Lima'],
  'E. South America Standard Time': ['America/Sao_Paulo'],
  'GMT Standard Time': ['Europe/London', 'Europe/Dublin', 'Europe/Lisbon'],
  'W. Europe Standard Time': ['Europe/Berlin', 'Europe/Amsterdam', 'Europe/Rome', 'Europe/Stockholm', 'Europe/Vienna',
    'Europe/Zurich', 'Europe/Oslo'],
  'Romance Standard Time': ['Europe/Paris', 'Europe/Brussels', 'Europe/Madrid', 'Europe/Copenhagen'],
  'Central European Standard Time': ['Europe/Warsaw', 'Europe/Zagreb'],
  'Central Europe Standard Time': ['Europe/Prague', 'Europe/Budapest', 'Europe/Belgrade'],
  'GTB Standard Time': ['Europe/Athens', 'Europe/Bucharest'],
  'FLE Standard Time': ['Europe/Helsinki', 'Europe/Kiev', 'Europe/Kyiv', 'Europe/Riga', 'Europe/Vilnius', 'Europe/Tallinn'],
  'AUS Eastern Standard Time': ['Australia/Sydney', 'Australia/Melbourne'],
  'E. Australia Standard Time': ['Australia/Brisbane'],
  'Cen. Australia Standard Time': ['Australia/Adelaide'],
  'W. Australia Standard Time': ['Australia/Perth'],
  'New Zealand Standard Time': ['Pacific/Auckland'],
  'Korea Standard Time': ['Asia/Seoul'],
  'Tokyo Standard Time': ['Asia/Tokyo'],
  'India Standard Time': ['Asia/Kolkata', 'Asia/Calcutta'],
  'Singapore Standard Time': ['Asia/Singapore', 'Asia/Kuala_Lumpur'],
  'Arabian Standard Time': ['Asia/Dubai'],
  'Pakistan Standard Time': ['Asia/Karachi'],
  'China Standard Time': ['Asia/Shanghai', 'Asia/Hong_Kong'],
};
const WINDOWS_BY_IANA = Object.fromEntries(Object.entries(WINDOWS_ZONES).flatMap(([win, zones]) => zones.map((z) => [z, win])));

/** The Windows timezone id for an IANA zone, or null when it isn't known. */
function windowsZoneFor(zone) {
  return WINDOWS_BY_IANA[zone] ?? null;
}

/** The zone most of the looked-up proxies are in (first seen wins a tie); null when none is known. */
function majorityZone(zones) {
  const counts = new Map();
  for (const zone of zones) if (zone) counts.set(zone, (counts.get(zone) ?? 0) + 1);
  let best = null;
  for (const [zone, count] of counts) if (!best || count > counts.get(best)) best = zone;
  return best;
}

// Browser-side clock fix (see main.js "Clock"). The timezone override only relabels the current instant,
// so when this computer's own clock is wrong the page still shows the wrong time next to a right zone.
// This measures the computer's error against a trusted server time and shifts Date inside the page to
// match, without ever changing the computer's clock.

const CLOCK_SKEW_MIN_MS = 30 * 1000; // below this it's Date-header rounding + latency, not a wrong clock.

/**
 * This computer's clock error (ms) vs a trusted server time, or 0 when it's within normal jitter.
 * `current` is the error already in use. Two readings of one wrong clock are never equal (the header is
 * rounded to a second and the trip through the proxy varies), so a reading within jitter of `current`
 * returns `current` itself: taking each as a new error re-applied the shift to every open page on every
 * lookup. A reply with no Date header says nothing about the clock.
 */
function clockSkewFrom(serverDateMs, nowMs, current = 0) {
  if (!serverDateMs) return current;
  const skew = serverDateMs - nowMs;
  if (Math.abs(skew - current) < CLOCK_SKEW_MIN_MS) return current;
  return Math.abs(skew) >= CLOCK_SKEW_MIN_MS ? skew : 0;
}

/**
 * A main-world script that advances Date by `skewMs` so the page reads the real time; '' when there's
 * nothing to fix. instanceof, Date's statics and Date.parse/UTC (absolute, no shift) stay intact; only
 * "now" moves. A document is shifted once: sent again with a new error it would shift the already
 * shifted clock, so a page whose Date.now is no longer the built-in one is left as it is.
 */
function clockShiftSource(skewMs) {
  if (!skewMs) return '';
  return `(()=>{if(Date.now.name!=='now')return;const s=${Math.trunc(skewMs)},N=Date.now.bind(Date);try{Date.now=()=>N()+s;`
    + `globalThis.Date=new Proxy(Date,{construct:(T,a)=>a.length?new T(...a):new T(N()+s)});}catch(e){}})()`;
}

/**
 * Minutes behind UTC for `tzId` at `date` — what Date.prototype.getTimezoneOffset returns — DST-aware;
 * 0 when the zone is unknown. The stealth preload mirrors this algorithm inline (a sandboxed preload
 * can't require this module); this copy exists so the arithmetic is unit-tested.
 */
function tzOffsetMinutes(tzId, date) {
  try {
    const name = (new Intl.DateTimeFormat('en-US', { timeZone: tzId, timeZoneName: 'longOffset' })
      .formatToParts(date).find((p) => p.type === 'timeZoneName') || {}).value || 'GMT';
    const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
    if (!m) return 0;
    const ahead = (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0));
    return -ahead || 0; // normalize -0
  } catch {
    return 0;
  }
}

module.exports = { windowsZoneFor, majorityZone, clockSkewFrom, clockShiftSource, tzOffsetMinutes, CLOCK_SKEW_MIN_MS };
