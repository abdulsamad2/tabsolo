'use strict';

// End-to-end check: run with `npx electron test/e2e.electron.js` (unset ELECTRON_RUN_AS_NODE first).
// Launches TabSolo against a local authenticating proxy, drives the real UI, and checks per-tab
// sessions, Burn IP (new IP + fresh cookies), regions, Switch To Proxy, colors, notes, timers, quick fill and profiles.

const { app, BrowserWindow, webContents, dialog, session, clipboard, Notification } = require('electron');

// Notifications the app raises are recorded, not shown: a test run must not put made-up alerts on
// the desktop, where a click on one would steer the app mid-test.
const notifications = [];
Notification.prototype.show = function show() { notifications.push({ title: this.title, body: this.body }); };
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsolo-e2e-'));
const outDir = process.env.E2E_OUT ?? userData;
app.setPath('userData', userData);
// The stand-in Ticketmaster below is served with a certificate made for this run.
app.commandLine.appendSwitch('ignore-certificate-errors');

/** Every authenticated request the proxy served: which session username, and which visitor cookie it carried. */
const requests = [];
const proxy = http.createServer((req, res) => {
  const auth = req.headers['proxy-authorization'];
  if (!auth) {
    res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="e2e"' });
    res.end();
    return;
  }
  const [user, password] = Buffer.from(auth.split(' ')[1], 'base64').toString().split(':');
  if (password !== 'pw') {
    res.writeHead(403);
    res.end();
    return;
  }
  // The proxy-IP timezone lookup (TABSOLO_TZ_LOOKUP_URL): where each proxy "is".
  if (new URL(req.url).host === 'tz-lookup.test') {
    tzLookups.push(user);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ timezone: 'America/Chicago' }));
    return;
  }
  if (req.url.endsWith('/favicon.ico')) {
    faviconUsers.push(user);
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
    return;
  }
  // A sign-in that sends the browser back to the site, as a real login does once it succeeds.
  if (req.url.endsWith('/signin/return')) {
    res.writeHead(302, { location: 'http://fleet-e2e.example/after-redirect' });
    res.end();
    return;
  }
  const cookie = /visitor=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? null;
  const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase());
  requests.push({ user, cookie, path: new URL(req.url).pathname, language: req.headers['accept-language'], languageAfter: names[names.indexOf('accept-language') - 1], ua: req.headers['user-agent'] });
  res.writeHead(200, {
    'content-type': 'text/html',
    ...(cookie ? {} : { 'set-cookie': `visitor=${crypto.randomUUID().slice(0, 8)}; Path=/` }),
  });
  const page = req.url.endsWith('/checkout') ? CHECKOUT_FORM : req.url.endsWith('/login') ? LOGIN_FORM : req.url.endsWith('/signin') ? SIGNIN_FORM : req.url.endsWith('/otp') ? OTP_FORM : null;
  res.end(page ? page.replace('{user}', user) : `<title>${user}</title><input id="field" autofocus><script>window.firstZone = Intl.DateTimeFormat().resolvedOptions().timeZone</script>`);
});

// https://… goes to the stand-in Ticketmaster: seat prices only run on its real https addresses.
let seatMapPort = 0;
proxy.on('connect', (req, socket) => {
  const upstream = net.connect(seatMapPort, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

// A seat map shaped like Ticketmaster's: resale prices arrive as a "facets" response, standard prices
// are held in the page's React state (faked here on the first section).
const SEAT_MAP = `<title>seats</title><svg width="300" height="100">
  <path data-component="svg__section" data-section-id="s_1" data-section-name="101" d="M0 0h100v100H0z"/>
  <path data-component="svg__section" data-section-id="s_2:102" d="M100 0h100v100H100z"/>
  <circle data-component="svg__seat" data-id="AAB" data-statuses="is-available" cx="10" cy="10" r="4"/>
  <circle data-component="svg__seat" data-id="AAC" data-statuses="is-available" cx="20" cy="10" r="4"/>
  <circle data-component="svg__seat" data-id="SOLD" data-statuses="is-sold" cx="30" cy="10" r="4"/>
  <circle data-component="svg__seat" data-id="STD" data-statuses="is-available" cx="110" cy="10" r="4"/>
  <circle data-component="svg__seat" data-id="STB" data-statuses="is-available" cx="120" cy="10" r="4"/>
</svg><aside style="position:absolute;left:400px;top:0;width:200px;height:200px"><p id="listing">Verified Resale Ticket</p></aside>
<button id="accept">Accept &amp; Continue</button><iframe src="/never"></iframe><script>
  // The page's own seat details: a card under the seat the pointer is on, reused from seat to seat with
  // only its text changed, as React does. It calls fan and broker resale the same.
  addEventListener('mouseover', (event) => {
    const seat = event.target.closest('circle');
    let card = document.querySelector('#card');
    if (!seat || window.noCard) { card?.remove(); return; }
    if (!card) {
      card = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'card' }));
      card.append(Object.assign(document.createElement('p'), { className: 'type', textContent: ' ' }));
    }
    const box = seat.getBoundingClientRect();
    card.style.cssText = 'position:absolute;width:240px;height:120px;left:' + (box.left - 100) + 'px;top:' + (box.bottom + 10) + 'px';
    card.firstChild.firstChild.nodeValue = seat.dataset.id.startsWith('ST') ? 'Standard Ticket' : 'Verified Resale Ticket';
  });
  // The iframe never loads, like Ticketmaster's ad frames: the page never stops loading and we must still colour it.
  // As on the real site: resale seats are only drawn once the resale notice is accepted.
  document.querySelector('#accept').onclick = () => {
    const seat = document.querySelector('circle').cloneNode();
    Object.assign(seat.dataset, { id: 'STC', tsPrice: '' });
    seat.removeAttribute('style');
    seat.setAttribute('cx', 40);
    document.querySelector('svg').append(seat);
  };
  const prices = [{ displayPrice: 30000 }];
  // AAB is resale as well as in the standard state: the resale colour wins. STB's price is in the facets response.
  document.querySelector('path')['__reactFiber$e2e'] = { type() {}, memoizedState: { next: null, memoizedState: {
    places: [{ placeId: 'STD', isAvailable: true, offers: [{ prices }] }, { placeId: 'STC', isAvailable: true, offers: [{ prices }] }, { placeId: 'AAB', isAvailable: true, offers: [{ prices }] }],
    sections: [{ name: '102', offers: [{ prices }] }],
  } } };
  fetch('/api/ismds/event/1/facets?show=places').then(() => fetch('/avsc/events/1/availability'));
</script>`;
// Raw, as Ticketmaster sends it: a broker's resale price is a bare integer, a fan's has decimals.
const SEAT_FACETS = `{ "facets" : [
  { "available" : true, "inventoryTypes" : [ "resale" ], "offers" : [ "o1" ], "shapes" : [ "s_1" ], "places" : [ "AA[B,D]" ] },
  { "available" : true, "inventoryTypes" : [ "resale" ], "offers" : [ "o2" ], "places" : [ "AAC", "SOLD" ] },
  { "available" : true, "inventoryTypes" : [ "primary" ], "offers" : [ "o3" ], "places" : [ "STB" ] } ],
  "_embedded" : { "offer" : [
    { "offerId" : "o1", "inventoryType" : "resale", "listPrice" : 166, "totalPrice" : 190.5 },
    { "offerId" : "o2", "inventoryType" : "resale", "listPrice" : 222.00 },
    { "offerId" : "o3", "inventoryType" : "primary", "listPrice" : 450.00 } ] } }`;
// A ticket site's "verify your identity" page, drawn late as a script-made page is. It counts everything it
// can see of someone reading it: calls to the text and query functions, changes to it, focus and key events.
const ID_CHECK_PAGE = `<title>Verify</title><main></main><script>
  window.seen = [];
  const before = Object.getOwnPropertyNames(window).length;
  for (const [proto, key] of [[HTMLElement.prototype, 'innerText'], [Node.prototype, 'textContent'], [Document.prototype, 'body']]) {
    const own = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { ...own, get() { seen.push(key); return own.get.call(this); } });
  }
  for (const type of ['focus', 'blur', 'keydown', 'mousemove', 'pointerdown', 'selectionchange']) addEventListener(type, () => seen.push(type), true);
  setTimeout(() => {
    const main = document.querySelector('main');
    main.innerHTML = '<h1>To access your account, please verify your identity.</h1><p>Provide an official photo ID</p><button>Verify Through Persona</button><a href="#">Continue Without Verifying</a>';
    new MutationObserver(() => seen.push('change')).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    window.seen.length = 0;
  }, 1200);
  window.newNames = () => Object.getOwnPropertyNames(window).length - before;
</script>`;

function seatMapServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsolo-e2e-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=e2e.ticketmaster.com',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  return https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (req, res) => {
    if (req.url.includes('/facets?')) return res.writeHead(200, { 'content-type': 'application/json' }).end(SEAT_FACETS);
    if (req.url === '/never') return; // left hanging on purpose
    if (req.url === '/order/storage-frame') return res.writeHead(200, { 'content-type': 'text/html' }).end('<script>navigator.storage.estimate().then((e) => parent.postMessage(e.quota - e.usage, "*"))</script>');
    if (req.url === '/id-check') return res.writeHead(200, { 'content-type': 'text/html' }).end(ID_CHECK_PAGE);
    if (req.url.includes('/availability')) return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from([1, 2, 3]));
    res.writeHead(200, { 'content-type': 'text/html' }).end(SEAT_MAP);
  });
}

// A stand-in for TextChest's inbox (TABSOLO_TEXTCHEST_URL): one message that has just arrived.
const textChestRequests = [];

const users = () => new Set(requests.map((r) => r.user));
/** Which proxy session fetched each site icon. */
const faviconUsers = [];
const tzLookups = [];

// A stand-in for Automatiq Sync's Get Orders API: checks the auth headers, filters and pages.
const syncRequests = [];
const SYNC_ORDERS = Array.from({ length: 120 }, (_, i) => ({
  id: 9000 + i, order_id: String(700000000 + i), marketplace: i % 3 ? 'viagogo' : 'vividseats',
  status: i < 3 ? 'invoiced' : i % 10 === 0 ? 'rejected' : 'delivered', event_name: i % 2 ? 'Lakers vs Celtics' : 'Taylor Swift',
  venue_name: 'Crypto.com Arena', occurs_at: '2026-12-01T19:30:00', order_date: '2026-10-20T08:15:00',
  section: '112', row: 'F', low_seat: '5', high_seat: '6', quantity: 2, unit_price: '120.5', total: '241.00',
  delivery: 'mobile', in_hand: '2026-11-30', error_reason: null, auto_fulfill: true,
  // The type is in the listing's tags, or only in its internal notes: the badge reads both.
  last_seen_inventory_tags: i % 2 ? 'resale broker' : '', last_seen_internal_notes: i % 2 ? '' : 'Fan tickets, deliver by 5pm',
}));
// The same server stands in for the scraper portal's order route (its key, not Sync's, guards it).
const portalRequests = [];
const syncServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://sync.test');
  if (url.pathname === '/api/extension/orders') {
    portalRequests.push({ ids: url.searchParams.get('ids'), key: req.headers['x-api-key'] });
    res.setHeader('content-type', 'application/json');
    if (req.headers['x-api-key'] !== 'portal-e2e-key') {
      res.writeHead(401);
      return res.end('{"ok":false,"error":"unauthorized"}');
    }
    const ids = url.searchParams.get('ids').split(',').map(Number);
    const known = { sync_id: 9001, ticketmasterUrl: 'https://e2e.ticketmaster.com/event/1', hasIssue: true, issueNote: 'Seats split across rows' };
    // The accounts holding tickets to the event: the second is one of our profiles (Bravo) and has the order's section.
    known.accounts = [{ email: 'stranger@example.com', tickets: 6, sections: ['200'] }, { email: 'bob@example.com', tickets: 4, sections: ['112'] }];
    const pageOnly = { sync_id: 99998, ticketmasterUrl: 'https://e2e.ticketmaster.com/event/2' };
    return res.end(JSON.stringify({ ok: true, orders: [known, pageOnly].filter((order) => ids.includes(order.sync_id)) }));
  }
  if (url.pathname === '/sms') {
    textChestRequests.push({ number: url.searchParams.get('number'), auth: req.headers.authorization });
    return res.end(JSON.stringify([{ msg: 'Your verification code is 482913', ts: Date.now(), from: '22395' }]));
  }
  syncRequests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), company: req.headers['x-company-id'], token: req.headers['x-api-token'] });
  res.setHeader('content-type', 'application/json');
  if (req.headers['x-company-id'] !== '4242' || req.headers['x-api-token'] !== 'sync-test-token') {
    res.writeHead(401);
    return res.end('{"error":"Unauthorized"}');
  }
  const confirmed = req.method === 'PATCH' && /^\/sync\/api\/orders\/(\d+)\/confirm$/.exec(url.pathname);
  if (confirmed) {
    SYNC_ORDERS.find((o) => o.id === Number(confirmed[1])).status = 'confirmed';
    return res.end('{}');
  }
  // One order names its customer; its transfers name who the tickets go to and the seats.
  const one = /^\/sync\/api\/orders\/(\d+)$/.exec(url.pathname);
  if (one) {
    const order = SYNC_ORDERS.find((o) => o.id === Number(one[1]));
    return res.end(JSON.stringify({ ...order, customer: { first_name: 'Ana', last_name: 'Ruiz', email: 'ana@example.com', phone: '555-0100' } }));
  }
  if (url.pathname === '/sync/api/transfers') {
    return res.end(JSON.stringify({ transfers: [{ email: 'buyer@example.com', first_name: 'Bo', last_name: 'Lee', tickets: [{ seat: 5 }, { seat: 6 }] }] }));
  }
  let rows = SYNC_ORDERS;
  if (url.searchParams.get('status')) rows = rows.filter((o) => url.searchParams.get('status').split(',').includes(o.status));
  if (url.searchParams.get('event_name')) rows = rows.filter((o) => o.event_name.toLowerCase().includes(url.searchParams.get('event_name').toLowerCase()));
  const limit = Number(url.searchParams.get('limit'));
  const page = Number(url.searchParams.get('page'));
  res.end(JSON.stringify({ count: rows.length, page, data: rows.slice((page - 1) * limit, page * limit) }));
});
let proxyPort = 0;

// A checkout-style form mixing autocomplete tokens, names, ids and labels, as real sites do.
// A login form next to a sign-up form: only the login form may get the saved password.
const LOGIN_FORM = `<title>{user}</title>
  <form id="login"><input name="login" type="text"><input name="pass" type="password" autocomplete="current-password"></form>
  <form id="signup"><input name="newpass" type="password" autocomplete="new-password"></form>`;

// Records presses of its Continue button.
const SIGNIN_FORM = `<title>{user}</title><div style="height:1500px"></div>
  <form onsubmit="event.preventDefault()"><input name="email" type="email"><button type="submit" style="width:200px;height:40px">Continue</button></form>
  <script>
    window.clicks = []; window.moves = 0;
    addEventListener('mousemove', (e) => { if (e.isTrusted) window.moves++; });
    document.querySelector('button').addEventListener('click', (e) => clicks.push({ trusted: e.isTrusted, x: e.clientX, y: e.clientY }));
  </script>`;

const OTP_FORM = '<title>{user}</title><form><input name="code" autocomplete="one-time-code"></form>';

const CHECKOUT_FORM = `<title>{user}</title><form>
  <input type="email" name="email">
  <input name="firstName"><label for="ln">Last name</label><input id="ln">
  <input autocomplete="tel">
  <input autocomplete="address-line1"><input name="city">
  <select name="state"><option value="">State</option><option>NY</option><option value="VA">Virginia</option></select>
  <input name="zip">
  <input autocomplete="cc-number">
  <select autocomplete="cc-exp-month"><option value="">MM</option>${[...Array(12)].map((_, i) => `<option>${String(i + 1).padStart(2, '0')}</option>`).join('')}</select>
  <select autocomplete="cc-exp-year"><option value="">YYYY</option><option>2027</option><option>2028</option></select>
  <input name="cvv">
  <button type="submit">Buy</button>
</form>`;

async function waitFor(check, label, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    let timer;
    let value;
    try {
      value = await Promise.race([
        check(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeout - (Date.now() - start));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

proxy.listen(0, '127.0.0.1', async () => {
  const { port } = proxy.address();
  proxyPort = port;
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    startURL: 'http://fleet-e2e.example/',
    tabCount: 2,
    isolation: 'perTab',
    proxySource: 'rotating',
    rotating: { host: '127.0.0.1', port, usernameTemplate: 'u-{country}-{session}', password: 'pw', regions: 'us, ca' },
  }));
  await new Promise((resolve) => syncServer.listen(0, '127.0.0.1', resolve));
  process.env.TABSOLO_SYNC_URL = `http://127.0.0.1:${syncServer.address().port}`;
  process.env.TABSOLO_TEXTCHEST_URL = `${process.env.TABSOLO_SYNC_URL}/sms`;
  const seatMap = seatMapServer();
  await new Promise((resolve) => seatMap.listen(0, '127.0.0.1', resolve));
  seatMapPort = seatMap.address().port;
  process.env.TABSOLO_TZ_LOOKUP_URL = 'http://tz-lookup.test/json';
  process.env.TABSOLO_CLOCK_LOG = path.join(userData, 'clock.log');
  // Blank (but set) so a developer's .env.local credentials aren't loaded into this run.
  process.env.SEATSCOUTS_COMPANY_ID = '';
  process.env.SEATSCOUTS_API_TOKEN = '';
  require('../src/main.js');
});

app.whenReady().then(async () => {
  const results = {};
  try {
    const win = await waitFor(() => BrowserWindow.getAllWindows()[0], 'window');
    await waitFor(() => !win.webContents.isLoading() && win.webContents.getURL(), 'launcher');
    const ui = (code) => win.webContents.executeJavaScript(code);
    const state = () => ui(`(${() => ({
      tabs: [...document.querySelectorAll('.tab')].map((el) => ({
        title: el.querySelector('.title').textContent,
        color: el.style.getPropertyValue('--tab-color'),
        timer: el.querySelector('.timer').textContent,
        timerDone: el.classList.contains('timer-done'),
        hasNote: !el.querySelector('.note-dot').hidden,
      })),
      toggle: document.querySelector('#proxy-toggle').textContent,
      region: document.querySelector('#region').value,
    })})()`);
    const run = (name, arg) => ui(`window.fleet.command(${JSON.stringify(name)}, undefined, ${JSON.stringify(arg)})`);

    await waitFor(() => ui(`document.querySelector('[name="rotating.host"]').value === '127.0.0.1'`), 'saved config in form');
    // Settings is reachable from the start screen too.
    await ui(`document.querySelector('#launcher-settings').click()`);
    await waitFor(() => ui(`!document.querySelector('#settings-sheet').hidden`), 'settings from the launcher');
    await ui(`document.querySelector('#settings-close').click()`);
    await ui(`document.querySelector('#launch-form button[type=submit]').click()`);

    // Multiple sessions: each tab authenticates with its own US session.
    await waitFor(() => users().size >= 2, 'two tab sessions');
    assert.ok([...users()].every((u) => u.startsWith('u-us-')), 'tabs start in the first region');
    results.sessions = [...users()];

    // Site icons reach the tab bar as data, fetched by the tab's own proxy session. The bar's window has
    // no proxy, so an icon it loaded itself would show this computer's address to the site.
    const uiErrors = [];
    win.webContents.on('console-message', (event) => { if (event.level === 'error') uiErrors.push(event.message); });
    await waitFor(() => ui(`[...document.querySelectorAll('.tab .favicon')].some((img) => !img.hidden && img.src.startsWith('data:image/png') && img.naturalWidth > 0)`), 'a site icon in the tab bar');
    assert.ok(faviconUsers.length > 0 && faviconUsers.every((u) => results.sessions.includes(u)), 'icons are fetched through the tab sessions');
    assert.deepEqual(uiErrors.filter((m) => m.includes('Content Security Policy')), [], 'the tab bar loads its own images');

    // Burn IP: the reload carries the old cookie; the burn arrives on a new session with no cookie.
    const firstUser = await waitFor(async () => {
      const { title } = (await state()).tabs[0];
      return title.startsWith('u-') && title;
    }, 'first tab title');
    await run('reload');
    const withCookie = await waitFor(() => requests.find((r) => r.user === firstUser && r.cookie), 'reload with cookie');
    await ui(`document.querySelector('[data-cmd="burn"]').click()`);
    const burned = await waitFor(() => requests.find((r) => !results.sessions.includes(r.user)), 'burned request');
    assert.equal(burned.cookie, null, 'burned tab starts with fresh cookies');
    results.burn = { before: withCookie, after: burned };

    // Regions: switching the tab to CA reloads through a CA session.
    await ui(`(() => { const s = document.querySelector('#region'); s.value = 'ca'; s.dispatchEvent(new Event('change')); })()`);
    results.region = (await waitFor(() => requests.find((r) => r.user.startsWith('u-ca-')), 'CA request')).user;
    await waitFor(async () => (await state()).region === 'ca', 'region select shows CA');

    // Switch To Proxy: off to the local IP and back, without reloading.
    const before = requests.length;
    await ui(`document.querySelector('#proxy-toggle').click()`);
    await waitFor(async () => (await state()).toggle.includes('Local IP'), 'toggle to local IP');
    await ui(`document.querySelector('#proxy-toggle').click()`);
    results.toggle = await waitFor(async () => {
      const { toggle } = await state();
      return toggle.includes('CA · 127.0.0.1') && toggle;
    }, 'toggle back to a CA proxy');
    assert.equal(requests.length, before, 'switching proxy does not reload the page');

    // Colors, notes, timers via the Tools panel.
    await ui(`document.querySelector('#panel-toggle').click()`);
    await ui(`document.querySelectorAll('#swatches .swatch')[5].click()`);
    await ui(`(() => { const n = document.querySelector('#note'); n.value = 'Section 104 row F'; n.dispatchEvent(new Event('input')); })()`);
    await ui(`window.alertSounds = 0; window.fleet.onAlertSound(() => { window.alertSounds += 1; }); 0`);
    await run('setTimer', 0.02);
    const tabState = await waitFor(async () => {
      const tab = (await state()).tabs[0];
      return tab.color && tab.hasNote && tab.timerDone && tab;
    }, 'color, note and finished timer on tab 1').catch(async (error) => { console.error(JSON.stringify(await state()), JSON.stringify(requests.slice(-3))); throw error; });
    results.tab = tabState;
    await waitFor(() => ui(`window.alertSounds === 1`), 'a finished timer asks the window for the alert sound');

    // Tab list in the side panel: a row for every tab with its note and finished timer, a filter, and a click to go there.
    await ui(`document.querySelector('#tab-list').open = true`);
    const tabRows = await waitFor(() => ui(`(() => { const rows = [...document.querySelectorAll('#tab-list-rows .tl-row')]; return rows.length === state.tabs.length && rows.map((row) => row.textContent); })()`), 'a row for every tab');
    assert.match(tabRows[0], /Section 104 row F/, 'the row shows the tab note');
    assert.match(tabRows[0], /Check/, 'the row shows the finished timer');
    const filterTabs = (text) => ui(`(() => { const f = document.querySelector('#tab-list-filter'); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event('input')); return document.querySelectorAll('#tab-list-rows .tl-row').length; })()`);
    assert.equal(await filterTabs('section 104'), 1, 'the filter keeps only the matching tab');
    assert.equal(await filterTabs(''), tabRows.length);
    for (const index of [1, 0]) {
      await ui(`document.querySelectorAll('#tab-list-rows .tl-row')[${index}].click()`);
      await waitFor(() => ui(`state.selectedId === state.tabs[${index}].id && document.querySelectorAll('#tab-list-rows .tl-row')[${index}].getAttribute('aria-current') === 'true'`), `a click on row ${index + 1} selects its tab`);
    }

    // Quick fill: snippets round-trip encrypted, and Insert types into the page's focused field.
    await ui(`window.fleet.saveSnippets([{ id: 'e', label: 'Email', value: 'fan@example.com', secret: false }, { id: 'p', label: 'Card last 4', value: '4242', secret: true }])`);
    const saved = fs.readFileSync(path.join(userData, 'snippets.json'), 'utf8');
    assert.ok(!saved.includes('4242') && !saved.includes('fan@example.com'), 'snippet values are encrypted on disk');
    assert.deepEqual((await ui('window.fleet.getSnippets()')).map((s) => s.value), ['fan@example.com', '4242']);
    await run('insertText', 'fan@example.com');
    results.inserted = await waitFor(async () => {
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.getURL().includes('fleet-e2e')) continue;
        const value = await wc.executeJavaScript(`document.querySelector('#field')?.value`).catch(() => null);
        if (value) return value;
      }
      return null;
    }, 'inserted text in page');
    assert.equal(results.inserted, 'fan@example.com');

    await ui(`document.querySelector('#snippet-edit').click(); document.querySelector('#snippet-edit').click();`);
    await ui(`window.fleet.getSnippets().then((list) => { snippets = list; renderSnippets(); })`);
    // Profiles: import a CSV (stored encrypted), assign one with its own proxy, autofill a checkout form.
    const csv = [
      'Profile,Name,Email,Address,City,State,Zip Code,Phone Number,Proxy,Card Number,Exp Month,Exp Year,CVV,Group',
      `Alpha,Ann Lee,ann@example.com,1 Main St,Richmond,VA,23220,804-555-0100,127.0.0.1:${proxyPort}:profile-alpha:pw,4111111111111111,3,2028,123,East`,
      'Bravo,Bob Ray,bob@example.com,2 Oak Ave,Albany,NY,12207,518-555-0101,,,,,,East',
    ].join('\n');
    const imported = await ui(`window.fleet.importProfilesText(${JSON.stringify(csv)})`);
    assert.equal(imported.imported, 2);
    const storedProfiles = fs.readFileSync(path.join(userData, 'profiles.json'), 'utf8');
    assert.ok(!storedProfiles.includes('4111111111111111') && !storedProfiles.includes('ann@example.com'), 'profiles are encrypted on disk');
    const listed = await ui('window.fleet.listProfiles()');
    assert.ok(!JSON.stringify(listed).includes('4111111111111111'), 'the window UI never receives full card numbers');

    // Navigating and assigning at once: the proxy switch must reload the page being loaded, not the old one.
    await run('navigate', 'http://fleet-e2e.example/checkout');
    await waitFor(() => ui(`(() => { const s = document.querySelector('#profile-search'); s.value = 'alpha'; s.dispatchEvent(new Event('input')); return document.querySelectorAll('#profile-results li[data-id]').length === 1; })()`), 'profile search');
    // Accounts browse through a proxy from the start-screen pool pinned to them, never the sheet's.
    const userBefore = await ui(`document.querySelector('.tab[aria-selected="true"] .title').textContent`);
    const requestsBeforeAlpha = requests.length;
    await ui(`document.querySelector('#profile-results li[data-id]').click()`);
    const alphaUser = await waitFor(() => requests.slice(requestsBeforeAlpha)
      .find((r) => r.path === '/checkout' && r.user.startsWith('u-us-') && r.user !== userBefore)?.user, 'tab reloads through its pinned pool proxy');
    results.profileProxy = alphaUser;

    // New IP on a cart or checkout address asks first, and Cancel leaves the tab where it is. (The
    // Burn IP step above is on another address: a question there would have hung this run.)
    const realBox = dialog.showMessageBox;
    let ipAsked = null;
    dialog.showMessageBox = async (_win, options) => { ipAsked = options; return { response: 1 }; };
    await waitFor(() => win.contentView.children.find((v) => v.getVisible())?.webContents.getURL().endsWith('/checkout'), 'the tab is on the checkout address');
    const beforeAsk = requests.length;
    await run('burn');
    await waitFor(() => ipAsked, 'New IP asks on a checkout address');
    assert.match(ipAsked.message, /this tab to a new IP/);
    assert.match(ipAsked.detail, /cart or checkout page/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(requests.slice(beforeAsk).filter((r) => r.user !== alphaUser), [], 'Cancel keeps the tab on its IP');
    dialog.showMessageBox = realBox;

    const filledTab = await waitFor(async () => {
      for (const wc of webContents.getAllWebContents()) {
        if (wc.getTitle() === alphaUser && !wc.isLoading()) return wc;
      }
      return null;
    }, 'checkout page in profile tab');
    results.autofill = await ui(`window.fleet.invoke('autofill', undefined, 0)`);
    const values = await filledTab.executeJavaScript(`[...document.querySelectorAll('input, select')].map((el) => el.value)`);
    assert.deepEqual(values, ['ann@example.com', 'Ann', 'Lee', '8045550100', '1 Main St', 'Richmond', 'VA', '23220', '4111111111111111', '03', '2028', '123']);
    assert.equal(results.autofill.filled, 12);

    // Duplicating keeps the profile (and its proxy) in a fresh session.
    const profileRequests = requests.filter((r) => r.user === alphaUser).length;
    await run('duplicate');
    await waitFor(() => requests.filter((r) => r.user === alphaUser).length > profileRequests, "duplicate uses the account's pinned proxy");

    // Mass-assign both profiles over every tab, repeating.
    await ui(`window.fleet.invoke('assignProfiles', undefined, { profileIds: ${JSON.stringify(listed.map((p) => p.id))}, repeat: true })`);
    results.profileTags = await waitFor(async () => {
      const tags = await ui(`[...document.querySelectorAll('.tab .profile-tag')].map((el) => el.hidden ? '' : el.textContent)`);
      return tags.every(Boolean) && tags;
    }, 'every tab has a profile');
    // A tab moved off Alpha must not keep exiting through Alpha's proxy.
    const tooltips = await ui(`[...document.querySelectorAll('.tab')].map((el) => el.title)`);
    for (const tip of tooltips) {
      const proxyLine = tip.split('\n').find((line) => line.startsWith('Proxy:')) ?? '';
      assert.equal(proxyLine.includes(alphaUser), tip.includes('Profile: Alpha'), `proxy matches profile: ${tip}`);
    }
    assert.ok(!requests.some((r) => r.user === 'profile-alpha'), "the sheet's proxy is never used");

    // Manual profiles: create one in the editor with a login password and a card, then autofill a login page.
    await ui(`document.querySelector('#profile-new').click()`);
    await ui(`(() => {
      const f = document.querySelector('#profile-editor').elements;
      Object.assign(f.profile, { value: 'Charlie' });
      Object.assign(f.name, { value: 'Cara Diaz' });
      Object.assign(f.email, { value: 'cara@example.com' });
      Object.assign(f.password, { value: 'S3cret!pass' });
      Object.assign(f.smsNumber, { value: '804 555 0100' });
      Object.assign(f.cardNumber, { value: '4242 4242 4242 4242' });
      Object.assign(f.cardMonth, { value: '7' });
      Object.assign(f.cardYear, { value: '2029' });
      Object.assign(f.cardCvv, { value: '321' });
      document.querySelector('#card-add').click();
      document.querySelector('#profile-editor button[type="submit"]').click();
    })()`);
    const charlie = await waitFor(async () => (await ui('window.fleet.listProfiles()')).find((p) => p.profile === 'Charlie'), 'manual profile saved');
    assert.equal(charlie.hasPassword, true);
    assert.deepEqual(charlie.cards.map((c) => [c.last4, c.expMonth, c.expYear]), [['4242', '07', '2029']]);
    assert.ok(!JSON.stringify(charlie).includes('S3cret'), 'the window never receives the password');
    const storedAfterManual = fs.readFileSync(path.join(userData, 'profiles.json'), 'utf8');
    assert.ok(!storedAfterManual.includes('S3cret') && !storedAfterManual.includes('cara@example.com'), 'manual profile is encrypted on disk');

    await run('navigate', 'http://fleet-e2e.example/login');
    await waitFor(() => ui(`(() => { const s = document.querySelector('#profile-search'); s.value = 'charlie'; s.dispatchEvent(new Event('input')); return document.querySelectorAll('#profile-results li[data-id]').length === 1; })()`), 'charlie search');
    await ui(`document.querySelector('#profile-results li[data-id]').click()`);
    const loginTab = await waitFor(async () => {
      for (const wc of webContents.getAllWebContents()) {
        if (wc.getURL().endsWith('/login') && !wc.isLoading() && wc.session.storagePath?.includes('profile-')) return wc;
      }
      return null;
    }, 'login page in Charlie\'s session');
    results.loginAutofill = await ui(`window.fleet.invoke('autofill', undefined, 0)`);
    results.loginValues = await loginTab.executeJavaScript(`[...document.querySelectorAll('input')].map((el) => el.value)`);
    assert.deepEqual(results.loginValues, ['cara@example.com', 'S3cret!pass', ''], 'login filled, sign-up password left empty');

    // Editing without retyping keeps the password; removing the card removes it.
    // The panel shows only this tab's profile, Jancy-style: label/value rows with copy buttons.
    await ui(`document.querySelector('#panel-toggle').getAttribute('aria-pressed') === 'true' || document.querySelector('#panel-toggle').click()`);
    results.details = await waitFor(() => ui(`(() => {
      const rows = [...document.querySelectorAll('#profile-details .pd-row')].map((r) => [r.querySelector('.pd-label').textContent, r.querySelector('.pd-value').value]);
      return rows.length ? rows : null;
    })()`), 'profile details rows');
    assert.deepEqual(results.details.find(([label]) => label === 'Email'), ['Email', 'cara@example.com']);
    assert.deepEqual(results.details.find(([label]) => label === 'Password'), ['Password', '••••••••']);
    fs.writeFileSync(path.join(outDir, 'profile-details.png'), (await win.webContents.capturePage()).toPNG());
    // Secrets are copied by the main process; the window only learns that it worked.
    results.copySecret = await ui(`window.fleet.invoke('copySecret', undefined, 'password')`);
    assert.deepEqual(results.copySecret, { ok: true });
    assert.deepEqual(await ui(`window.fleet.invoke('copySecret', undefined, 'bogus')`), { error: 'Unknown field bogus.' });

    // A copied card number pastes into a payment field and nowhere else; a copied password into neither.
    const openIn = async (wc, url) => {
      await run('navigate', url);
      await waitFor(() => wc.getURL() === url && !wc.isLoading(), url);
    };
    const pasteInto = async (wc, selector) => {
      const field = `document.querySelector(${JSON.stringify(selector)})`;
      await wc.executeJavaScript(`${field}.value = ''; ${field}.focus()`);
      wc.focus();
      wc.paste();
      await new Promise((resolve) => setTimeout(resolve, 400));
      return wc.executeJavaScript(`${field}.value`);
    };
    await openIn(loginTab, 'http://fleet-e2e.example/checkout');
    assert.deepEqual(await ui(`window.fleet.invoke('copySecret', undefined, 'card.0.number')`), { ok: true });
    results.paste = {
      cardIntoEmail: await pasteInto(loginTab, '[name="email"]'),
      cardIntoCity: await pasteInto(loginTab, '[name="city"]'),
      cardIntoCard: await pasteInto(loginTab, '[autocomplete="cc-number"]'),
    };
    await ui(`window.fleet.invoke('copySecret', undefined, 'password')`);
    results.paste.passwordIntoCard = await pasteInto(loginTab, '[autocomplete="cc-number"]');
    assert.deepEqual(results.paste, { cardIntoEmail: '', cardIntoCity: '', cardIntoCard: '4242424242424242', passwordIntoCard: '' });

    // SMS codes: with only a number on the profile nothing is watched; once the shared key is saved in
    // Settings, a page asking for a code gets it filled in without a click.
    assert.equal(textChestRequests.length, 0, 'no inbox is read without a key');
    assert.deepEqual(await ui('window.fleet.getTextChest()'), { hasKey: false });
    await ui(`document.querySelector('#settings-open').click()`);
    await ui(`(() => { const form = document.querySelector('#textchest-form'); form.elements.key.value = 'tc-e2e-key'; form.requestSubmit(); })()`);
    await waitFor(() => ui(`!document.querySelector('#textchest-clear').hidden`), 'the key saved from Settings');
    assert.deepEqual(await ui('window.fleet.getTextChest()'), { hasKey: true });
    assert.equal(await ui(`document.querySelector('#textchest-form').elements.key.value`), '', 'the typed key is not left in the form');
    await ui(`document.querySelector('#settings-close').click()`);
    assert.ok(!fs.readFileSync(path.join(userData, 'textchest.json'), 'utf8').includes('tc-e2e-key'), 'the TextChest key is encrypted on disk');
    await openIn(loginTab, 'http://fleet-e2e.example/otp');
    results.autoOTP = await waitFor(() => loginTab.executeJavaScript(`document.querySelector('[name="code"]').value`), 'the code filled in by itself');
    assert.equal(results.autoOTP, '482913');
    assert.deepEqual(textChestRequests[0], { number: '18045550100', auth: `Basic ${Buffer.from('tc-e2e-key:').toString('base64')}` });

    // Seat prices: available standard seats take our colour for their price; sold seats, resale seats and
    // the sections are left alone. The price key starts folded and opens with a click.
    // The page never stops loading (its iframe hangs), so read it without waiting for the load to end.
    await run('navigate', 'https://e2e.ticketmaster.com/event/1');
    await waitFor(() => loginTab.getURL() === 'https://e2e.ticketmaster.com/event/1', 'the seat map');
    // The fixture deliberately keeps an iframe loading; evaluate without waiting for load completion.
    const seatPage = (code) => loginTab.debugger.sendCommand('Runtime.evaluate', {
      expression: code, awaitPromise: true, returnByValue: true,
    }).then(({ result, exceptionDetails }) => {
      if (exceptionDetails) throw new Error(result.description || exceptionDetails.text);
      return result.value;
    });
    // Every page and its workers say Google Chrome with a clean user agent (no "Electron"), and read as
    // US English whatever this computer is set to. The worker answers from its first statement, and it
    // starts from a blob: URL, which is the one that read the computer's languages before it was held.
    const identity = `({ brands: navigator.userAgentData.brands.map((b) => b.brand), languages: navigator.languages.join(), language: navigator.language, locale: Intl.DateTimeFormat().resolvedOptions().locale })`;
    results.identity = await waitFor(() => seatPage(`new Promise((done, reject) => {
      const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(`postMessage(${identity})`)}], { type: 'text/javascript' })));
      w.onerror = (e) => reject(new Error(e.message));
      w.onmessage = (e) => { w.terminate(); done({ page: ${identity}, worker: e.data, ua: navigator.userAgent }); };
    })`), 'the page identity');
    assert.ok(results.identity.page.brands.includes('Google Chrome') && !/Electron/.test(results.identity.ua), JSON.stringify(results.identity));
    assert.deepEqual(results.identity.worker, results.identity.page, 'a worker reads what its page reads');
    assert.deepEqual({ ...results.identity.page, brands: null }, { brands: null, languages: 'en-US,en', language: 'en-US', locale: 'en-US' });
    assert.deepEqual([...new Set(requests.map((r) => r.language))], ['en-US,en;q=0.9'], 'every request names the same languages');
    // Where Chrome's own network layer writes it. The debugger's language override alone puts it in front of Accept.
    assert.deepEqual([...new Set(requests.map((r) => r.languageAfter))], ['accept-encoding'], 'Accept-Language follows Accept-Encoding in every request, as in Chrome');
    // What Ticketmaster's bot check reads answers as in Chrome (traced on the real page 2026-12-13): storage is
    // "what the site uses + 10 GiB" in the page and in another site's frame, not this computer's free disk
    // space; nothing is kept for good unasked; the device list names no speaker; what Chrome allows or
    // refuses by itself reads the same, and what it would ask about is refused.
    results.chromeFace = await seatPage(`(async () => {
      const otherSite = new Promise((done) => addEventListener('message', (e) => done(e.data), { once: true }));
      const frame = document.createElement('iframe');
      frame.src = 'https://collector.e2e-other.example/order/storage-frame';
      document.body.append(frame);
      const estimate = await navigator.storage.estimate();
      const states = {};
      for (const name of ['background-sync', 'periodic-background-sync', 'clipboard-read', 'persistent-storage', 'local-network-access', 'notifications']) states[name] = (await navigator.permissions.query({ name })).state;
      return {
        page: estimate.quota - estimate.usage, otherSite: await otherSite, persisted: await navigator.storage.persisted(),
        namedDevices: (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.label || d.deviceId).length, states,
      };
    })()`);
    assert.deepEqual(results.chromeFace, {
      page: 10 * 2 ** 30, otherSite: 10 * 2 ** 30, persisted: false, namedDevices: 0,
      states: { 'background-sync': 'granted', 'periodic-background-sync': 'denied', 'clipboard-read': 'denied', 'persistent-storage': 'denied', 'local-network-access': 'denied', notifications: 'denied' },
    });
    const seatColours = () => seatPage(`Object.fromEntries([...document.querySelectorAll('circle, path')].map((el) => [el.dataset.id ?? el.dataset.sectionId, [el.dataset.tsPrice || '', getComputedStyle(el).fill]]))`);
    results.seats = await waitFor(async () => { const seen = await seatColours(); return seen.STD[0] && seen; }, 'seats coloured by price');
    const green = ['#0b6b34', 'rgb(11, 107, 52)'];
    const red = ['#c01c1c', 'rgb(192, 28, 28)'];
    const untouched = ['', 'rgb(0, 0, 0)'];
    assert.deepEqual(results.seats, { s_1: untouched, 's_2:102': untouched, AAB: untouched, AAC: untouched, SOLD: untouched, STD: green, STB: red });
    assert.equal(await seatPage(`document.querySelector('#__ts-seat-prices').innerText`), 'Seat prices ▸', 'the price key starts folded');
    await seatPage(`document.querySelector('#__ts-seat-prices button').click()`);
    results.seatLegend = await seatPage(`document.querySelector('#__ts-seat-prices').innerText`);
    assert.match(results.seatLegend, /Seat prices ✕[\s\S]*\$300[\s\S]*\$450[\s\S]*Resale seats: 2 fan · 2 broker$/);
    // Once painted, the page goes quiet: the legend redrawing itself on every change kept it busy forever.
    results.seatPageChanges = await seatPage(`new Promise((resolve) => {
      let changes = 0;
      const watch = new MutationObserver((records) => { changes += records.length; });
      watch.observe(document.body, { childList: true, subtree: true, attributes: true });
      setTimeout(() => { watch.disconnect(); resolve(changes); }, 1500);
    })`);
    assert.equal(results.seatPageChanges, 0, 'the seat-price page keeps changing by itself');
    assert.deepEqual(await seatPage(`Object.keys(window).filter((key) => key.startsWith('__ts'))`), [], 'the page cannot see the price list');
    // The page's own seat details call fan and broker resale the same: a badge beside that line says which.
    // Where the details can't be found (here: none open), a tag beside the seat says it instead.
    const pointAt = (id) => seatPage(`document.querySelector('[data-id="${id}"]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
    const seatKind = () => seatPage(`(() => {
      const tip = document.querySelector('#__ts-seat-tip');
      const badge = document.querySelector('#__ts-seat-kind');
      return { badge: badge ? badge.parentElement.className + ': ' + badge.parentElement.textContent : '', tag: tip && tip.style.display !== 'none' ? tip.textContent : '' };
    })()`);
    // The computer's real pointer may cross the test window: only the test's own moves count here.
    await seatPage(`for (const type of ['mouseover', 'mousemove', 'mouseout']) addEventListener(type, (event) => { if (event.isTrusted) event.stopImmediatePropagation(); }, true)`);
    await seatPage('window.noCard = true');
    await pointAt('AAB');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await seatKind(), { badge: '', tag: 'Resale · Broker · $190.50' }, 'no seat details: the tag beside the seat');
    await seatPage('window.noCard = false');
    results.seatKinds = [];
    for (const id of ['AAB', 'AAC', 'STD', 'AAC', 'SOLD']) {
      await pointAt(id);
      await new Promise((resolve) => setTimeout(resolve, 500));
      results.seatKinds.push(await seatKind());
    }
    assert.deepEqual(results.seatKinds, [
      { badge: 'type: Verified Resale TicketBroker', tag: '' },
      { badge: 'type: Verified Resale TicketFan', tag: '' },
      { badge: '', tag: '' }, // a standard seat: the page's details already say so
      { badge: 'type: Verified Resale TicketFan', tag: '' },
      { badge: '', tag: '' }, // sold
    ]);
    assert.equal(await seatPage(`document.querySelector('#listing').textContent`), 'Verified Resale Ticket', 'a listing beside the map is not badged');
    // Seats drawn later (as the map is zoomed) are coloured too; a seat that sells loses its colour.
    await seatPage(`document.querySelector('#accept').click(); document.querySelector('[data-id="STD"]').dataset.statuses = 'is-sold'`);
    results.seatsLater = await waitFor(async () => { const seen = await seatColours(); return seen.STC?.[0] && !seen.STD[0] && { STC: seen.STC, STD: seen.STD }; }, 'later seats coloured');
    assert.deepEqual(results.seatsLater, { STC: green, STD: untouched });

    // Removing the key in Settings stops the automatic codes.
    await ui(`document.querySelector('#settings-open').click()`);
    await ui(`document.querySelector('#textchest-clear').click()`);
    await waitFor(async () => !(await ui('window.fleet.getTextChest()')).hasKey, 'the key removed from Settings');
    await ui(`document.querySelector('#settings-close').click()`);
    const inboxReads = textChestRequests.length;
    await openIn(loginTab, 'http://fleet-e2e.example/otp');
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(textChestRequests.length, inboxReads, 'no inbox is read once the key is removed');
    assert.equal(await loginTab.executeJavaScript(`document.querySelector('[name="code"]').value`), '');

    await ui(`document.querySelector('#profile-details [data-action="menu"]').click()`);
    await ui(`document.querySelector('#profile-menu button[data-action="edit"]').click()`);
    await ui(`document.querySelector('#panel').scrollTop = 0`);
    fs.writeFileSync(path.join(outDir, 'profile-editor.png'), (await win.webContents.capturePage()).toPNG());
    await ui(`(() => {
      document.querySelector('#editor-cards button[data-saved="0"]').click();
      document.querySelector('#profile-editor').elements.phone.value = '804-555-0199';
      document.querySelector('#profile-editor button[type="submit"]').click();
    })()`);
    const edited = await waitFor(async () => {
      const p = (await ui('window.fleet.listProfiles()')).find((x) => x.profile === 'Charlie');
      return p?.phone === '8045550199' && p;
    }, 'edited profile saved');
    assert.equal(edited.hasPassword, true, 'blank password field keeps the saved password');
    assert.equal(edited.cards.length, 0, 'removed card is gone');
    results.manualProfile = { hasPassword: edited.hasPassword, cards: edited.cards.length, phone: edited.phone };

    fs.writeFileSync(path.join(outDir, 'tools-panel.png'), (await win.webContents.capturePage()).toPNG());

    // Settings: opened from the ⋯ menu; the page view is hidden while it's open so it can't cover it.
    await ui(`document.querySelector('#settings-open').click()`);
    await waitFor(() => ui(`!document.querySelector('#settings-sheet').hidden`), 'settings open');
    const pageViews = () => win.contentView.children;
    await waitFor(() => pageViews().length > 0 && pageViews().every((v) => !v.getVisible()), 'page hidden behind settings');
    results.settings = await ui(`({
      version: document.querySelector('#app-version').textContent,
      state: document.querySelector('#update-state').textContent,
      checkDisabled: document.querySelector('#settings-check').disabled,
      notify: document.querySelector('#setting-notify').checked,
      autoDownload: document.querySelector('#setting-autodownload').checked,
    })`);
    assert.deepEqual(results.settings, {
      version: app.getVersion(), state: 'Updates are only available in the installed app.',
      checkDisabled: true, notify: true, autoDownload: true,
    });
    // The test window is hidden, which freezes CSS animations at their first frame; skip them for the captures.
    await ui(`document.head.append(Object.assign(document.createElement('style'), { textContent: '*{animation:none!important}' }))`);
    // A menu of its sections down the side.
    assert.deepEqual(await waitFor(() => ui(`[...document.querySelectorAll('#settings-nav button')].map((b) => b.textContent)`).then((v) => v.length && v), 'the Settings menu'),
      ['Updates', 'Browsing', 'SMS codes', 'Orders', 'Automatiq Sync', 'Order portal', 'Ticketmaster event pages', 'Appearance', 'Privacy']);
    await new Promise((resolve) => setTimeout(resolve, 400)); // let it draw before the picture
    fs.writeFileSync(path.join(outDir, 'settings.png'), (await win.webContents.capturePage()).toPNG());
    // TabSolo asks its own questions, over any dialog, and Cancel is a no.
    await ui(`window.asked = ask({ title: 'Delete Alpha?', text: 'This cannot be undone.', yes: 'Delete', danger: true }).then((v) => { window.answer = v; }); 0`);
    assert.equal(await ui(`(() => { const r = document.querySelector('.confirm-card').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('.confirm-card') !== null; })()`), true, 'the question sits over Settings');
    await new Promise((resolve) => setTimeout(resolve, 400)); // let it draw before the picture
    fs.writeFileSync(path.join(outDir, 'ask.png'), (await win.webContents.capturePage()).toPNG());
    await ui(`document.querySelector('#confirm-order-cancel').click()`);
    assert.deepEqual(await ui(`window.asked.then(() => [window.answer, document.querySelector('#confirm-order-sheet').hidden, document.querySelector('#settings-sheet').hidden])`), [false, true, false]);

    // Toggling a setting persists it.
    await ui(`document.querySelector('#setting-autodownload').click()`);
    await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).autoDownload === false; } catch { return false; }
    }, 'auto-download setting saved');

    // An update that's been downloaded shows "Restart & install" in Settings and in the banner.
    const downloaded = { version: app.getVersion(), supported: true, settings: { autoDownload: false, notifyUpdates: true }, status: { kind: 'downloaded', version: '9.9.9' }, lastChecked: Date.now() };
    win.webContents.send('update-status', downloaded);
    await waitFor(() => ui(`!document.querySelector('#settings-install').hidden && !document.querySelector('#update-banner').hidden`), 'update ready shown');
    assert.match(await ui(`document.querySelector('#update-text').textContent`), /9\.9\.9 is ready/);
    fs.writeFileSync(path.join(outDir, 'settings-update-ready.png'), (await win.webContents.capturePage()).toPNG());

    // Notifications off: no banner, Settings still shows the update.
    win.webContents.send('update-status', { ...downloaded, settings: { autoDownload: false, notifyUpdates: false } });
    await waitFor(() => ui(`document.querySelector('#update-banner').hidden && !document.querySelector('#settings-install').hidden`), 'banner muted');

    await ui(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(() => ui(`document.querySelector('#settings-sheet').hidden`), 'settings closed with Esc');
    await waitFor(() => pageViews().some((v) => v.getVisible()), 'page visible again');

    // Orders: without credentials the screen points to Settings.
    await ui(`document.querySelector('#orders-open').click()`);
    await waitFor(() => pageViews().every((v) => !v.getVisible()) && ui(`/Settings first/.test(document.querySelector('#orders-empty').textContent)`), 'orders asks for setup');
    await ui(`document.querySelector('#orders-empty button').click()`);
    await waitFor(() => ui(`!document.querySelector('#settings-sheet').hidden && document.querySelector('#orders-sheet').hidden`), 'settings opened from orders');
    // Save credentials and test them.
    await ui(`(() => {
      const f = document.querySelector('#sync-form').elements;
      f.companyId.value = '4242';
      f.apiToken.value = 'sync-test-token';
      document.querySelector('#sync-test').click();
    })()`);
    results.syncTest = await waitFor(() => ui(`(() => { const t = document.querySelector('#sync-status').textContent; return /Connected —/.test(t) && t; })()`), 'sync test passes');
    assert.equal(results.syncTest, 'Connected — 120 orders on your account.');
    const storedSync = fs.readFileSync(path.join(userData, 'sync.json'), 'utf8');
    assert.ok(!storedSync.includes('sync-test-token') && storedSync.includes('4242'), 'token is stored encrypted');
    assert.ok(!(await ui(`window.fleet.getSyncSettings().then(JSON.stringify)`)).includes('sync-test-token'), 'the window never gets the token');

    // The order portal: its address and key are typed in Settings; a wrong key is reported, the right one connects.
    assert.equal(await ui(`document.querySelector('#portal-form').closest('section').hidden`), false, 'order tools show in a development run');
    const portalStatus = (wanted) => waitFor(() => ui(`(() => { const t = document.querySelector('#portal-status').textContent; return ${wanted}.test(t) && t; })()`), `portal status ${wanted}`);
    const typePortal = (key) => ui(`(() => { const f = document.querySelector('#portal-form'); f.elements.url.value = ${JSON.stringify(process.env.TABSOLO_SYNC_URL)}; f.elements.key.value = ${JSON.stringify(key)}; document.querySelector('#portal-test').click(); })()`);
    await typePortal('wrong-key');
    await portalStatus('/rejected the key/');
    await typePortal('portal-e2e-key');
    await portalStatus('/Connected — the portal accepted the key/');
    const storedPortal = fs.readFileSync(path.join(userData, 'portal.json'), 'utf8');
    assert.ok(!storedPortal.includes('portal-e2e-key') && storedPortal.includes('127.0.0.1'), 'the portal key is stored encrypted');
    assert.ok(!(await ui(`window.fleet.getPortalSettings().then(JSON.stringify)`)).includes('portal-e2e-key'), 'the window never gets the portal key');
    assert.match((await ui(`window.fleet.savePortalSettings({ url: 'portal', key: 'k' })`)).error, /^That is not a web address/);
    await ui(`document.querySelector('#settings-close').click()`);

    // Nothing polls Sync in the background: orders are fetched only when the screen is opened.
    const requestsAfterSetup = syncRequests.length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(syncRequests.length, requestsAfterSetup, 'no background requests to Sync');

    // The Orders screen shows the orders that still need someone (invoiced and problem), newest first.
    SYNC_ORDERS.push({ ...SYNC_ORDERS[5], id: 99998, order_id: '799999998', status: 'problem', event_name: 'Hamilton' });
    SYNC_ORDERS.unshift({ ...SYNC_ORDERS[5], id: 99999, order_id: '799999999', status: 'invoiced', event_name: 'Bad Bunny', occurs_at: '2027-02-14T20:00:00', order_date: new Date().toISOString().slice(0, 19) });
    await ui(`document.querySelector('#orders-open').click()`);
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 5`), 'invoiced and problem orders only');
    assert.deepEqual(
      [syncRequests.at(-1).query.status, syncRequests.at(-1).query.limit, syncRequests.at(-1).query.order_by_direction],
      ['invoiced,pending,problem', '10', 'desc'],
    );
    assert.deepEqual(await ui(`[...document.querySelectorAll('#orders-table tbody tr')].map((row) => row.querySelector('.event strong').textContent + ':' + (row.querySelector('.status-pill')?.textContent ?? 'Invoiced'))`),
      ['Bad Bunny:Invoiced', 'Taylor Swift:Invoiced', 'Lakers vs Celtics:Invoiced', 'Taylor Swift:Invoiced', 'Hamilton:Problem']);
    assert.equal(await ui(`document.querySelector('#orders-table tbody tr .event strong').textContent`), 'Bad Bunny');
    // Taylor Swift's orders carry no listing tags: their Fan badge comes from the internal notes.
    assert.deepEqual(await ui(`[...document.querySelectorAll('#orders-table tbody tr')].map((row) => row.querySelector('.kind-badge')?.textContent ?? '')`), ['Broker', 'Fan', 'Broker', 'Fan', 'Broker'], 'inventory type from tags or notes');
    // A word in the notes never turns a standard ticket into a fan's; broker in the tags or the notes wins.
    assert.deepEqual(await ui(`[{ last_seen_inventory_tags: 'resale' }, { last_seen_inventory_tags: 'standard', last_seen_internal_notes: 'Fan club presale' }, { last_seen_inventory_tags: ['resale', 'fan inventory'], last_seen_internal_notes: 'BROKER' }, { inventory_tags: 'resale broker' }, {}].map((order) => inventoryKind(order)?.label ?? null)`),
      ['Fan', 'Standard', 'Broker', 'Broker', null]);
    // The portal was asked once for the whole page of orders, and its facts are on the order.
    assert.deepEqual(portalRequests.at(-1), { ids: '99999,9000,9001,9002,99998', key: 'portal-e2e-key' });
    // Confirm is offered as in the portal, and is off for an order flagged there.
    await waitFor(() => ui(`[...document.querySelectorAll('#orders-table tbody [data-confirm]')].map((b) => b.disabled).join()`).then((v) => v === 'false,false,true,false,false'), 'Confirm off for the flagged order');
    await ui(`document.head.append(Object.assign(document.createElement('style'), { textContent: '*{animation:none!important}' }))`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.writeFileSync(path.join(outDir, 'orders.png'), (await win.webContents.capturePage()).toPNG());

    // The whole row opens an order. One none of our profiles holds tickets to opens in the tab in front,
    // with no profile question, and stays pinned on the note over the tabs.
    const tabsBefore = await ui(`document.querySelectorAll('.tab').length`);
    const addressBefore = await ui(`document.querySelector('#address').value`);
    assert.deepEqual(await ui(`[...document.querySelectorAll('#orders-table tbody .holder-tag')].map((t) => t.closest('tr').dataset.id + ' ' + t.textContent)`), ['9001 as Bravo'], 'the profile an order opens as shows by its event');
    await ui(`document.querySelector('#orders-table tbody tr[data-id="99998"] .event').click()`);
    await waitFor(() => ui(`document.querySelector('#address').value === 'https://e2e.ticketmaster.com/event/2'`), 'the event page in the tab in front');
    assert.equal(await ui(`document.querySelector('#picker-search-context').hidden`), true, 'no profile question');
    assert.equal(await ui(`document.querySelectorAll('.tab').length`), tabsBefore);
    await waitFor(() => ui(`document.querySelector('#orders-sheet').hidden && !orderSection.hidden && orderSection.querySelector('.note-summary').textContent.startsWith('Hamilton')`), 'the order pinned on the note');
    await waitFor(() => ui(`[...orderSection.querySelectorAll('.pd-actions button')].map((b) => b.textContent).join()`).then((v) => v === 'Open event,⧉ Link,Confirm,↻'), 'Open event and the link on the note');
    assert.equal(await ui(`orderSection.querySelector('#order-unpin').hidden`), false);
    // Opening the order starts its clock.
    await waitFor(() => ui(`orderSection.querySelector('.order-clock')?.textContent.startsWith('⏱')`), 'the order clock running on the note');
    // It stays, page to page, until its × is pressed.
    await run('navigate', addressBefore);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await ui(`orderSection.querySelector('.note-summary').textContent.startsWith('Hamilton')`), true, 'the opened order stays pinned');
    // Open event goes back to it in the tab in front, not a new one.
    await ui(`orderSection.querySelector('[data-action="open-event"]').click()`);
    await waitFor(() => ui(`document.querySelector('#address').value === 'https://e2e.ticketmaster.com/event/2'`), 'the event again in the tab in front');
    assert.equal(await ui(`document.querySelectorAll('.tab').length`), tabsBefore);
    await ui(`orderSection.querySelector('#order-unpin').click()`);
    await waitFor(() => ui(`orderSection.hidden`), 'the pinned order closed');
    await run('navigate', addressBefore);
    await waitFor(() => ui(`document.querySelector('#address').value === ${JSON.stringify(addressBefore)}`), 'back where it was');
    // Bravo holds tickets in this order's section (says the portal): one click opens the event page the
    // portal knows, signed in as Bravo, with no profile question.
    await ui(`document.querySelector('#orders-open').click()`);
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 5`), 'orders once more');
    await ui(`document.querySelector('#orders-table tbody tr[data-id="9001"] .event').click()`);
    await waitFor(() => ui(`document.querySelectorAll('.tab').length === ${tabsBefore + 1}`), 'event tab opened');
    assert.equal(await ui(`document.querySelector('#picker-search-context').hidden`), true, 'no profile question when we hold the tickets');
    // The per-tab hover tooltip was removed; the selected tab's profile now shows in the picker label
    // and its URL in the address bar (see app.js renderProfilePanel / the #address binding).
    await waitFor(() => ui(`document.querySelector('.picker-label').textContent === 'Bravo'`), 'the event tab uses the profile holding the tickets');
    results.searchTab = await waitFor(() => ui(`document.querySelector('#address').value`), 'event tab url');
    assert.equal(results.searchTab, 'https://e2e.ticketmaster.com/event/1', 'the event page comes from the portal');
    results.searchNote = await waitFor(() => ui(`document.querySelector('#note').value`), 'order details in the tab note');
    assert.equal(results.searchNote, 'Lakers vs Celtics\nVenue: Crypto.com Arena\nDate: 2026-12-01 7:30 PM\nSec 112 · Row F · Qty 2\nOrder #700000001 (viagogo)');

    // The tab carries its order: a note over the page shows it at once, then adds the customer, who the
    // tickets go to, the seats and what the portal knows, without a click.
    const orderPanel = () => ui(`(() => {
      const section = orderSection;
      if (section.hidden) return null;
      return {
        title: section.querySelector('.note-summary').textContent,
        total: section.querySelector('#order-title .note-total')?.textContent ?? null,
        marketplace: section.querySelector('#order-rows .marketplace-pill')?.textContent ?? null,
        kind: section.querySelector('#order-rows .kind-badge')?.textContent ?? null,
        folded: section.querySelector('.note-seats').textContent,
        seats: [...section.querySelectorAll('.seat-chip')].map((chip) => chip.textContent),
        status: section.querySelector('.status-pill').textContent,
        issue: section.querySelector('.order-issue')?.textContent ?? null,
        rows: Object.fromEntries([...section.querySelectorAll('.pd-row')].map((row) => [row.querySelector('.pd-label').textContent, row.querySelector('.pd-value').value])),
      };
    })()`);
    results.orderPanel = await waitFor(async () => { const shown = await orderPanel(); return shown?.rows['4 tix'] && shown; }, 'the order in the side panel');
    // The note is a window of its own over the page, so the order takes no room from the profile in
    // the side panel. It is as tall as what it shows and folds down to its title.
    const note = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== win && w.getParentWindow() === win && w.isVisible()), 'the order note floats over the window');
    assert.equal(await ui(`orderSection.ownerDocument !== document && !document.querySelector('#order-section')`), true, 'the order is on the note, not in the side panel');
    // As tall as what it shows, or 80% of the window when that is shorter: the note then scrolls inside.
    const [, noteOpen] = note.getContentSize();
    const wanted = await ui(`Math.ceil(orderSection.querySelector('.note-head').getBoundingClientRect().height + orderSection.querySelector('#order-rows').scrollHeight)`);
    assert.ok(noteOpen > 200 && Math.abs(noteOpen - Math.min(wanted, Math.round(win.getContentSize()[1] * 0.8))) <= 1, `note height ${noteOpen} for ${wanted} of content`);
    assert.equal(await ui(`orderSection.querySelector('.note-seats').offsetHeight`), 0, 'open, the seats are the big chips, not a line in the title');
    await ui(`orderSection.querySelector('#order-fold').click()`);
    await waitFor(() => note.getContentSize()[1] < 70, 'the folded note is only its title');
    assert.ok(await ui(`orderSection.querySelector('.note-seats').offsetHeight`) > 0, 'folded, the title still says the seats');
    fs.writeFileSync(path.join(outDir, 'order-note-folded.png'), (await note.webContents.capturePage()).toPNG());
    await ui(`orderSection.querySelector('#order-fold').click()`);
    await waitFor(() => note.getContentSize()[1] === noteOpen, 'the note opened again');
    // A dialog covers the tab, so its note steps aside with it and comes back after.
    await ui(`document.querySelector('#settings-open').click()`);
    await waitFor(() => !note.isVisible(), 'no note over Settings');
    await ui(`document.querySelector('#settings-close').click()`);
    await waitFor(() => note.isVisible(), 'the note back over the page');
    fs.writeFileSync(path.join(outDir, 'order-note.png'), (await note.webContents.capturePage()).toPNG());
    assert.deepEqual(results.orderPanel, {
      title: 'Lakers vs Celtics', total: '$241.00', marketplace: 'Viagogo', kind: 'Broker', folded: 'Sec 112 · Row F · Seats 5, 6 · Qty 2 · Broker', seats: ['Sec112', 'RowF', 'Seats5, 6', 'Qty2'],
      status: 'Invoiced', issue: 'Flagged: Seats split across rows. Clear the flag in the portal to confirm.',
      rows: {
        'Order #': '700000001', 'Send to': 'buyer@example.com',
        '6 tix': 'stranger@example.com', '4 tix': 'bob@example.com',
      },
    });
    // The order on the note was looked up in the portal (lists ask for the page of orders alongside).
    assert.ok(portalRequests.some((r) => r.ids.split(',').includes('9001') && r.key === 'portal-e2e-key'), JSON.stringify(portalRequests.slice(-3)));
    fs.writeFileSync(path.join(outDir, 'order-panel.png'), (await win.webContents.capturePage()).toPNG());
    assert.equal(await ui(`orderSection.querySelector('[data-action="confirm-order"]').disabled`), true, 'a flagged order cannot be confirmed from the note either');
    // It keeps itself current: a status change in Automatiq shows up by itself.
    SYNC_ORDERS.find((o) => o.id === 9001).status = 'problem';
    await waitFor(async () => (await orderPanel())?.status === 'Problem', 'the new status without a click', 40000);
    SYNC_ORDERS.find((o) => o.id === 9001).status = 'invoiced';
    // Wherever the tab has wandered, the panel's Open event brings it back to the event page.
    await run('navigate', 'http://fleet-e2e.example/login');
    await waitFor(() => ui(`document.querySelector('#address').value.endsWith('/login')`), 'the order tab elsewhere');
    await ui(`orderSection.querySelector('[data-action="open-event"]').click()`);
    await waitFor(() => ui(`document.querySelector('#address').value === 'https://e2e.ticketmaster.com/event/1'`), 'the event page from the portal');
    assert.match((await orderPanel()).title, /^Lakers vs Celtics/, 'the order stays with the tab as it moves on');

    // A second order opened while the first is still on screen gets a note of its own beside it: the
    // first stays where it is, and each note's × closes only its own order.
    const notesShown = () => BrowserWindow.getAllWindows().filter((w) => w !== win && w.getParentWindow() === win && w.isVisible());
    await ui(`document.querySelector('#orders-open').click()`);
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 5`), 'orders for a second note');
    await ui(`document.querySelector('#orders-table tbody tr[data-id="99998"] .event').click()`);
    await waitFor(() => notesShown().length === 2, 'two order notes on screen');
    assert.deepEqual(await ui(`noteSlots.map((slot) => slot.section.querySelector('.note-summary').title)`), ['Order #700000001', 'Order #799999998'], 'each order on a note of its own');
    const second = notesShown().find((w) => w !== note);
    assert.ok(note.isVisible() && second.getPosition()[0] + second.getSize()[0] <= note.getPosition()[0], 'the second note sits beside the first, not over it');
    fs.writeFileSync(path.join(outDir, 'order-notes-two.png'), (await second.webContents.capturePage()).toPNG());
    // The seat finder with two orders open that share an arena, an hour and Sec 112 Row F: on each
    // event's page it looks for that event's order, never the other. It only runs on Ticketmaster's www
    // addresses (this test's proxy sends those to the stand-in seat map too), so two orders are pinned for it.
    const sameSeats = [1, 2].map((n) => ({ ...SYNC_ORDERS[5], id: 99980 + n, order_id: `70009998${n}`, event_url: `https://www.ticketmaster.com/event/E2E${n}` }));
    await ui(`window.fleet.pinOrder(${JSON.stringify(sameSeats)})`);
    for (const n of [1, 2, 1]) {
      await run('navigate', `https://www.ticketmaster.com/event/E2E${n}`);
      await waitFor(async () => (await ui('seatStatus?.orderId')) === sameSeats[n - 1].order_id, `on event ${n}, the seat finder looks for order ${n}`);
    }
    await ui(`pinSent = ''; sendPinnedOrders()`); // back to the orders on the notes
    await ui(`noteSlots[1].section.querySelector('#order-unpin').click()`);
    await waitFor(() => notesShown().length === 1 && note.isVisible(), 'closing the second note leaves the first');
    assert.match((await orderPanel()).title, /^Lakers vs Celtics/, 'the first order is still on its note');

    await run('closeTab');
    // Opened from the Orders page, the order is pinned: it stays on the note over the other tabs until its × is pressed.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(note.isVisible(), 'the pinned order outlives its tab');
    await ui(`orderSection.querySelector('#order-unpin').click()`);
    await waitFor(() => !note.isVisible(), 'a tab without an order has no note');

    // Confirm, as in the portal: it asks first, tells Automatiq, and the confirmed order leaves the list.
    await ui(`document.querySelector('#orders-open').click()`);
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 5`), 'orders before confirming');
    const clickConfirm = () => ui(`document.querySelector('#orders-table tbody [data-confirm="9002"]').click()`);
    const confirmSheet = () => ui(`[document.querySelector('#confirm-order-sheet').hidden, document.querySelector('#confirm-order-yes').disabled]`);
    // One click asks in a window of its own; a double-click can't also say yes.
    await clickConfirm();
    await clickConfirm();
    assert.deepEqual(await confirmSheet(), [false, true]);
    assert.equal(await ui(`document.querySelector('#confirm-order-title').textContent`), 'Confirm order #700000002?');
    assert.match(await ui(`document.querySelector('#confirm-order-facts').textContent + ' ' + document.querySelector('#confirm-order-text').textContent`), /Taylor Swift[\s\S]*Sec 112 · Row F · Seats 5–6[\s\S]*cannot be undone here/);
    assert.equal(await ui(`document.activeElement.id`), 'confirm-order-cancel', 'Cancel is the safe default');
    await new Promise((resolve) => setTimeout(resolve, 300)); // let it draw before the picture
    fs.writeFileSync(path.join(outDir, 'confirm-order.png'), (await win.webContents.capturePage()).toPNG());
    await ui(`document.querySelector('#confirm-order-yes').click()`);
    assert.equal((await confirmSheet())[0], false, 'Confirm order does nothing while it is still off');
    await ui(`document.querySelector('#confirm-order-cancel').click()`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await ui(`document.querySelector('#confirm-order-sheet').hidden`), true);
    assert.equal(SYNC_ORDERS.find((o) => o.id === 9002).status, 'invoiced', 'Cancel confirms nothing');
    await clickConfirm();
    await waitFor(async () => (await confirmSheet()).join() === 'false,false', 'Confirm order on');
    await ui(`document.querySelector('#confirm-order-yes').click()`);
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 4`), 'the confirmed order leaves the list');
    assert.equal(SYNC_ORDERS.find((o) => o.id === 9002).status, 'confirmed');
    await waitFor(() => ui(`orderTimes.get('9002')?.doneAt > 0`), 'a confirmed order is done: its clock stops');
    assert.deepEqual(syncRequests.filter((r) => r.path.endsWith('/confirm')).map((r) => [r.path, r.company, r.token]), [['/sync/api/orders/9002/confirm', '4242', 'sync-test-token']]);
    await ui(`document.querySelector('#orders-close').click()`);
    await waitFor(() => pageViews().some((v) => v.getVisible()), 'page visible after orders');

    // The Orders page kept as a tab: Settings turns it on, and from then main asks Automatiq every few seconds.
    await ui(`window.alarms = 0; window.AudioContext = class { constructor() { window.alarms += 1; } }; 0`);
    assert.equal(await ui(`document.querySelector('#orders-tab').hidden`), true, 'no Orders tab until it is turned on');
    await ui(`document.querySelector('#setting-orders-page').click()`);
    await waitFor(() => ui(`!document.querySelector('#orders-tab').hidden && document.querySelector('#orders-count').textContent === '4'`), 'the Orders tab with its count');
    // Wait for its first live answer: the orders already waiting then are not news.
    await waitFor(() => ui(`document.querySelector('#orders-live').textContent.startsWith('● Live')`), 'the first live answer');
    assert.equal(syncRequests.at(-1).query.status, 'invoiced,pending,problem');
    // Orders already waiting when it starts are not news.
    assert.deepEqual(await ui(`[window.alarms, document.querySelector('#orders-tab').classList.contains('attention')]`), [0, false]);
    // A new sale: the count, the alarm and the tab's pulse, with no click.
    SYNC_ORDERS.unshift({ ...SYNC_ORDERS[5], id: 99997, order_id: '799999997', status: 'invoiced', event_name: 'Coldplay', order_date: new Date().toISOString().slice(0, 19) });
    await waitFor(() => ui(`document.querySelector('#orders-count').textContent === '5'`), 'the new order counted by itself', 25000);
    assert.deepEqual(await ui(`[window.alarms, document.querySelector('#orders-tab').classList.contains('attention'), document.querySelector('#order-ack').hidden, document.querySelector('#order-ack-text').textContent]`),
      [1, true, false, 'New order #799999997: Coldplay · Sec 112 · Qty 2']);
    assert.deepEqual(notifications.at(-1), { title: 'New order #799999997', body: 'Coldplay · Sec 112 · Qty 2' });
    assert.deepEqual(await ui(`[...document.querySelectorAll('#order-ack button')].map((b) => b.textContent)`), ['Open event', 'Open orders', 'Acknowledge'], 'the alarm offers the event itself, the Orders page, or silence');
    assert.equal(await ui(`document.querySelector('#orders-open').hidden`), true, 'the tab replaces the toolbar button');
    // Nobody has acknowledged it, so it rings again.
    await waitFor(() => ui(`window.alarms === 2`), 'the alarm repeating until acknowledged', 25000);
    // Its page opens under the tab strip, already current, and the tabs stay in reach.
    await ui(`document.querySelector('#orders-tab').click()`);
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 5`), 'the Orders page from its tab');
    assert.deepEqual(await ui(`(() => {
      const tab = document.querySelector('#orders-tab');
      const top = document.querySelector('#orders-sheet').getBoundingClientRect().top;
      // The alarm's bar stays in reach on the page: under the tabs, with the page starting below it.
      const bar = document.querySelector('#order-ack').getBoundingClientRect();
      return [document.querySelector('#orders-table tbody tr .event strong').textContent, tab.getAttribute('aria-selected'), tab.classList.contains('attention'),
        bar.height > 0 && Math.abs(bar.top - document.querySelector('#tab-strip').getBoundingClientRect().bottom) < 1 && Math.abs(top - bar.bottom) < 1];
    })()`), ['Coldplay', 'true', false, true]);
    const alarmRows = () => ui(`[...document.querySelectorAll('#orders-table tbody tr.alarm .event strong')].map((cell) => cell.textContent)`);
    assert.deepEqual(await alarmRows(), ['Coldplay'], 'the order the alarm is for stands out in the list');
    // By keyboard: ↓ twice lands on the second order.
    await ui(`for (const key of ['ArrowDown', 'ArrowDown']) document.dispatchEvent(new KeyboardEvent('keydown', { key }))`);
    assert.equal(await ui(`document.querySelector('#orders-table tbody tr.kb-focus .event strong').textContent`), await ui(`document.querySelectorAll('#orders-table tbody tr')[1].querySelector('.event strong').textContent`));
    await new Promise((resolve) => setTimeout(resolve, 300)); // let the page paint before its picture
    fs.writeFileSync(path.join(outDir, 'orders-page.png'), (await win.webContents.capturePage()).toPNG());
    // Opening the page does not silence it: only Acknowledge does.
    await ui(`document.querySelector('#order-ack-btn').click()`);
    const rungAtAck = await ui('window.alarms');
    assert.equal(await ui(`document.querySelector('#order-ack').hidden`), true);
    assert.deepEqual(await alarmRows(), [], 'acknowledged, it is a row like the others');
    assert.equal(await ui(`Math.abs(document.querySelector('#orders-sheet').getBoundingClientRect().top - document.querySelector('#tab-strip').getBoundingClientRect().bottom) < 1`), true, 'the page moves back up under the tabs');
    // Live while it is open: an order that stops needing anyone leaves by itself.
    SYNC_ORDERS.find((o) => o.id === 99997).status = 'confirmed';
    await waitFor(() => ui(`document.querySelectorAll('#orders-table tbody tr').length === 4`), 'the list following Automatiq by itself', 25000);
    assert.match(await ui(`document.querySelector('#orders-live').textContent`), /^● Live · \d/);
    // An order whose event page is known offers its link to copy. What main writes is caught here
    // instead of read back: a sandboxed test run has no clipboard, and yours is left alone.
    assert.equal(await ui(`document.querySelectorAll('#orders-table tbody [data-copy-link]').length`), 2);
    const copied = [];
    const { writeText } = clipboard;
    clipboard.writeText = (text) => { copied.push(text); };
    await ui(`document.querySelector('#orders-table tbody [data-copy-link]').click()`);
    await waitFor(() => copied.length, 'the event link copied');
    clipboard.writeText = writeText;
    assert.deepEqual(copied, ['https://e2e.ticketmaster.com/event/1']);
    assert.equal(await ui(`document.querySelector('#orders-table tbody [data-copy-link]').textContent`), '✓ Copied');
    // Going to a tab leaves the page; its tab stays in the strip.
    await ui(`document.querySelector('#tabs .tab[aria-selected="true"]').click()`);
    await waitFor(() => pageViews().some((v) => v.getVisible()), 'a tab click leaves the Orders page');
    assert.deepEqual(await ui(`[document.querySelector('#orders-sheet').hidden, document.querySelector('#orders-tab').hidden]`), [true, false]);
    // The alarm has its own switch: off, a new order still shows on the tab but makes no sound.
    await ui(`document.querySelector('#setting-order-alarm').click()`);
    await waitFor(() => ui(`window.fleet.getUpdateInfo().then((info) => info.settings.orderAlarm === false)`), 'the alarm switched off');
    SYNC_ORDERS.unshift({ ...SYNC_ORDERS[5], id: 99995, order_id: '799999995', status: 'invoiced', event_name: 'Drake' }, { ...SYNC_ORDERS[5], id: 99996, order_id: '799999996', status: 'problem', event_name: 'Adele' });
    await waitFor(() => ui(`document.querySelector('#orders-tab').classList.contains('attention')`), 'a new order with the alarm off', 25000);
    assert.equal(await ui('window.alarms'), rungAtAck, 'Acknowledge stopped the alarm, and it makes no sound when switched off');
    assert.equal(await ui(`document.querySelector('#order-ack').hidden`), false, 'the new order still needs acknowledging');
    // Two came at once: each has its own button on the bar, and one click goes from the alarm to that
    // order's event, with the order on a note. That answers its alarm; the other order's stays.
    assert.deepEqual(await ui(`[...document.querySelectorAll('#order-ack-events button')].map((b) => b.textContent)`), ['Open #799999995', 'Open #799999996']);
    fs.writeFileSync(path.join(outDir, 'order-alarm.png'), (await win.webContents.capturePage()).toPNG());
    await ui(`document.querySelectorAll('#order-ack-events button')[1].click()`);
    await waitFor(() => ui(`document.querySelector('#address').value === 'https://www.ticketmaster.com/search?q=Adele'`), 'the new order\'s event from the alarm, in one click');
    assert.deepEqual(await ui(`[noteSlots.filter((slot) => slot.order).map((slot) => slot.section.querySelector('.note-summary').textContent), document.querySelector('#order-ack-text').textContent, [...document.querySelectorAll('#order-ack-events button')].map((b) => b.textContent)]`),
      [['Adele'], 'New order #799999995: Drake · Sec 112 · Qty 2', ['Open event']]);
    await ui(`noteSlots.find((slot) => slot.order).section.querySelector('#order-unpin').click()`);
    await ui(`document.querySelector('#order-ack-btn').click()`);
    assert.equal(await ui(`document.querySelector('#order-ack').hidden`), true);
    await ui(`document.querySelector('#order-alarm-test').click()`);
    assert.equal(await ui('window.alarms'), rungAtAck + 1, 'the Settings button sounds the alarm to try it');
    await waitFor(() => notifications.at(-1).title === 'TabSolo order alarm', 'the test notification');
    // Turned off, the tab goes and so does the polling.
    SYNC_ORDERS.splice(0, 3);
    await ui(`document.querySelector('#setting-orders-page').click()`);
    await waitFor(() => ui(`document.querySelector('#orders-tab').hidden`), 'the Orders tab gone');
    await new Promise((resolve) => setTimeout(resolve, 800));
    const requestsAfterOff = syncRequests.length;
    await new Promise((resolve) => setTimeout(resolve, 11000));
    assert.equal(syncRequests.length, requestsAfterOff, 'no polling once the Orders page is off');

    // Home: back to the start page (this tab's profile has no homepage).
    await run('navigate', 'http://fleet-e2e.example/login');
    await waitFor(() => ui(`document.querySelector('#address').value.endsWith('/login')`), 'on another page');
    await ui(`document.querySelector('[data-cmd="home"]').click()`);
    await waitFor(() => ui(`document.querySelector('#address').value === 'http://fleet-e2e.example/'`), 'home goes to the start page');

    // + opens the next account that has no tab yet, one tab each, and nothing once they all have one.
    await ui(`(() => { const s = document.querySelector('#profile-search'); s.value = ''; s.dispatchEvent(new Event('input')); })()`);
    const accounts = () => ui(`({ open: state.tabs.map((t) => t.profileId), group: profiles.filter((p) => groupOf(p) === state.activeGroup).map((p) => p.id) })`);
    const atFirst = await accounts();
    const unused = atFirst.group.filter((id) => !atFirst.open.includes(id));
    assert.ok(unused.length > 0, `an account without a tab, to try + with: ${JSON.stringify(atFirst)}`);
    const added = [];
    for (const id of unused) {
      const tabId = await ui(`window.fleet.invoke('newTab')`);
      added.push(tabId);
      await waitFor(() => ui(`state.tabs.find((t) => t.id === ${JSON.stringify(tabId)})?.profileId === ${JSON.stringify(id)}`), 'the new tab has the next unused account');
    }
    // An account marked as locked is labelled, and + no longer picks it.
    const lockedId = unused.at(-1);
    await ui(`window.fleet.command('selectTab', ${JSON.stringify(added.at(-1))})`);
    await ui(`window.fleet.command('lockAccount', undefined, { profileId: ${JSON.stringify(lockedId)}, locked: true })`);
    await waitFor(() => ui(`state.selectedId === ${JSON.stringify(added.at(-1))} && !document.querySelector('#locked-bar').hidden && /^Locked/.test(document.querySelector('.tab[data-id="${added.at(-1)}"] .profile-tag').textContent)`), 'the locked account is shown as locked');
    await ui(`setPanelOpen(true); togglePicker(true)`);
    await waitFor(() => ui(`Boolean(document.querySelector('#profile-results li[data-id="${lockedId}"] .account-status.s-locked'))`), 'locked in the list');
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.writeFileSync(path.join(outDir, 'locked-account.png'), (await win.webContents.capturePage()).toPNG());
    const cut = await ui(`(() => { const name = document.querySelector('#profile-results li[data-id="${lockedId}"] strong'); return { box: name.clientWidth, text: name.scrollWidth, tags: [...name.children].map((c) => [c.textContent, Math.round(c.getBoundingClientRect().width)]) }; })()`);
    assert.ok(cut.text <= cut.box, `the labels fit in the list: ${JSON.stringify(cut)}`);
    await ui(`togglePicker(false)`);
    assert.ok(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'locked-accounts.json'), 'utf8'))[lockedId], 'the mark is kept on disk');
    await ui(`window.fleet.command('closeTab', ${JSON.stringify(added.pop())})`);
    await waitFor(() => ui(`!state.tabs.some((t) => t.profileId === ${JSON.stringify(lockedId)})`), 'its tab closed');
    assert.equal(await ui(`window.fleet.invoke('newTab')`), null, 'a new tab skips the locked account');
    // With no account free, a tab without an account still opens: its own session, on a proxy from the pool.
    const beforePlain = JSON.stringify(await ui(`state.tabs.map((t) => t.id)`));
    assert.equal(await ui(`document.querySelector('#new-plain-tab').hidden`), false, 'the "+ No profile" button shows while there are accounts');
    await ui(`document.querySelector('#new-plain-tab').click()`);
    const plainId = await waitFor(() => ui(`state.tabs.find((t) => !${beforePlain}.includes(t.id))?.id`), 'the "+ No profile" button opens a tab');
    const plainTab = await waitFor(async () => { const tab = await ui(`state.tabs.find((t) => t.id === ${JSON.stringify(plainId)})`); return tab?.title.startsWith('u-') && tab; }, 'the tab without an account loaded through a pool proxy');
    assert.equal(plainTab.profileId, null, 'it carries no account');
    assert.ok(!(await ui(`state.tabs.filter((t) => t.id !== ${JSON.stringify(plainId)}).map((t) => t.title)`)).includes(plainTab.title), 'on a proxy session of its own');
    await ui(`window.fleet.command('closeTab', ${JSON.stringify(plainId)})`);
    await waitFor(() => ui(`!state.tabs.some((t) => t.id === ${JSON.stringify(plainId)})`), 'the tab without an account closed');
    await ui(`window.fleet.command('lockAccount', undefined, { profileId: ${JSON.stringify(lockedId)}, locked: false })`);
    await waitFor(() => ui(`!state.lockedAccounts[${JSON.stringify(lockedId)}]`), 'the mark is removed');
    added.push(await ui(`window.fleet.invoke('newTab')`));
    await waitFor(() => ui(`state.tabs.find((t) => t.id === ${JSON.stringify(added.at(-1))})?.profileId === ${JSON.stringify(lockedId)}`), 'the account is used again');
    // The site's ID check page marks the account by itself, and the page sees nothing of it being read.
    const lockTab = added.at(-1);
    await ui(`window.fleet.command('selectTab', ${JSON.stringify(lockTab)})`);
    await ui(`window.fleet.command('navigate', ${JSON.stringify(lockTab)}, 'https://e2e.ticketmaster.com/id-check')`);
    await waitFor(() => ui(`state.lockedAccounts[${JSON.stringify(lockedId)}]?.reason === 'ID check' && /ID check/.test(document.querySelector('#locked-text').textContent)`), 'the ID check page marks the account');
    const idPage = webContents.getAllWebContents().find((c) => c.getURL() === 'https://e2e.ticketmaster.com/id-check');
    const noticed = await idPage.executeJavaScript('({ seen: window.seen, added: window.newNames() })');
    results.idCheckPageSaw = noticed;
    assert.deepEqual(noticed.seen, [], 'the page did not notice being read');
    assert.deepEqual(await ui('Object.keys(state.lockedAccounts)'), [lockedId], 'only that account');
    await ui(`document.documentElement.dataset.theme = 'dark'; setPanelOpen(true)`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.writeFileSync(path.join(outDir, 'dark.png'), (await win.webContents.capturePage()).toPNG());
    await ui(`document.documentElement.dataset.theme = 'system'`);
    await ui(`document.querySelector('#locked-clear').click()`);
    await waitFor(() => ui(`document.querySelector('#locked-bar').hidden`), 'cleared from the bar');
    await idPage.executeJavaScript(`history.replaceState(null, '', location.href)`);
    await new Promise((resolve) => setTimeout(resolve, 3200));
    assert.equal(await ui(`document.querySelector('#locked-bar').hidden`), true, 'the same page does not mark it again');
    await ui(`window.fleet.command('navigate', ${JSON.stringify(lockTab)}, 'http://fleet-e2e.example/')`);
    const full = (await accounts()).open.length;
    await ui(`document.querySelector('#new-tab').click()`);
    await waitFor(() => ui(`/already has a tab open/.test(document.querySelector('#notice').textContent)`), 'told that every account is open');
    assert.equal(await ui(`window.fleet.invoke('openURLs', undefined, ['http://fleet-e2e.example/a'])`), 0, 'pasted links open no tab without an account either');
    assert.equal((await accounts()).open.length, full, 'no tab without an account');
    assert.ok(added.includes(await ui(`window.fleet.invoke('newTab', undefined, { profileId: ${JSON.stringify(unused[0])} })`)), 'asking for an open account goes to its tab');
    for (const tabId of added.slice(0, -1)) await ui(`window.fleet.command('closeTab', ${JSON.stringify(tabId)})`);
    await ui(`window.fleet.command('selectTab', ${JSON.stringify(added.at(-1))})`);
    await waitFor(() => ui(`state.selectedId === ${JSON.stringify(added.at(-1))}`), 'the last new tab in front');
    fs.writeFileSync(path.join(outDir, 'new-tab-picker.png'), (await win.webContents.capturePage()).toPNG());

    // Picking an account with a homepage: the homepage loads only once the account's proxy is in place,
    // and the tab's previous page doesn't replace it afterwards.
    const deltaCSV = [
      'Profile,Name,Email,Proxy,URL,Group,TimeZone',
      `Delta,Dee Fox,dee@example.com,127.0.0.1:${proxyPort}:profile-delta:pw,http://fleet-e2e.example/home-delta,East,America/Denver`,
    ].join('\n');
    await ui(`window.fleet.importProfilesText(${JSON.stringify(deltaCSV)})`);
    await waitFor(() => ui(`window.fleet.listProfiles().then((l) => l.some((p) => p.profile === 'Delta'))`), 'delta imported');
    await ui(`(() => { const s = document.querySelector('#profile-search'); s.value = 'delta'; s.dispatchEvent(new Event('input')); })()`);
    await waitFor(() => ui(`document.querySelectorAll('#profile-results li[data-id]').length === 1`), 'delta in picker');
    await ui(`document.querySelector('#profile-results li[data-id]').click()`);
    await waitFor(() => ui(`document.querySelector('#address').value === 'http://fleet-e2e.example/home-delta'`), 'homepage opened');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await ui(`document.querySelector('#address').value`), 'http://fleet-e2e.example/home-delta', 'the old page does not replace the homepage');
    const homeHits = requests.filter((r) => r.path === '/home-delta');
    const deltaUser = homeHits[0]?.user;
    assert.ok(deltaUser?.startsWith('u-us-') && deltaUser !== alphaUser && homeHits.every((r) => r.user === deltaUser),
      `homepage only through Delta's pinned pool proxy: ${JSON.stringify(homeHits)}`);

    // The clock: each page follows its own proxy, not this computer's timezone and not one zone shared
    // by every tab. An account's own timezone (Delta's) wins over the one looked up for its proxy's IP
    // (America/Chicago). The panel shows that zone and stays quiet when the page clock matches it.
    const deltaZone = 'America/Denver';
    const computerZone = await win.webContents.executeJavaScript('Intl.DateTimeFormat().resolvedOptions().timeZone');
    const zonePage = await waitFor(() => pageViews().find((v) => v.getVisible())?.webContents, 'visible page');
    assert.equal(await zonePage.executeJavaScript('window.firstZone'), deltaZone, 'the page clock follows the proxy, not this computer');
    await waitFor(() => ui(`[...document.querySelectorAll('#profile-details .pd-row')].some((r) => r.textContent.includes('Timezone') && r.querySelector('input').value === ${JSON.stringify(deltaZone)})`), "Delta's timezone in the panel");
    assert.equal(await ui(`Boolean(document.querySelector('#profile-details .pd-warning'))`), false, 'page clock matches the proxy: no warning');
    assert.ok(tzLookups.includes(deltaUser), "looked up through the tab's own proxy");
    const lookupsBefore = tzLookups.length;
    await run('reload');
    await waitFor(() => !zonePage.isLoading(), 'reloaded');
    assert.equal(tzLookups.length, lookupsBefore, 'cached per proxy');
    assert.equal(await zonePage.executeJavaScript('Intl.DateTimeFormat().resolvedOptions().timeZone'), deltaZone, 'reload keeps the proxy clock');
    await ui(`window.fleet.saveSettings({ matchProxyTimezone: false })`);
    await waitFor(() => zonePage.executeJavaScript(`Intl.DateTimeFormat().resolvedOptions().timeZone === ${JSON.stringify(computerZone)}`), "turning it off uses this computer's clock");
    await ui(`window.fleet.saveSettings({ matchProxyTimezone: true })`);
    await waitFor(() => zonePage.executeJavaScript(`Intl.DateTimeFormat().resolvedOptions().timeZone === ${JSON.stringify(deltaZone)}`), 'turning it on follows the proxy again');

    // Fill & next fills the form and presses its Continue button.
    await run('navigate', 'http://fleet-e2e.example/signin');
    const signin = await waitFor(async () => {
      const v = pageViews().find((view) => view.getVisible())?.webContents;
      return v && !v.isLoading() && v.getURL().endsWith('/signin') && v;
    }, 'sign-in page');
    // A sign-in page is a page like any other: same identity and proxy clock, through the same debugger.
    assert.equal(signin.debugger.isAttached(), true, 'a sign-in page keeps the page debugger');
    assert.equal(await signin.executeJavaScript('Intl.DateTimeFormat().resolvedOptions().timeZone'), deltaZone, 'a sign-in page follows the proxy clock');
    assert.equal(await ui(`Boolean(document.querySelector('#profile-details .pd-warning'))`), false, 'no clock warning on a sign-in page');
    results.fillNext = await ui(`window.fleet.invoke('autofillSubmit', undefined, 0)`);
    assert.equal(results.fillNext.submitted, 'Continue', JSON.stringify(results.fillNext));
    await waitFor(() => signin.executeJavaScript('window.clicks.length === 1'), 'button clicked');
    // A site must see a person: a real click at a real spot, after the pointer moved there.
    const press = await signin.executeJavaScript('({ ...window.clicks[0], moves: window.moves })');
    assert.ok(press.trusted && press.x > 0 && press.y > 0 && press.moves > 0, `button pressed with real input: ${JSON.stringify(press)}`);

    // Popups: web pages open as tabs, local files never do.
    const page = signin;
    const tabsBeforePopups = await ui(`document.querySelectorAll('.tab').length`);
    await page.executeJavaScript(`window.open('file:///etc/hosts'); window.open('chrome://settings')`, true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await ui(`document.querySelectorAll('.tab').length`), tabsBeforePopups, 'file: popups are refused');
    await page.executeJavaScript(`window.open('http://fleet-e2e.example/popup'); 0`, true); // a Window can't be returned to the test
    await waitFor(() => ui(`document.querySelectorAll('.tab').length === ${tabsBeforePopups + 1}`), 'web popup opens as a tab');
    const popup = await waitFor(() => pageViews().map((v) => v.webContents).find((wc) => wc.getURL().endsWith('/popup') && !wc.isLoading()), 'popup page');
    assert.equal(await popup.executeJavaScript('window.opener !== null'), true, 'the popup can talk to the page that opened it');
    assert.equal(popup.session, page.session, 'popup stays in its opener session');
    assert.equal(await popup.executeJavaScript('document.cookie'), await page.executeJavaScript('document.cookie'), 'popup retains login cookies');
    assert.equal(requests.findLast((r) => r.path === '/popup').user, deltaUser, 'popup uses the opener proxy');
    const popupPreferences = popup.getLastWebPreferences();
    assert.equal(popupPreferences.sandbox, true, 'popup remains sandboxed');
    assert.equal(popupPreferences.contextIsolation, true, 'popup keeps context isolation');
    assert.equal(popupPreferences.nodeIntegration, false, 'popup cannot access Node');
    await run('closeTab');

    // A page that closes itself (a pay or sign-in popup, once it is done) takes its tab with it.
    await page.executeJavaScript(`window.open('http://fleet-e2e.example/popup'); 0`, true);
    await waitFor(() => ui(`document.querySelectorAll('.tab').length === ${tabsBeforePopups + 1}`), 'second popup opens as a tab');
    const closing = await waitFor(() => pageViews().map((v) => v.webContents).find((wc) => wc?.getURL().endsWith('/popup') && !wc.isLoading()), 'second popup page');
    closing.executeJavaScript('window.close()', true).catch(() => {}); // the page is gone before it can answer
    await waitFor(() => closing.isDestroyed(), 'the popup page closes itself');
    await waitFor(() => ui(`document.querySelectorAll('.tab').length === ${tabsBeforePopups}`), 'a page that closes itself closes its tab');

    // Native APIs apply on reload without replacing the account session or its proxy.
    const nativePixels = `(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 4;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 4, 4);
      return [...ctx.getImageData(0, 0, 4, 4).data];
    })()`;
    const redPixels = Array.from({ length: 16 }, () => [255, 0, 0, 255]).flat();
    assert.notDeepEqual(await signin.executeJavaScript(nativePixels), redPixels, `existing API modifications remain the default: ${await signin.executeJavaScript(`JSON.stringify([location.href, typeof window.chrome.csi, Function.prototype.toString.call(CanvasRenderingContext2D.prototype.fillRect), navigator.languages])`)}`);
    const cookieBeforeNative = await signin.executeJavaScript('document.cookie');
    const proxyBeforeNative = requests.at(-1).user;
    await ui(`document.querySelector('#settings-open').click()`);
    await ui(`document.querySelector('#setting-native-apis').click()`);
    await waitFor(() => ui(`window.fleet.getUpdateInfo().then((info) => info.settings.nativePageAPIs === true)`), 'native APIs enabled');
    assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).nativePageAPIs, true, 'compatibility preference persisted');
    await ui(`document.querySelector('#settings-close').click()`);
    await run('reload');
    await waitFor(() => !signin.isLoading(), 'native sign-in reload');
    assert.deepEqual(await signin.executeJavaScript(nativePixels), redPixels, 'canvas rendering and readback stay unmodified');
    assert.equal(await signin.executeJavaScript('Intl.DateTimeFormat().resolvedOptions().timeZone'), deltaZone, 'the clock setting is unchanged by native page APIs, on a sign-in page too');
    assert.equal(await ui(`Boolean(document.querySelector('#profile-details .pd-warning'))`), false, 'no clock warning with native page APIs');
    assert.equal(await signin.executeJavaScript(`(() => {
      const buffer = new AudioBuffer({ length: 128, sampleRate: 44100 });
      return [...buffer.getChannelData(0)].every((sample) => sample === 0);
    })()`), true, 'audio buffers stay unmodified');
    // window.chrome has Chrome's members, made by the engine, with no page function replaced.
    results.chromeBridge = await signin.executeJavaScript(`(() => {
      let toStringIsNative = false;
      try { Object.setPrototypeOf(Function.prototype.toString, Object.create(Function.prototype.toString)); } catch { toStringIsNative = true; }
      return { chrome: Object.keys(chrome).join(), csi: Function.prototype.toString.call(chrome.csi), app: Object.keys(chrome.app).join(),
        startE: chrome.csi().startE - Math.round(performance.timeOrigin), protocol: chrome.loadTimes().connectionInfo, toStringIsNative };
    })()`);
    assert.deepEqual(results.chromeBridge, {
      chrome: 'loadTimes,csi,app', csi: 'function () { [native code] }', app: 'isInstalled,getDetails,getIsInstalled,installState,runningState,InstallState,RunningState',
      startE: 0, protocol: results.chromeBridge.protocol, toStringIsNative: true,
    });
    assert.match(results.chromeBridge.protocol, /^(h2|http\/1\.1)$/, 'chrome.loadTimes() names the protocol the page came over');
    assert.equal(await signin.executeJavaScript('document.cookie'), cookieBeforeNative, 'reload keeps login cookies');
    assert.equal(requests.at(-1).user, proxyBeforeNative, 'reload keeps the proxy');
    assert.deepEqual(await signin.executeJavaScript(`new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.onload = () => { resolve(frame.contentWindow.eval(${JSON.stringify(nativePixels)})); frame.remove(); };
      frame.src = '/login';
      document.body.append(frame);
    })`), redPixels, 'subframes also keep native APIs');
    await ui(`window.fleet.saveSettings({ nativePageAPIs: false })`);
    await run('reload');
    await waitFor(() => !signin.isLoading(), 'compatibility disabled reload');
    assert.notDeepEqual(await signin.executeJavaScript(nativePixels), redPixels, 'disabling compatibility restores existing behavior');

    // Leaving a sign-in page puts the proxy's clock back before the next page's first script runs: by a
    // link, and by the redirect a finished login answers with.
    for (const [how, path, lands] of [['a link', '/after-link', '/after-link'], ['a redirect', '/signin/return', '/after-redirect']]) {
      signin.executeJavaScript(`location.href = ${JSON.stringify(path)}`).catch(() => {});
      await waitFor(() => !signin.isLoading() && signin.getURL().endsWith(lands), `left the sign-in page by ${how}`);
      assert.equal(await signin.executeJavaScript('window.firstZone'), deltaZone, `the page after a sign-in is on the proxy clock (${how})`);
      assert.equal(await ui(`Boolean(document.querySelector('#profile-details .pd-warning'))`), false, `no clock warning after a sign-in (${how})`);
      await run('navigate', 'http://fleet-e2e.example/signin');
      await waitFor(() => !signin.isLoading() && signin.getURL().endsWith('/signin'), 'back on the sign-in page');
    }

    // Groups never mix: an account moved to another group is signed out of its tab.
    await waitFor(() => ui(`document.querySelector('.picker-label')?.textContent === 'Delta'`), 'delta tab selected');
    const delta = (await ui('window.fleet.listProfiles()')).find((p) => p.profile === 'Delta');
    // Partial saves (starring, moving group) keep the rest of the profile, cards included.
    const alpha = (await ui('window.fleet.listProfiles()')).find((p) => p.profile === 'Alpha');
    assert.deepEqual((await ui(`window.fleet.saveProfile({ id: ${JSON.stringify(alpha.id)}, favorite: true })`)).errors, []);
    const starred = (await ui('window.fleet.listProfiles()')).find((p) => p.profile === 'Alpha');
    assert.equal(starred.favorite, true);
    assert.deepEqual([starred.email, starred.cards.length, starred.group], [alpha.email, alpha.cards.length, 'East']);
    assert.deepEqual((await ui(`window.fleet.saveProfile({ id: ${JSON.stringify(delta.id)}, group: 'West' })`)).errors, []);
    await waitFor(() => ui(`document.querySelector('.picker-label')?.textContent !== 'Delta'`), 'moved account signed out');
    assert.match(await ui(`document.querySelector('#notice').textContent`), /signed out/);
    // Two groups can't share a name (switching is confirmed by typing it).
    assert.match((await ui(`window.fleet.renameGroup({ group: 'West', name: 'east' })`)).error, /already called/);
    assert.match((await ui(`window.fleet.renameGroup({ group: 'Nope', name: 'X' })`)).error, /no longer exists/);
    assert.equal((await ui(`window.fleet.renameGroup({ group: 'West', name: 'West team' })`)).name, 'West team');
    // A name only has to be unique within its group.
    const sameName = { profile: 'Delta', name: 'Dan East', email: 'dan@example.com' };
    assert.deepEqual((await ui(`window.fleet.saveProfile(${JSON.stringify({ ...sameName, group: 'East' })})`)).errors, []);
    assert.match((await ui(`window.fleet.saveProfile(${JSON.stringify({ ...sameName, group: 'West' })})`)).errors[0], /West team already has a profile named "Delta"/);
    assert.deepEqual((await ui(`window.fleet.saveProfile({ id: ${JSON.stringify(delta.id)}, notes: 'edited' })`)).errors, [], 'editing one of two same-named profiles works');

    // Clear tab: the selected tab's cookies and storage are wiped, it switches to a fresh IP, and
    // returns home. (The old "clear everything in all tabs" button is gone — clearing is now per-tab
    // via hardReset, plus a bulk multi-select cookie-clear; this exercises the per-tab path.)
    const visibleWc = () => pageViews().find((v) => v.getVisible())?.webContents;
    await visibleWc().executeJavaScript(`localStorage.setItem('k', 'v')`).catch(() => {});
    const usersBeforeReset = new Set(requests.map((r) => r.user)); // the per-tab proxy tooltip is gone — track IPs via the request log
    let asked = null;
    dialog.showMessageBox = async (_win, options) => { asked = options.message; return { response: 0 }; };
    const requestsBefore = requests.length;
    await ui(`window.fleet.command('hardReset')`);
    await waitFor(() => asked !== null, 'clear confirmation shown');
    assert.match(asked, /clear this tab|switch its ip|signed out/i, `clear dialog text: ${asked}`);
    await waitFor(() => {
      const u = visibleWc()?.getURL();
      return Boolean(u) && /^http:\/\/fleet-e2e\.example\//.test(u) && !u.endsWith('/signin');
    }, 'cleared tab reloaded to its home page');
    await waitFor(() => !visibleWc().isLoading(), 'cleared tab loaded');
    assert.equal(await visibleWc().executeJavaScript(`localStorage.getItem('k')`), null, 'site storage cleared');
    assert.equal(visibleWc().navigationHistory.canGoBack(), false, 'history cleared');
    const afterReset = requests.slice(requestsBefore).filter((r) => r.path !== '/favicon.ico');
    assert.ok(afterReset.length > 0, 'the cleared tab reloaded');
    assert.ok(afterReset.every((r) => r.cookie === null), `no cookie survives the clear: ${JSON.stringify(afterReset)}`);
    assert.ok(afterReset.some((r) => !usersBeforeReset.has(r.user)), `cleared tab got a fresh IP: ${JSON.stringify(afterReset.map((r) => r.user))}`);
    results.resetNotice = await ui(`document.querySelector('#notice').textContent`);

    // Enterprise UI layout: bottom status strip is never covered by the page view, and notices never bounce #chrome.
    const stripHeight = await ui(`Math.ceil(document.querySelector('#status-strip').getBoundingClientRect().height)`);
    assert.ok(stripHeight >= 24, `status strip visible (${stripHeight}px)`);
    const [, contentHeight] = win.getContentSize();
    const activeViewBounds = pageViews().find((v) => v.getVisible()).getBounds();
    assert.ok(activeViewBounds.y + activeViewBounds.height <= contentHeight - stripHeight + 1, 'page view stops above status strip');
    assert.equal(await ui(`Boolean(document.querySelector('#status-strip #notice'))`), true, 'notice toast lives inside bottom status strip');
    const chromeBeforeNotice = await ui(`document.querySelector('#chrome').getBoundingClientRect().height`);
    await ui(`showNotice('Testing zero layout shift')`);
    const chromeDuringNotice = await ui(`document.querySelector('#chrome').getBoundingClientRect().height`);
    assert.equal(chromeDuringNotice, chromeBeforeNotice, 'showing a notice does not shift page layout');

    // Zoom from the bottom bar: the page itself is zoomed, and 100% puts it back.
    const zoomed = () => visibleWc().getZoomFactor().toFixed(2);
    const zoomLabel = () => ui(`document.querySelector('.st-zoom-level').textContent`);
    for (const [cmd, factor, label] of [['zoomIn', '1.10', '110%'], ['zoomIn', '1.25', '125%'], ['zoomOut', '1.10', '110%'], ['zoomReset', '1.00', '100%'], ['zoomOut', '0.90', '90%'], ['zoomReset', '1.00', '100%']]) {
      await ui(`document.querySelector('#status-strip [data-cmd="${cmd}"]').click()`);
      await waitFor(async () => zoomed() === factor && (await zoomLabel()) === label, `${cmd} shows ${label}`);
    }

    // An account that is already open: marked in the list, and clicking it goes to its tab without loading anything.
    assert.equal(await ui(`document.querySelectorAll('.picker-signin, #profile-details .quick-login-btn').length`), 0, 'no sign-in buttons in the profile list');
    const tabOf = (id) => ui(`state.tabs.find((t) => t.profileId === ${JSON.stringify(id)})?.id`);
    const openId = await ui(`state.tabs.find((t) => t.profileId && profiles.some((p) => p.id === t.profileId && groupOf(p) === state.activeGroup)).profileId`);
    const openTab = await tabOf(openId);
    const tagShown = () => ui(`(() => { const tag = document.querySelector('.tab[data-id="${openTab}"] .profile-tag'); return tag.getBoundingClientRect().width > 0 && tag.textContent; })()`);
    assert.equal(await tagShown(), await ui(`profiles.find((p) => p.id === ${JSON.stringify(openId)}).profile`), 'the tab names its account');
    const clickAccount = async () => {
      await ui(`(() => { const s = document.querySelector('#profile-search'); s.value = ''; s.dispatchEvent(new Event('input')); renderPickerList(); document.querySelector('#profile-results li[data-id="${openId}"]').click(); })()`);
      await new Promise((resolve) => setTimeout(resolve, 600));
    };
    const otherTab = await ui(`state.tabs.find((t) => t.profileId !== ${JSON.stringify(openId)})?.id ?? window.fleet.invoke('newTab')`);
    await ui(`window.fleet.command('selectTab', ${JSON.stringify(otherTab)})`);
    await waitFor(() => ui(`state.selectedId === ${JSON.stringify(otherTab)}`), 'another tab in front');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await ui(`document.querySelector('#profile-search').value = ''; renderPickerList()`);
    assert.match(await ui(`document.querySelector('#profile-results li[data-id="${openId}"].in-use .account-status.s-open')?.title`), /^Open in tab/, 'marked as open');
    // Every account says whether it is free, under a heading with the count, and agrees with the open tabs.
    const statuses = await ui(`(() => { const open = new Set(state.tabs.map((t) => t.profileId)); return [...document.querySelectorAll('#profile-results li[data-id]')].map((li) => ({ open: open.has(li.dataset.id), says: li.querySelector('.account-status').textContent })); })()`);
    results.accountStatuses = statuses;
    assert.ok(statuses.length > 1 && statuses.every((s) => s.open === (s.says !== 'Free')), JSON.stringify(statuses));
    assert.ok(statuses.some((s) => !s.open), 'a free account in the list');
    assert.ok(await ui(`[...document.querySelectorAll('#profile-results .status-head')].some((h) => /^Free \\(\\d+\\)$/.test(h.textContent))`), 'free accounts under their heading');
    await ui(`setPanelOpen(true); togglePicker(true)`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.writeFileSync(path.join(outDir, 'open-accounts.png'), (await win.webContents.capturePage()).toPNG());
    await ui(`togglePicker(false)`);
    const loadsBefore = requests.length;
    await clickAccount();
    assert.equal(await ui('state.selectedId'), openTab, 'the click goes to the tab that has it');
    await clickAccount();
    assert.equal(await ui(`state.tabs.filter((t) => t.profileId === ${JSON.stringify(openId)}).length >= 1 && state.selectedId`), openTab, 'a second click changes nothing');
    assert.equal(requests.length, loadsBefore, 'no page was loaded again');

    // Quick Login + @account / >command palette + askInput modal.
    assert.equal(await ui(`Boolean(document.querySelector('#quick-login-btn'))`), true, 'Quick login button in toolbar');
    await ui(`openPalette('@')`);
    assert.equal(await ui(`!document.querySelector('#palette').hidden && document.querySelectorAll('#palette-list li').length > 0`), true, '@account mode lists accounts');
    await ui(`document.querySelector('#palette-input').value = '>quick'; document.querySelector('#palette-input').dispatchEvent(new Event('input'))`);
    assert.equal(await ui(`document.querySelectorAll('#palette-list li').length >= 1`), true, '>command mode filters commands');
    await ui(`setModal('#palette', false)`);
    const inputPromise = ui(`askInput({ title: 'Test input', value: 'sec-101', yes: 'Apply' })`);
    await waitFor(() => ui(`!document.querySelector('#confirm-order-sheet').hidden && !document.querySelector('#confirm-order-input').hidden`), 'askInput modal open');
    await ui(`document.querySelector('#confirm-order-input').value = 'sec-202'; document.querySelector('#confirm-order-yes').click()`);
    assert.equal(await inputPromise, 'sec-202', 'askInput resolves entered text');

    console.log(JSON.stringify({ ok: true, ...results }, null, 2));
    app.exit(0);
  } catch (error) {
    // What was on screen when it failed: an open dialog hides the page and explains many a timeout.
    // `ui` lives inside the try, so the window is found again here; the order note is a child window, the app window is not.
    const appWindow = BrowserWindow.getAllWindows().find((w) => !w.getParentWindow());
    const screen = await (async () => appWindow.webContents.executeJavaScript(`({ dialogs: MODALS.filter((s) => !document.querySelector(s).hidden), ordersTab: !document.querySelector('#orders-tab').hidden, focused: document.hasFocus() })`))().catch(() => null);
    console.error(JSON.stringify({ ok: false, error: error.message, at: error.stack?.split('\n').find((line) => line.includes('e2e.electron.js'))?.trim(), screen, results, requests }, null, 2));
    app.exit(1);
  }
});
