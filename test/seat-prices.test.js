'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { newPrices, expandPlaces, listingIdOf, resaleKinds, addFacets, addStandard, priceBands, buildSeatPriceScript } = require('../src/seat-prices');

// The shapes below are cut down from a real Ticketmaster facets response (December 2026).
test('seat ids are expanded from their shared-prefix form', () => {
  assert.deepStrictEqual(expandPlaces('GEYDUQJ2GEY[A,Q]'), ['GEYDUQJ2GEYA', 'GEYDUQJ2GEYQ']);
  assert.deepStrictEqual(expandPlaces('X[A[1,2],B,C[3]]'), ['XA1', 'XA2', 'XB', 'XC3']);
  assert.deepStrictEqual(expandPlaces('GEYDUQJ2GM'), ['GEYDUQJ2GM']);
});

// A resale offer id as Ticketmaster writes it: base32 of "3|<listing>|<hash>".
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function resaleOffer(listing) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of Buffer.from(`3|${listing}|1a1820bc45`)) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

test('a resale offer id gives its listing number; a standard one does not', () => {
  assert.strictEqual(listingIdOf(resaleOffer(1300205350)), 1300205350);
  assert.strictEqual(listingIdOf('GJ6DC7BUHA'), null);
});

test('fan or broker, by the rules our scraper tags listings with', () => {
  const kinds = (offers) => Object.fromEntries(resaleKinds(new Map(Object.entries(offers))));
  // Both ways of writing a price on one event: a price written as a bare integer is a broker's.
  assert.deepStrictEqual(kinds({ a: { int: true }, b: { int: false }, c: { int: undefined } }), { a: 'broker', b: 'fan', c: 'fan' });
  // Every price an integer: the price says nothing, so nobody is called a broker.
  assert.deepStrictEqual(kinds({ a: { int: true }, b: { int: true } }), { a: 'fan', b: 'fan' });
  // No integers: three listings numbered close together are one broker's upload. Everything else is a fan's.
  const [x, y, z, lone] = [500, 520, 560, 50000000].map((n) => resaleOffer(1200000000 + n));
  assert.deepStrictEqual(
    kinds({ [x]: { int: false }, [y]: { int: false }, [z]: { int: false }, [lone]: { int: false }, unnumbered: { int: false } }),
    { [x]: 'broker', [y]: 'broker', [z]: 'broker', [lone]: 'fan', unnumbered: 'fan' },
  );
});

test('standard seats get a price to colour; resale seats keep the page colour and say fan or broker', () => {
  // Raw, in Ticketmaster's own spacing: how a price is written survives only here.
  const raw = `{ "facets" : [
    { "available" : true, "inventoryTypes" : [ "resale" ], "offers" : [ "r1" ], "shapes" : [ "s_31" ], "places" : [ "AB[C,D]" ] },
    { "available" : true, "inventoryTypes" : [ "resale" ], "offers" : [ "r2" ], "places" : [ "XY" ] },
    { "available" : true, "inventoryTypes" : [ "primary" ], "offers" : [ "p1" ], "places" : [ "PRI" ] },
    { "available" : false, "inventoryTypes" : [ "primary" ], "offers" : [ "p1" ], "places" : [ "GONE" ] } ],
    "_embedded" : { "offer" : [
      { "offerId" : "r1", "inventoryType" : "resale", "listPrice" : 166, "totalPrice" : 190.5 },
      { "offerId" : "r2", "inventoryType" : "resale", "listPrice" : 222.00 },
      { "offerId" : "p1", "inventoryType" : "primary", "listPrice" : 80 } ] } }`;
  const prices = addStandard(newPrices(), { seats: { STD: 49, ABC: 60 }, sections: { 126: 49 } });
  assert.strictEqual(buildSeatPriceScript(newPrices()), null);
  addFacets(prices, JSON.parse(raw), raw);
  assert.deepStrictEqual([...prices.seats], [['STD', 49], ['PRI', 80]], 'a resale seat loses any standard price; an unavailable seat gets none');
  addStandard(prices, { seats: { ABD: 70 } });
  assert.strictEqual(prices.seats.has('ABD'), false, 'a resale seat is not priced later either');
  const script = buildSeatPriceScript(prices);
  assert.match(script, /"seats":\{"STD":49,"PRI":80\}/);
  assert.match(script, /"resale":\{"ABC":\["broker",190.5\],"ABD":\["broker",190.5\],"XY":\["fan",222\]\}/);
  assert.match(script, /Resale seats: 1 fan · 2 broker"/);
  // A later response that lists an offer without its price does not forget how the price was written.
  addFacets(prices, { facets: [{ available: true, inventoryTypes: ['resale'], offers: ['r1'], places: ['ABC'] }] });
  assert.match(buildSeatPriceScript(prices), /"ABC":\["broker",null\][\s\S]*Resale seats: 1 fan · 2 broker"/);
});

test('each different price gets its own colour, cheapest green and dearest red', () => {
  assert.deepStrictEqual(priceBands([20, 10, 20]).map((b) => [b.from, b.to, b.color]), [[10, 10, '#0b6b34'], [20, 20, '#c01c1c']]);
  assert.deepStrictEqual(priceBands([7]).map((b) => b.color), ['#0b6b34']);
  const bands = priceBands(Array.from({ length: 200 }, (_, i) => 20 + i * 1.5));
  assert.strictEqual(bands.length, 200);
  assert.strictEqual(new Set(bands.map((b) => b.color)).size, 200);
  assert.deepStrictEqual([bands[0].color, bands[199].color], ['#0b6b34', '#c01c1c']);
});
