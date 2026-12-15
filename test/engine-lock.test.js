'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { changes } = require('../scripts/engine-lock');

const real = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
/** What the lock reports if `from` were `to` in `target`. */
function after(target, from, to) {
  assert.ok(real(target).includes(from), `${target} still has: ${from}`);
  return changes((file) => (file === target ? real(file).replace(from, () => to) : real(file)));
}

test('the browser engine is as the owner approved it (see AGENTS.md before touching this)', () => {
  assert.deepEqual(changes(), []);
});

test('the lock notices engine changes', () => {
  for (const [file, from, to] of [
    ['src/main.js', "['Google Chrome', CHROME_MAJOR_VERSION]", "['Chromium', CHROME_MAJOR_VERSION]"],
    ['src/main.js', "const PAGE_LANGUAGES = 'en-US,en'", "const PAGE_LANGUAGES = 'en-GB,en'"],
    ['src/main.js', 'nativePageAPIs: false', 'nativePageAPIs: true'],
    ['src/main.js', 'function selectedTab() {', 'function selectedTab() {\n  settings.nativePageAPIs = true;'],
    ['src/main.js', 'function selectedTab() {', "function selectedTab() {\n  app.commandLine.appendSwitch('x');"],
    ['src/main.js', 'callback(proxy.username, proxy.password', 'callback(proxy.username, proxy.pass'],
    ['src/main.js', 'function typePlanned(', 'function typeFast('],
    ['src/stealth-preload.js', 'fillChrome();', ';'],
    ['package-lock.json', '"node_modules/electron": {\n      "version": "', '"node_modules/electron": {\n      "version": "9'],
  ]) assert.notDeepEqual(after(file, from, to), [], `${file}: ${to}`);
});

test('ordinary features and comments do not trip the lock', () => {
  assert.deepEqual(after('src/main.js', 'function showMoreMenu() {', "function newFeature() { notify('hi'); }\n\nfunction showMoreMenu() {\n  // a comment"), []);
  assert.deepEqual(after('src/main.js', 'notifyUpdates: true', 'notifyUpdates: true, newUISetting: true'), []);
  assert.deepEqual(after('src/ui/app.js', 'function renderTabs() {', 'function renderTabs() {\n  newThing();'), []);
});
