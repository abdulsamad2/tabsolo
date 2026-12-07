'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { orderEvent, pageEvent, sameEvent, namesAgree, orderForPage } = require('../src/event-match');

// A real Ticketmaster game page, as PAGE_EVENT_SCRIPT reads it (Heat vs. Cavaliers, read 2026-12-08).
const HEAT_PAGE = {
  path: '/miami-heat-vs-cleveland-cavaliers-miami-florida-12-10-2026/event/0D00650C8EA73B5F', host: 'www.ticketmaster.com',
  title: 'Miami Heat vs. Cleveland Cavaliers Tickets Thu, Dec 10, 2026 Miami, FL | Ticketmaster',
  name: 'Miami Heat vs. Cleveland Cavaliers', start: '2026-12-10T19:30:00', venue: 'Kaseya Center', city: 'Miami',
};
const heat = pageEvent(HEAT_PAGE);
const order = (fields) => ({ id: 1, order_id: '700', section: '112', row: 'F', event_name: 'Cleveland Cavaliers at Miami Heat', occurs_at: '2026-12-10T19:30:00', venue_name: 'Kaseya Center', city: 'Miami', ...fields });
const verdict = (fields, page = heat) => sameEvent(orderEvent(order(fields)), page);

test('the page says which event it is', () => {
  assert.deepEqual(heat, { id: '0D00650C8EA73B5F', name: 'Miami Heat vs. Cleveland Cavaliers', date: '2026-12-10', minutes: 19 * 60 + 30, venue: 'Kaseya Center', city: 'Miami' });
  // Without Ticketmaster's event data, the address and the title still give the day, the name and the city.
  assert.deepEqual(pageEvent({ ...HEAT_PAGE, name: '', start: '', venue: '', city: '' }),
    { id: '0D00650C8EA73B5F', name: 'Miami Heat vs. Cleveland Cavaliers', date: '2026-12-10', minutes: null, venue: '', city: 'Miami' });
  // A UTC time is the next day there; another country's address writes its date another way.
  assert.equal(pageEvent({ ...HEAT_PAGE, start: '2026-12-11T00:30:00Z' }).date, '2026-12-10', 'the address, not the UTC day');
  assert.equal(pageEvent({ path: '/x-10-12-2026/event/AB', host: 'www.ticketmaster.co.uk', title: 'X', start: '' }).date, null);
  assert.equal(pageEvent(null), null);
});

test('an order is read in both shapes main keeps it in', () => {
  const record = orderEvent(order({ event_url: 'https://www.ticketmaster.com/a-b/event/0d00650c8ea73b5f' }));
  assert.deepEqual(record, { id: '0D00650C8EA73B5F', name: 'Cleveland Cavaliers at Miami Heat', date: '2026-12-10', minutes: 1170, venue: 'Kaseya Center', city: 'Miami' });
  const fromWindow = orderEvent({ eventName: 'Hamilton', occursAt: '2026-12-01T00:00:00', venueName: 'Richard Rodgers Theatre', city: 'New York', event_url: 'https://www.ticketmaster.com/event/AB12' });
  assert.deepEqual(fromWindow, { id: 'AB12', name: 'Hamilton', date: '2026-12-01', minutes: null, venue: 'Richard Rodgers Theatre', city: 'New York' }, 'midnight is a time not set');
  assert.equal(orderEvent({ eventName: 'x', order: order({}) }).name, 'Cleveland Cavaliers at Miami Heat', 'the record inside wins');
});

test('the same event id settles it; otherwise the day, the hour and the place must agree', () => {
  assert.equal(verdict({ event_url: 'https://www.ticketmaster.com/event/0D00650C8EA73B5F', event_name: 'anything', occurs_at: '', venue_name: '', city: '' }), 'yes', 'same id');
  assert.equal(verdict({}), 'yes', 'no link, but the same day, hour and venue');
  assert.equal(verdict({ event_url: 'https://www.ticketmaster.com/event/Z7r9jZ1AAZIoY' }), 'yes', 'another listing of the same game');
  assert.equal(verdict({ occurs_at: '2026-12-16T19:30:00' }), 'no', 'another night');
  assert.equal(verdict({ occurs_at: '2026-12-10T13:00:00' }), 'no', 'the matinee is not the evening game');
  assert.equal(verdict({ occurs_at: '2026-12-10T19:00:00' }), 'yes', 'doors and tip-off half an hour apart');
  assert.equal(verdict({ venue_name: 'Kia Center', city: 'Miami' }), 'no', 'another venue in the same city');
  assert.equal(verdict({ venue_name: 'Kaseya Center (formerly FTX Arena)' }), 'yes', 'a longer spelling of the venue');
  // "MGM Grand" is in the name of both its arena and its theatre: the place and the hour are not enough.
  assert.equal(verdict({ event_name: 'Hamilton' }), 'unknown', 'same place and hour, but not a word of the names in common');
  assert.equal(verdict({ event_name: '' }), 'yes', 'an order without a name has nothing to contradict');
});

test('with the hour or the venue unknown, the names must agree too', () => {
  assert.equal(verdict({ occurs_at: '2026-12-10T00:00:00' }), 'yes', 'time not set: the teams are the same');
  assert.equal(verdict({ occurs_at: '2026-12-10T00:00:00', event_name: 'Heat vs Cavaliers' }), 'yes');
  assert.equal(verdict({ occurs_at: '2026-12-10T00:00:00', event_name: 'Florida Panthers vs. Boston Bruins' }), 'unknown', 'same day and arena, other teams: not proven');
  assert.equal(verdict({ venue_name: '', city: 'Miami' }), 'yes', 'no venue on the order: the city and the name');
  assert.equal(verdict({ venue_name: '', city: 'Orlando' }), 'no');
  assert.equal(verdict({ venue_name: '', city: '' }), 'unknown', 'no place to compare');
  assert.equal(verdict({ occurs_at: '' }), 'unknown', 'no date on the order');
  assert.equal(verdict({}, null), 'unknown', 'a page that could not be read');
  // The address and the title alone (no event data on the page): the day, the city and the name.
  const titleOnly = pageEvent({ ...HEAT_PAGE, name: '', start: '', venue: '', city: '' });
  assert.equal(verdict({}, titleOnly), 'yes');
  assert.equal(verdict({ event_name: 'Miami Hurricanes vs. Florida State' }, titleOnly), 'unknown');
});

test('parking and other extras sold beside a game are not the game', () => {
  const parking = pageEvent({ ...HEAT_PAGE, path: '/kaseya-center-parking-heat-vs-cavaliers-miami-florida-12-10-2026/event/0D00651961E316DD', name: 'Kaseya Center Parking: Heat vs. Cavaliers' });
  assert.equal(verdict({}, parking), 'no');
  assert.equal(verdict({ event_name: 'Kaseya Center Parking: Heat vs. Cavaliers' }, parking), 'yes', 'unless the order is for the parking');
});

test('names agree when the shorter is inside the longer', () => {
  assert.ok(namesAgree('Lakers vs Celtics', 'Los Angeles Lakers vs. Boston Celtics'));
  assert.ok(namesAgree('Hamilton (Touring)', 'Hamilton'));
  assert.ok(!namesAgree('New York Knicks vs. Boston Celtics', 'New York Rangers vs. Boston Bruins'), 'a shared city is not a shared event');
  assert.ok(!namesAgree('', 'Hamilton'));
});

test('two orders open at once: each is marked only on its own event, never by section and row alone', () => {
  // Both have Sec 112 Row F. The Magic game is the other order's event.
  const heatOrder = order({ id: 1, order_id: '701' });
  const magicOrder = order({ id: 2, order_id: '702', event_name: 'Orlando Magic vs. Cleveland Cavaliers', occurs_at: '2026-12-16T19:00:00', venue_name: 'Kia Center', city: 'Orlando' });
  const magic = pageEvent({ path: '/orlando-magic-vs-cleveland-cavaliers-orlando-florida-12-16-2026/event/2200650CCCC637D1', host: 'www.ticketmaster.com', title: 'Orlando Magic vs. Cleveland Cavaliers Tickets Wed, Dec 16, 2026 Orlando, FL | Ticketmaster', name: 'Orlando Magic vs. Cleveland Cavaliers', start: '2026-12-16T19:00:00', venue: 'Kia Center', city: 'Orlando' });
  // Whichever was opened last, and whichever the tab was opened for, the page decides.
  assert.equal(orderForPage([magicOrder, heatOrder], heat).order_id, '701');
  assert.equal(orderForPage([heatOrder, magicOrder], magic).order_id, '702');
  // A page that is neither order's event gets no marks at all.
  const other = pageEvent({ ...HEAT_PAGE, path: '/a-12-12-2026/event/FFFF', name: 'Miami Heat vs. Chicago Bulls', start: '2026-12-12T19:30:00', title: 'Miami Heat vs. Chicago Bulls Tickets Sat, Dec 12, 2026 Miami, FL | Ticketmaster' });
  assert.equal(orderForPage([magicOrder, heatOrder], other), null);
  assert.equal(orderForPage([magicOrder, heatOrder], null), null, 'nor one that could not be read');
  // Two orders for the same game: the first given (the tab's own, or the one opened in this tab) is marked.
  const upper = order({ id: 3, order_id: '703', section: '305', row: '2' });
  assert.equal(orderForPage([upper, heatOrder], heat).order_id, '703');
  assert.equal(orderForPage([heatOrder, upper], heat).order_id, '701');
  // The seat test tries its order on whatever page is in front.
  assert.equal(orderForPage([{ order_id: 'TEST-1', anyEvent: true }], other).order_id, 'TEST-1');
});
