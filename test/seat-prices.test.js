'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { newPrices, expandPlaces, addFacets, addStandard, priceBands, buildSeatPriceScript } = require('../src/seat-prices');

// The shapes below are cut down from a real Ticketmaster facets response (December 2026).
test('seat ids are expanded from their shared-prefix form', () => {
  assert.deepStrictEqual(expandPlaces('GEYDUQJ2GEY[A,Q]'), ['GEYDUQJ2GEYA', 'GEYDUQJ2GEYQ']);
  assert.deepStrictEqual(expandPlaces('X[A[1,2],B,C[3]]'), ['XA1', 'XA2', 'XB', 'XC3']);
  assert.deepStrictEqual(expandPlaces('GEYDUQJ2GM'), ['GEYDUQJ2GM']);
});

test('each seat gets its offer price and each section its cheapest', () => {
  const body = {
    facets: [
      { available: true, offers: ['o1'], shapes: ['s_31'], places: ['AB[C,D]'] },
      { available: true, offers: ['o2'], shapes: ['s_31'], places: ['XY'] },
      { available: false, offers: ['o1'], shapes: ['s_9'], places: ['ZZ'] },
    ],
    _embedded: { offer: [{ offerId: 'o1', listPrice: 91, totalPrice: 108.29 }, { offerId: 'o2', listPrice: 50 }] },
  };
  const prices = addFacets(newPrices(), body);
  assert.deepStrictEqual([...prices.seats], [['ABC', 108.29], ['ABD', 108.29], ['XY', 50]]);
  assert.deepStrictEqual([...prices.sections], [['s_31', 50]]);
  assert.match(buildSeatPriceScript(prices), /"ABC":108.29/);
  assert.strictEqual(buildSeatPriceScript(newPrices()), null);
  addStandard(prices, { seats: { STD: 49 }, sections: { 126: 49 } });
  assert.strictEqual(prices.seats.get('STD'), 49);
  assert.match(buildSeatPriceScript(prices), /"sectionNames":\{"126":49\}/);
});

test('each different price gets its own colour, cheapest green and dearest red', () => {
  assert.deepStrictEqual(priceBands([20, 10, 20]).map((b) => [b.from, b.to, b.color]), [[10, 10, '#1a9850'], [20, 20, '#d73027']]);
  assert.deepStrictEqual(priceBands([7]).map((b) => b.color), ['#1a9850']);
  const bands = priceBands(Array.from({ length: 200 }, (_, i) => 20 + i * 1.5));
  assert.strictEqual(bands.length, 200);
  assert.strictEqual(new Set(bands.map((b) => b.color)).size, 200);
  assert.deepStrictEqual([bands[0].color, bands[199].color], ['#1a9850', '#d73027']);
});
