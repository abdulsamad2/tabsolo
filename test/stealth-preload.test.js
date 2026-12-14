'use strict';

// Loads the real stealth preload with a stubbed electron, takes the script it injects and runs that
// script in a fresh realm standing in for a page.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const vm = require('node:vm');

const FILE = require.resolve('../src/stealth-preload.js');

let bridged = null; // what the last preload load handed contextBridge.executeInMainWorld
function injected({ nativeAPIs }) {
  let script = null;
  bridged = null;
  const electron = {
    webFrame: { executeJavaScript: (source) => { script = source; return Promise.resolve(); } },
    contextBridge: { executeInMainWorld: (call) => { bridged = call; } },
    ipcRenderer: {
      sendSync: (channel) => ({ 'browser:native-page-apis': nativeAPIs })[channel],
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

test('with Native page APIs on, a page gets no script, only window.chrome through the bridge', () => {
  assert.equal(injected({ nativeAPIs: true }), null);
  assert.equal(typeof bridged.func, 'function');
  assert.equal(bridged.args.length, 6);
  const win = { chrome: {} };
  global.window = win; // the bridged function reads the page's global window
  try { bridged.func(...bridged.args); } finally { delete global.window; }
  assert.equal(Object.keys(win.chrome).join(), 'loadTimes,csi,app');
  assert.equal(typeof win.chrome.loadTimes().connectionInfo, 'string');
});

test('with Native page APIs off, a page gets window.chrome and keeps its own clock', () => {
  const read = page(injected({ nativeAPIs: false }));
  assert.equal(read('typeof window.chrome.csi'), 'function');
  assert.match(read('Function.prototype.toString.call(window.chrome.csi)'), /\[native code\]/);
  assert.equal(read('Intl.DateTimeFormat().resolvedOptions().timeZone'), new Intl.DateTimeFormat().resolvedOptions().timeZone);
});
