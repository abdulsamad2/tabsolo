'use strict';

/**
 * Ticketmaster Discovery API: turns an order's event name, date and venue into the event's own page,
 * so a new order opens on the seat map instead of a search page where the rep picks the night.
 * Free key from developer.ticketmaster.com; 5,000 calls a day. Covers Ticketmaster and Live Nation
 * inventory, not AXS or SeatGeek primary (those keep the search fallback).
 */

const DISCOVERY_URL = 'https://app.ticketmaster.com/discovery/v2/events.json';

const plain = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** True when one name contains the other ("Crypto.com Arena" vs "Crypto.com Arena, Los Angeles"). */
const sameName = (a, b) => { a = plain(a); b = plain(b); return Boolean(a && b) && (a.includes(b) || b.includes(a)); };

/** The venue-local date of an event, YYYY-MM-DD; Automatiq's occurs_at is already local time. */
const localDate = (occursAt) => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(occursAt ?? '')); return m ? m[1] : null; };
const shiftDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');

function discoveryURL(apiKey, name, date) {
  const url = new URL(DISCOVERY_URL);
  url.searchParams.set('apikey', apiKey);
  url.searchParams.set('keyword', name.slice(0, 200));
  url.searchParams.set('size', '50');
  url.searchParams.set('sort', 'date,asc');
  // A day each way: the API filters on UTC and a late show lands on the next UTC day.
  url.searchParams.set('startDateTime', shiftDays(date, -1));
  url.searchParams.set('endDateTime', shiftDays(date, 2));
  return url.toString();
}

/** The page to open for a Discovery event; Live Nation's own pages redirect to Ticketmaster's, where the seat finder runs. */
function pageURL(event) {
  const url = String(event.url ?? '');
  return /livenation\./i.test(url) && event.id ? `https://www.ticketmaster.com/event/${event.id}` : url;
}

/**
 * The one event matching the order: same local date, and the order's venue (or city) when it has
 * one. Several shows at that venue on that day, or no match, resolve null so the search page stays.
 * Resolves { url, name, venue, localDate, localTime } or null; rejects on network or API failure.
 */
async function findEventURL(fetchImpl, apiKey, event = {}, timeout = 5000) {
  const name = String(event.eventName ?? '').trim();
  const date = localDate(event.occursAt);
  if (!apiKey || !name || !date) return null;
  const response = await fetchImpl(discoveryURL(apiKey, name, date), { signal: AbortSignal.timeout(timeout) });
  const body = await response.json();
  if (!response.ok || body.fault || body.errors) throw new Error(body.fault?.faultstring || body.errors?.[0]?.detail || `Discovery API answered ${response.status}`);
  let found = (body._embedded?.events ?? []).filter((e) => e.dates?.start?.localDate === date && pageURL(e));
  if (event.venueName || event.city) {
    found = found.filter((e) => {
      const venue = e._embedded?.venues?.[0];
      return (event.venueName && sameName(venue?.name, event.venueName)) || (event.city && sameName(venue?.city?.name, event.city));
    });
  }
  if (found.length !== 1) return null;
  const [hit] = found;
  return { url: pageURL(hit), name: hit.name, venue: hit._embedded?.venues?.[0]?.name ?? '', localDate: date, localTime: hit.dates?.start?.localTime ?? '' };
}

/** { ok: true } when the key is accepted, else { error }. */
async function checkKey(fetchImpl, apiKey, timeout = 5000) {
  if (!apiKey) return { error: 'Paste a Discovery API key first.' };
  try {
    const url = new URL(DISCOVERY_URL);
    url.searchParams.set('apikey', apiKey);
    url.searchParams.set('size', '1');
    const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(timeout) });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 || body.fault) return { error: 'Ticketmaster rejected this key.' };
    if (!response.ok) return { error: `Ticketmaster answered ${response.status}.` };
    return { ok: true, remaining: Number(response.headers?.get?.('rate-limit-available')) || null };
  } catch (error) {
    return { error: error?.name === 'TimeoutError' ? 'Ticketmaster did not answer in time.' : `Could not reach Ticketmaster: ${error.message}` };
  }
}

module.exports = { findEventURL, checkKey, discoveryURL, localDate, sameName };
