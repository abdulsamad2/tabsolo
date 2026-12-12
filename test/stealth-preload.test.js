'use strict';

// Loads the real stealth preload with a stubbed electron, takes the script it injects and runs that
// script in a fresh realm standing in for a page.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const vm = require('node:vm');

const { MASKING, CANVAS_NOISE, workerNoiseScript } = require('../src/noise-script');

const FILE = require.resolve('../src/stealth-preload.js');
let bridged = null; // what the preload last sent over the page bridge
function injected({ nativeAPIs }) {
  let script = null;
  bridged = null;
  const electron = {
    webFrame: { executeJavaScript: (source) => { script = source; return Promise.resolve(); } },
    contextBridge: { executeInMainWorld: (call) => { bridged = call; } },
    ipcRenderer: {
      sendSync: (channel) => ({ 'browser:page-script': nativeAPIs ? null : { masking: MASKING, canvas: CANVAS_NOISE } })[channel],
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

function page(script, before = '') {
  const context = vm.createContext({});
  vm.runInContext(`var window = globalThis; ${before}`, context);
  if (script) vm.runInContext(script, context);
  return (expression) => vm.runInContext(expression, context);
}

test('with Native page APIs on, a page gets no script: window.chrome is filled in over the bridge, in Chrome\'s shape', () => {
  assert.equal(injected({ nativeAPIs: true }), null);
  const had = global.window;
  global.window = { chrome: {} };
  try {
    bridged.func(...bridged.args);
    const { chrome } = global.window;
    // Orders and answers as read from Chrome 158.
    assert.equal(Object.keys(chrome).join(), 'loadTimes,csi,app');
    assert.equal(Object.keys(chrome.app).join(), 'isInstalled,getDetails,getIsInstalled,installState,runningState,InstallState,RunningState');
    assert.equal(Object.keys(chrome.csi()).join(), 'startE,onloadT,pageT,tran');
    assert.equal(Object.keys(chrome.loadTimes()).join(), 'requestTime,startLoadTime,commitLoadTime,finishDocumentLoadTime,finishLoadTime,firstPaintTime,firstPaintAfterLoadTime,navigationType,wasFetchedViaSpdy,wasNpnNegotiated,npnNegotiatedProtocol,wasAlternateProtocolAvailable,connectionInfo');
    assert.deepEqual([chrome.app.getDetails(), chrome.app.getIsInstalled(), chrome.app.runningState(), chrome.app.installState(() => {})], [null, false, 'cannot_run', undefined]);
    // The times are the page's own: its start, and nothing yet for what has not happened (no page here).
    assert.equal(chrome.csi().startE, Math.round(performance.timeOrigin));
    assert.equal(chrome.loadTimes().requestTime, performance.timeOrigin / 1000);
    assert.deepEqual([chrome.csi().onloadT, chrome.loadTimes().finishLoadTime, chrome.loadTimes().connectionInfo], [0, 0, 'unknown']);
    const filled = chrome.csi;
    bridged.func(...bridged.args);
    assert.equal(global.window.chrome.csi, filled, 'a window.chrome that is already filled is left as it is');
  } finally { global.window = had; }
});

test('window.chrome has the shape Chrome gives a regular page', () => {
  const read = page(injected({ nativeAPIs: false }));
  assert.equal(read('Object.keys(window.chrome).join()'), 'loadTimes,csi,app');
  assert.equal(read('typeof window.chrome.runtime'), 'undefined', 'no chrome.runtime on a regular page');
  for (const name of ['loadTimes', 'csi']) {
    assert.equal(read(`window.chrome.${name}.name`), '', `${name} is unnamed`);
    assert.equal(read(`Function.prototype.toString.call(window.chrome.${name})`), 'function () { [native code] }');
  }
});

test("a page's clock functions are never replaced, whatever page it is", () => {
  // The proxy's timezone comes from the debugger's override, which leaves the built-ins as they are.
  // A script that replaced them (as login pages got in 1.0.13 to 1.0.16) reads as tampering to a site.
  const read = page(injected({ nativeAPIs: false }));
  assert.equal(read('Date.now.name'), 'now');
  assert.equal(read('Function.prototype.toString.call(Intl.DateTimeFormat)'), 'function DateTimeFormat() { [native code] }');
  assert.equal(read('Function.prototype.toString.call(Date)'), 'function Date() { [native code] }');
  assert.equal(read('Intl.DateTimeFormat().resolvedOptions().timeZone'), new Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("PaymentRequest answers no where Electron's missing payment service gives an error", async () => {
  // Electron's own answer, then the patch over it; any other failure stays a failure.
  const read = page(injected({ nativeAPIs: false }), `class PaymentRequest {
    canMakePayment() { return Promise.reject(Object.assign(new Error('no service'), { name: this.failure || 'UnknownError' })); }
  }`);
  assert.equal(await read('new PaymentRequest().canMakePayment()'), false);
  await assert.rejects(read("Object.assign(new PaymentRequest(), { failure: 'InvalidStateError' }).canMakePayment()"), { name: 'InvalidStateError' });
  assert.equal(read('PaymentRequest.prototype.canMakePayment.name'), 'canMakePayment');
  assert.equal(read('Function.prototype.toString.call(PaymentRequest.prototype.canMakePayment)'), 'function canMakePayment() { [native code] }');
});

test('a worker gets the same canvas noise as its page', () => {
  // Stand-ins for the two canvas kinds; a read gives blank pixels, so whatever is set is the noise.
  const canvases = (kinds) => kinds.map((kind) => `
    var ${kind}RenderingContext2D = class { constructor(canvas) { this.canvas = canvas; } fillRect() {} fillText() {} strokeText() {}
      getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; } };`).join('');
  const read = (kind, area) => `Array.from(new ${kind}RenderingContext2D({ width: 10, height: 6 }).getImageData(${area}).data).join('')`;
  const inPage = page(injected({ nativeAPIs: false }), canvases(['Canvas', 'OffscreenCanvas']));
  const inWorker = page(workerNoiseScript('1'), canvases(['OffscreenCanvas'])); // '1' is the seed a page has here: no --fleet-seed
  const noise = inPage(read('Canvas', '0, 0, 10, 6'));
  assert.match(noise, /1/, 'a whole-canvas read is noised');
  assert.equal(inPage(read('OffscreenCanvas', '0, 0, 10, 6')), noise, "the page's OffscreenCanvas matches its element canvas");
  assert.equal(inWorker(read('OffscreenCanvas', '0, 0, 10, 6')), noise, "a worker's OffscreenCanvas matches the page");
  assert.doesNotMatch(inWorker(read('OffscreenCanvas', '0, 0, 4, 4')), /1/, 'a partial read is left alone');
  assert.equal(inWorker('Function.prototype.toString.call(OffscreenCanvasRenderingContext2D.prototype.getImageData)'), 'function getImageData() { [native code] }');
  assert.notEqual(page(workerNoiseScript('2'), canvases(['OffscreenCanvas']))(read('OffscreenCanvas', '0, 0, 10, 6')), noise, 'another session draws differently');
});
