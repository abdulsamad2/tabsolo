'use strict';

// Loads the real stealth preload with a stubbed electron, takes the script it injects and runs that
// script in a fresh realm standing in for a page.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const vm = require('node:vm');

const FILE = require.resolve('../src/stealth-preload.js');
// A zone no test machine is in (UTC+14, no DST), so a pass can't come from the machine's own clock.
const ZONE = 'Pacific/Kiritimati';
const NOON_UTC = 'new Date(Date.UTC(2026, 11, 11, 12, 0, 0))';

function injected({ nativeAPIs, zone = '', skew = 0 }) {
  let script = null;
  const electron = {
    webFrame: { executeJavaScript: (source) => { script = source; return Promise.resolve(); } },
    ipcRenderer: {
      sendSync: (channel) => ({ 'browser:native-page-apis': nativeAPIs, 'browser:signin-identity': { zone, skew } })[channel],
      on() {}, send() {},
    },
  };
  const load = Module._load;
  Module._load = (request, ...rest) => (request === 'electron' ? electron : load(request, ...rest));
  const had = { window: global.window, document: global.document, isMainFrame: process.isMainFrame };
  Object.assign(global, { window: { addEventListener() {} }, document: { addEventListener() {} } });
  process.isMainFrame = false;
  delete require.cache[FILE];
  try { require(FILE); } finally {
    Module._load = load;
    global.window = had.window; global.document = had.document; process.isMainFrame = had.isMainFrame;
  }
  return script;
}

function page(script) {
  const context = vm.createContext({});
  vm.runInContext('var window = globalThis;', context);
  if (script) vm.runInContext(script, context);
  return (expression) => vm.runInContext(expression, context);
}

for (const nativeAPIs of [false, true]) {
  test(`a sign-in page is on its proxy's clock with Native page APIs ${nativeAPIs ? 'on' : 'off'}`, () => {
    const read = page(injected({ nativeAPIs, zone: ZONE }));
    assert.equal(read('Intl.DateTimeFormat().resolvedOptions().timeZone'), ZONE);
    assert.equal(read(`${NOON_UTC}.getTimezoneOffset()`), -840);
    assert.match(read(`${NOON_UTC}.toString()`), /^Sat Dec 12 2026 02:00:00 GMT\+1400 \(/);
    assert.match(read(`${NOON_UTC}.toLocaleString('en-US')`), /^12\/12\/2026, 2:00:00 AM$/);
    assert.match(read('Function.prototype.toString.call(Date.prototype.getTimezoneOffset)'), /\[native code\]/);
    // Native page APIs still means what it says: no window.chrome, canvas or audio changes.
    assert.equal(read('typeof window.chrome'), nativeAPIs ? 'undefined' : 'object');
  });
}

test('every other page keeps its own clock, and with Native page APIs on gets no script at all', () => {
  assert.equal(injected({ nativeAPIs: true }), null);
  const read = page(injected({ nativeAPIs: false }));
  assert.equal(read('Intl.DateTimeFormat().resolvedOptions().timeZone'), new Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("a wrong computer clock is corrected on a sign-in page", () => {
  const read = page(injected({ nativeAPIs: true, zone: ZONE, skew: -3600000 }));
  assert.ok(Math.abs(read('Date.now()') - Date.now() + 3600000) < 5000);
  assert.ok(Math.abs(read('new Date().getTime()') - Date.now() + 3600000) < 5000);
  assert.equal(read('new Date(0).getTime()'), 0);
  assert.equal(read('new Date() instanceof Date'), true);
});

test('a zone that is not a timezone id never reaches the injected script', () => {
  assert.equal(injected({ nativeAPIs: true, zone: "x';alert(1)//" }), null);
});
