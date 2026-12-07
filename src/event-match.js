'use strict';

// Is this Ticketmaster page the order's event? The seat finder marks an order's section and row only
// on its own event's page: with two orders open at once, both shows may well have a Sec 112 Row F,
// and marking one order's seats on the other's map is how the wrong tickets get bought.

const { localDate, sameName } = require('./discovery');

const eventIdOf = (url) => /\/event\/([^/?#]+)/i.exec(String(url ?? ''))?.[1]?.toUpperCase() ?? null;
// Minutes into the day. Midnight counts as "time not set": marketplaces use it for a time to be announced.
const minutesOf = (hh, mm) => (Number(hh) * 60 + Number(mm)) || null;
const filled = (...values) => String(values.find((value) => value !== null && value !== undefined && value !== '') ?? '');

/** What an order says about its event, in either shape main holds one: Automatiq's record, or the window's event with the record inside. */
function orderEvent(payload) {
  const order = payload?.order ?? payload ?? {};
  const occursAt = filled(order.occurs_at, payload?.occursAt);
  const time = /T(\d{2}):(\d{2})/.exec(occursAt);
  return {
    id: eventIdOf(filled(payload?.event_url, order.event_url)),
    name: filled(order.event_name, payload?.eventName),
    date: localDate(occursAt),
    minutes: time ? minutesOf(time[1], time[2]) : null,
    venue: filled(order.venue_name, order.venue, payload?.venueName),
    city: filled(order.city, payload?.city),
  };
}

// Runs in the page's hidden world once its HTML is in: Ticketmaster describes the event in the page's
// own data (schema.org JSON-LD), with the venue's local start time. Only the event whose link carries
// this page's event id counts, so data left over from another event is never taken for this one.
const PAGE_EVENT_SCRIPT = `(async () => {
  if (document.readyState === 'loading') await new Promise((done) => document.addEventListener('DOMContentLoaded', done, { once: true }));
  const idOf = (url) => ((/\\/event\\/([^/?#]+)/i.exec(String(url || '')) || [])[1] || '').toUpperCase();
  const here = idOf(location.pathname);
  const events = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch (_) { continue; }
    for (const item of [].concat(data && data['@graph'] ? data['@graph'] : data)) {
      if (item && /Event$/.test(String(item['@type'])) && item.startDate) events.push(item);
    }
  }
  const event = events.find((item) => here && idOf(item.url) === here) || (events.length === 1 && !(here && idOf(events[0].url)) ? events[0] : null);
  const place = event ? [].concat(event.location || [])[0] : null;
  return {
    path: location.pathname, host: location.hostname, title: document.title,
    name: event ? String(event.name || '') : '', start: event ? String(event.startDate) : '',
    venue: place ? String(place.name || '') : '', city: place && place.address ? String(place.address.addressLocality || '') : '',
  };
})()`;

/** The page's event from what PAGE_EVENT_SCRIPT read: Ticketmaster's own event data, else what the address and title say. Null when nothing was read. */
function pageEvent(raw) {
  if (!raw) return null;
  const start = String(raw.start ?? '');
  // A UTC time doesn't say which day it is at the venue.
  const iso = /Z$/i.test(start) ? null : /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?/.exec(start);
  // US and Canadian addresses end the event's name with its date: /heat-vs-cavaliers-miami-florida-12-10-2026/event/0D00…
  const slug = /ticketmaster\.(com|ca)$/i.test(String(raw.host ?? '')) ? /-(\d{2})-(\d{2})-(\d{4})\/event\//.exec(String(raw.path ?? '')) : null;
  // "Miami Heat vs. Cleveland Cavaliers Tickets Thu, Dec 10, 2026 Miami, FL | Ticketmaster"
  const title = /^(.+?) Tickets (?:.*\d{4} (.+?), [A-Z]{2}\b)?/.exec(String(raw.title ?? ''));
  return {
    id: eventIdOf(raw.path),
    name: filled(raw.name, title?.[1]),
    date: iso?.[1] ?? (slug ? `${slug[3]}-${slug[1]}-${slug[2]}` : null),
    minutes: iso?.[2] ? minutesOf(iso[2], iso[3]) : null,
    venue: filled(raw.venue),
    city: filled(raw.city, title?.[2]),
  };
}

const NAME_FILLER = new Set(['the', 'a', 'an', 'at', 'vs', 'v', 'versus', 'and', 'of', 'in', 'on', 'with', 'tickets', 'ticket']);
const nameWords = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word && !NAME_FILLER.has(word));
/** True when every word of the shorter name is in the longer: "Heat vs Cavaliers" and "Miami Heat vs. Cleveland Cavaliers", not "Knicks" and "Rangers". */
function namesAgree(a, b) {
  const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length);
  return short.length > 0 && short.every((word) => long.includes(word));
}
/** False only when both names are known and share no word at all. */
function namesShareAWord(a, b) {
  const [first, second] = [nameWords(a), nameWords(b)];
  return !first.length || !second.length || first.some((word) => second.includes(word));
}
// Sold beside a game at the same place and time, on a page of its own with no seats of the game.
const EXTRA = /\b(parking|shuttle|tailgate|lounge|hospitality)\b/i;

/**
 * 'yes' only when the page is proven to be the order's event, 'no' when a fact rules it out, else
 * 'unknown'. The same event id settles it. Without it (a presale or resale listing of the same show
 * has another id) the date, the hour and the place must all agree and the names must not be plainly
 * two different shows; with the hour or the venue missing on either side, the names must agree in
 * full. Anything short of 'yes' leaves the map unmarked.
 */
function sameEvent(order, page) {
  if (!page) return 'unknown';
  if (order.id && order.id === page.id) return 'yes';
  if (!order.date || !page.date) return 'unknown';
  if (order.date !== page.date) return 'no';
  const timed = order.minutes !== null && page.minutes !== null;
  if (timed && Math.abs(order.minutes - page.minutes) > 60) return 'no'; // the matinee and the evening show
  const venued = Boolean(order.venue && page.venue);
  if (venued && !sameName(order.venue, page.venue)) return 'no';
  if (!venued) {
    if (!order.city || !page.city) return 'unknown';
    if (!sameName(order.city, page.city)) return 'no';
  }
  if (EXTRA.test(order.name) !== EXTRA.test(page.name)) return 'no';
  // One place, one hour: one show. But a venue's name can be the whole complex ("MGM Grand" is in both
  // of its halls' names), so two names with not a word in common are not taken for the same show.
  if (timed && venued) return namesShareAWord(order.name, page.name) ? 'yes' : 'unknown';
  return namesAgree(order.name, page.name) ? 'yes' : 'unknown';
}

/**
 * The order to mark on this page: the first of `orders` (given in the order they are preferred) whose
 * event the page is, or null. A seat-test order (`anyEvent`) goes on whatever page it is tried on.
 */
const orderForPage = (orders, page) => orders.find((order) => order.anyEvent || sameEvent(orderEvent(order), page) === 'yes') ?? null;

module.exports = { eventIdOf, orderEvent, pageEvent, sameEvent, namesAgree, orderForPage, PAGE_EVENT_SCRIPT };
