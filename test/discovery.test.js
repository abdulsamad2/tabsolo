'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findEventURL, checkKey, discoveryURL } = require('../src/discovery');

// Cut down from a real Discovery answer (December 2026): a keyword "Lakers" matches other teams too.
const tmEvent = (id, name, localDate, venue, city, url) => ({
  id, name, url, dates: { start: { localDate, localTime: '19:00:00' } }, _embedded: { venues: [{ name: venue, city: { name: city } }] },
});
const EVENTS = [
  tmEvent('G5eYZ_8Sd0Ozp', 'Los Angeles Lakers vs. Utah Jazz', '2026-12-10', 'Crypto.com Arena', 'Los Angeles', 'https://www.ticketmaster.com/los-angeles-lakers-vs-utah-jazz-los-angeles-california-12-10-2026/event/2C00650CC3920E16'),
  tmEvent('Z7r9jZ1AAvx8I', 'Lake Superior State Lakers Hockey', '2026-12-10', 'Taffy Abel Arena', 'Sault Sainte Marie', 'https://www.ticketmaster.com/event/Z7r9jZ1AAvx8I'),
  tmEvent('G5vYZ_KNOgiWu', 'Santa Cruz Warriors vs. Coachella Valley Lakers', '2026-12-11', 'Kaiser Permanente Arena', 'Santa Cruz', 'https://www.ticketmaster.com/event/1C006538E0D6CF4D'),
];
const answer = (events, extra = {}) => async (url) => ({ ok: true, status: 200, json: async () => ({ _embedded: { events }, ...extra }), url });

test('asks Discovery for the name over a window around the show date', async () => {
  let seen;
  const fetch = async (url, options) => { seen = { url: new URL(url), options }; return { ok: true, status: 200, json: async () => ({}) }; };
  await findEventURL(fetch, 'KEY', { eventName: 'Lakers', occursAt: '2026-12-10T19:00:00' });
  assert.equal(seen.url.origin + seen.url.pathname, 'https://app.ticketmaster.com/discovery/v2/events.json');
  assert.deepEqual(Object.fromEntries(seen.url.searchParams), {
    apikey: 'KEY', keyword: 'Lakers', size: '50', sort: 'date,asc', startDateTime: '2026-12-09T00:00:00Z', endDateTime: '2026-12-12T00:00:00Z',
  });
  assert.ok(seen.options.signal instanceof AbortSignal);
  assert.equal(await findEventURL(fetch, '', { eventName: 'Lakers', occursAt: '2026-12-10' }), null, 'no key, no call');
  assert.equal(await findEventURL(fetch, 'KEY', { eventName: 'Lakers' }), null, 'no date, no call');
});

test('picks the show on the order date at the order venue, and gives up when that is not one event', async () => {
  const order = { eventName: 'Lakers', occursAt: '2026-12-10T19:00:00', venueName: 'Crypto.com Arena, Los Angeles', city: 'Los Angeles' };
  const hit = await findEventURL(answer(EVENTS), 'KEY', order);
  assert.equal(hit.url, 'https://www.ticketmaster.com/los-angeles-lakers-vs-utah-jazz-los-angeles-california-12-10-2026/event/2C00650CC3920E16');
  assert.equal(hit.name, 'Los Angeles Lakers vs. Utah Jazz');
  assert.equal(hit.localTime, '19:00:00');
  assert.equal(await findEventURL(answer(EVENTS), 'KEY', { ...order, venueName: 'Madison Square Garden', city: 'New York' }), null, 'no show at the order venue');
  assert.equal((await findEventURL(answer(EVENTS), 'KEY', { ...order, venueName: 'Taffy Abel Arena', city: '' })).name, 'Lake Superior State Lakers Hockey', 'the venue tells the two Lakers apart');
  assert.equal(await findEventURL(answer(EVENTS), 'KEY', { ...order, occursAt: '2026-12-12T19:00:00' }), null, 'no show that day');
  assert.equal(await findEventURL(answer(EVENTS), 'KEY', { eventName: 'Lakers', occursAt: '2026-12-10' }), null, 'two shows that day and no venue to tell them apart');
  // Two shows at one venue on one day (matinee and evening): the rep picks.
  const twice = [EVENTS[0], { ...EVENTS[0], id: 'other', dates: { start: { localDate: '2026-12-10', localTime: '13:00:00' } } }];
  assert.equal(await findEventURL(answer(twice), 'KEY', order), null);
});

test('Live Nation pages are opened on Ticketmaster, where the seat finder works', async () => {
  const ln = tmEvent('vvG1', 'Bad Bunny', '2026-12-26', 'Kia Forum', 'Inglewood', 'https://concerts.livenation.com/bad-bunny-inglewood-california-12-26-2026/event/0A00');
  const hit = await findEventURL(answer([ln]), 'KEY', { eventName: 'Bad Bunny', occursAt: '2026-12-26T21:00:00', venueName: 'Kia Forum' });
  assert.equal(hit.url, 'https://www.ticketmaster.com/event/vvG1');
});

test('API faults are errors, and the key check reports them in plain words', async () => {
  const fault = { fault: { faultstring: 'Failed to resolve API Key variable request.queryparam.apikey' } };
  await assert.rejects(findEventURL(async () => ({ ok: false, status: 401, json: async () => fault }), 'bad', { eventName: 'x', occursAt: '2026-01-01' }), /API Key/);
  assert.deepEqual(await checkKey(async () => ({ ok: false, status: 401, json: async () => fault, headers: new Headers() }), 'bad'), { error: 'Ticketmaster rejected this key.' });
  assert.deepEqual(await checkKey(async () => ({ ok: true, status: 200, json: async () => ({}), headers: new Headers({ 'rate-limit-available': '4990' }) }), 'good'), { ok: true, remaining: 4990 });
  assert.equal((await checkKey(async () => { throw new Error('ENOTFOUND'); }, 'k')).error, 'Could not reach Ticketmaster: ENOTFOUND');
  assert.equal(discoveryURL('k', 'Taylor Swift', '2026-12-31').includes('endDateTime=2027-01-02T00%3A00%3A00Z'), true, 'window crosses the year end');
});
