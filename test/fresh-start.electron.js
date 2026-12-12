'use strict';

// Fresh start (Settings → Browsing): with it on, an account's saved session is wiped when its last tab
// closes and when the window closes; with it off (the default), logins stay. FRESH_START=1|0 picks the case.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const FRESH = process.env.FRESH_START === '1';
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsolo-fresh-'));
app.setPath('userData', userData);

const server = http.createServer((_req, res) => {
  // sid has no expiry date, the way many sites hold a login: Chromium ends it with the app unless it is kept.
  res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['login=yes; Path=/; Max-Age=86400', 'sid=1; Path=/; HttpOnly'] });
  res.end('<title>signed in</title>ok');
});

server.listen(0, '127.0.0.1', () => {
  // Shared mode: every tab in one saved session, so the wipe is observable through that partition.
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    startURL: `http://127.0.0.1:${server.address().port}/`, tabCount: 2, isolation: 'shared', proxySource: 'none',
  }));
  // Native page APIs: the fresh-start case also stands for an install from before it became the default
  // (its saved "off" is switched on once), the other case for an "off" chosen since then (it stays off).
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ freshStart: FRESH, nativePageAPIs: false, ...(FRESH ? {} : { nativeByDefault: true }) }));
  process.env.SEATSCOUTS_COMPANY_ID = '';
  process.env.SEATSCOUTS_API_TOKEN = '';
  require('../src/main.js');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, label, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { const v = await check(); if (v) return v; await sleep(100); }
  throw new Error(`Timed out waiting for ${label}`);
}

app.whenReady().then(async () => {
  try {
    const win = await waitFor(() => BrowserWindow.getAllWindows()[0], 'window');
    await waitFor(() => !win.webContents.isLoading() && win.webContents.getURL(), 'launcher');
    await sleep(200);
    const ui = (code) => win.webContents.executeJavaScript(code);
    assert.equal(await ui(`window.fleet.getUpdateInfo().then((info) => info.settings.nativePageAPIs)`), FRESH, 'an old saved "off" is switched on once; a later one stays');
    await ui(`document.querySelector('#launch-form button[type=submit]').click()`);
    const shared = session.fromPartition('persist:shared');
    const loggedIn = async () => (await shared.cookies.get({ name: 'login' })).length > 0;
    await waitFor(loggedIn, 'the login cookie');
    await waitFor(() => ui(`[...document.querySelectorAll('.tab .title')].every((e) => e.textContent === 'signed in') && document.querySelectorAll('.tab').length === 2`), 'both tabs loaded');

    // A kept login includes the cookie with no expiry date: it is given one. Fresh start leaves it to end with the app.
    const sidKept = async () => (await shared.cookies.get({ name: 'sid' }))[0]?.session === false;
    if (FRESH) { await sleep(3500); assert.equal(await sidKept(), false, 'fresh start does not keep a cookie the site meant to end'); }
    else await waitFor(sidKept, 'the login cookie with no expiry date to be kept');

    // Closing one of two tabs on the account keeps the login either way.
    const ids = await ui(`[...document.querySelectorAll('.tab')].map((e) => e.dataset.id)`);
    await ui(`window.fleet.command('closeTab', ${JSON.stringify(ids[0])})`);
    await waitFor(() => ui(`document.querySelectorAll('.tab').length === 1`), 'one tab left');
    await sleep(500);
    assert.equal(await loggedIn(), true, 'a tab still open on the account keeps its login');

    // Closing the window ends the session: fresh start wipes the account, otherwise it stays.
    win.close();
    if (FRESH) await waitFor(async () => !(await loggedIn()), 'the login to be wiped');
    else { await sleep(1500); assert.equal(await loggedIn(), true, 'logins are kept when fresh start is off'); }
    console.log(JSON.stringify({ freshStart: FRESH, ok: true }));
    app.exit(0);
  } catch (error) {
    console.log(JSON.stringify({ freshStart: FRESH, ok: false, error: error.message }));
    app.exit(1);
  }
});
