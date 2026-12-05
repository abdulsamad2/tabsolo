'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrderStatusStore } = require('../src/orderStatus');

test('an order is timed from first opened to handled', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'order-status-')), 'status.json');
  const store = createOrderStatusStore(file);
  store.touch('a');
  assert.equal(store.times('a').doneAt, null);
  assert.equal(store.buyTimes().count, 0, 'still working: not counted');
  store.set('a', 'handled');
  const { startedAt, doneAt } = store.times('a');
  assert.ok(startedAt && doneAt >= startedAt);
  store.set('b', 'handled'); // marked done without ever being opened: no time to count
  assert.deepEqual(store.buyTimes(), { count: 1, average: doneAt - startedAt });
  // The times survive a restart; reopening clears them.
  const again = createOrderStatusStore(file);
  assert.deepEqual(again.times('a'), { startedAt, doneAt });
  again.set('a', 'new');
  assert.deepEqual(again.times('a'), { startedAt: null, doneAt: null });
});
